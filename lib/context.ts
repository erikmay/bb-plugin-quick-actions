// Full thread context collector for Quick Actions decision evaluation.
//
// Reads up to ~20 recent turns from the thread timeline (including compact
// tool/command/file-change summaries), plus git status (bb--git), GitHub PR
// status (bb--github-pr-status), and running background tasks / child threads.
import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const GIT_PLUGIN_ID = "bb--git";
const PR_PLUGIN_ID = "bb--github-pr-status";

/** Maximum total characters sent to the decision model for the transcript. */
export const MAX_CONTEXT_CHARS = 40_000;
/** Maximum number of recent conversation turns included in the transcript. */
export const MAX_CONTEXT_TURNS = 20;
/** Max chars kept for older vs latest messages before global clipping. */
const MAX_OLDER_MESSAGE_CHARS = 1_600;
const MAX_LATEST_REPLY_CHARS = 8_000;
const MAX_TOOL_LINES_PER_TURN = 14;

export interface ThreadGitContext {
  available: boolean;
  branch: string | null;
  defaultBranch: string | null;
  uncommittedFiles: number;
  aheadOfMergeBase: number;
  aheadOfOriginDefault: number;
  dirty: boolean;
  unpushed: boolean;
  changes: number;
}

export interface ThreadPrContext {
  available: boolean;
  number?: number;
  title?: string;
  state?: "draft" | "open" | "merged" | "closed";
  checksState?: "passing" | "failing" | "pending" | "no_checks" | "unknown";
  totalChecks?: number;
  passedChecks?: number;
  failedChecks?: number;
  pendingChecks?: number;
  reviewState?: string;
  mergeability?: string;
  autoMerge?: boolean;
  inMergeQueue?: boolean | null;
  url?: string;
}

export interface ThreadActivityContext {
  archived: boolean;
  runningBackgroundCommands: number;
  runningBackgroundAgents: number;
  runningWorkflows: number;
  activePlanModes: number;
  activeDescendants: number;
  runningDescendants: number;
  pendingTodos: string[];
}

export interface ContextTurn {
  role: "user" | "assistant" | "system";
  text: string;
  tools?: string[];
}

export interface ThreadContextSnapshot {
  threadId: string;
  title: string | null;
  latestReply: string;
  userMessages: string[];
  turns: ContextTurn[];
  git: ThreadGitContext;
  pr: ThreadPrContext;
  activity: ThreadActivityContext;
  /** Compact hash of reply + state signals for action cache keying. */
  stateFingerprint: string;
}

export const EMPTY_GIT_CONTEXT: ThreadGitContext = {
  available: false,
  branch: null,
  defaultBranch: null,
  uncommittedFiles: 0,
  aheadOfMergeBase: 0,
  aheadOfOriginDefault: 0,
  dirty: false,
  unpushed: false,
  changes: 0,
};

export const EMPTY_PR_CONTEXT: ThreadPrContext = {
  available: false,
};

export const EMPTY_ACTIVITY_CONTEXT: ThreadActivityContext = {
  archived: false,
  runningBackgroundCommands: 0,
  runningBackgroundAgents: 0,
  runningWorkflows: 0,
  activePlanModes: 0,
  activeDescendants: 0,
  runningDescendants: 0,
  pendingTodos: [],
};

export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.25);
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head))}`;
}

function compactOneLine(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return `${single.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------------------
// Timeline flattening & turn extraction

interface RawTimelineRow {
  kind?: unknown;
  role?: unknown;
  initiator?: unknown;
  text?: unknown;
  status?: unknown;
  workKind?: unknown;
  systemKind?: unknown;
  operationKind?: unknown;
  title?: unknown;
  detail?: unknown;
  command?: unknown;
  exitCode?: unknown;
  toolName?: unknown;
  subagentType?: unknown;
  description?: unknown;
  workflowName?: unknown;
  taskStatus?: unknown;
  change?: { path?: unknown; kind?: unknown; diffStats?: { added?: unknown; removed?: unknown } };
  children?: unknown;
  childRows?: unknown;
}

function flattenRows(rows: readonly RawTimelineRow[]): RawTimelineRow[] {
  const flat: RawTimelineRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (row.kind === "turn" && Array.isArray(row.children)) {
      flat.push(...flattenRows(row.children as RawTimelineRow[]));
    } else {
      flat.push(row);
    }
  }
  return flat;
}

function summarizeWorkRow(row: RawTimelineRow): string | null {
  const status = typeof row.status === "string" ? row.status : "";
  const statusTag = status && status !== "completed" ? ` [${status}]` : "";
  switch (row.workKind) {
    case "command": {
      const cmd = typeof row.command === "string" ? compactOneLine(row.command, 90) : "";
      if (!cmd) return null;
      const exit = typeof row.exitCode === "number" ? ` (exit ${row.exitCode})` : "";
      return `cmd: ${cmd}${exit}${statusTag}`;
    }
    case "file-change": {
      const path = typeof row.change?.path === "string" ? row.change.path : "";
      if (!path) return null;
      const added = typeof row.change?.diffStats?.added === "number" ? row.change.diffStats.added : null;
      const removed = typeof row.change?.diffStats?.removed === "number" ? row.change.diffStats.removed : null;
      const stats = added !== null && removed !== null ? ` (+${added}/-${removed})` : "";
      return `edit: ${path}${stats}${statusTag}`;
    }
    case "tool": {
      const name = typeof row.toolName === "string" ? row.toolName : "";
      if (!name) return null;
      return `tool: ${name}${statusTag}`;
    }
    case "delegation": {
      const name =
        typeof row.subagentType === "string" && row.subagentType
          ? row.subagentType
          : typeof row.toolName === "string"
            ? row.toolName
            : "subagent";
      const desc = typeof row.description === "string" && row.description ? ` (${compactOneLine(row.description, 60)})` : "";
      return `subagent: ${name}${desc}${statusTag}`;
    }
    case "workflow": {
      const name =
        typeof row.workflowName === "string" && row.workflowName
          ? row.workflowName
          : typeof row.description === "string" && row.description
            ? compactOneLine(row.description, 60)
            : "workflow";
      const taskStatus = typeof row.taskStatus === "string" ? ` [${row.taskStatus}]` : statusTag;
      return `workflow: ${name}${taskStatus}`;
    }
    case "approval":
    case "question":
    case "form": {
      if (status === "pending" || status === "error") {
        return `${String(row.workKind)} [${status}]`;
      }
      return null;
    }
    default:
      return null;
  }
}

export function extractTurnsFromTimelineRows(
  rows: readonly RawTimelineRow[],
  maxTurns = MAX_CONTEXT_TURNS,
): ContextTurn[] {
  const flat = flattenRows(rows);
  const turns: ContextTurn[] = [];
  let pendingTools: string[] = [];

  const flushToolsTo = (target: ContextTurn | undefined) => {
    if (pendingTools.length === 0) return;
    if (target) {
      target.tools = [...(target.tools ?? []), ...pendingTools].slice(-MAX_TOOL_LINES_PER_TURN);
    } else {
      turns.push({ role: "assistant", text: "", tools: pendingTools.slice(-MAX_TOOL_LINES_PER_TURN) });
    }
    pendingTools = [];
  };

  for (const row of flat) {
    if (row.kind === "conversation") {
      const text = typeof row.text === "string" ? row.text.trim() : "";
      if (row.role === "user") {
        // Attach any trailing work from the previous assistant turn before starting a user turn.
        if (pendingTools.length > 0 && turns[turns.length - 1]?.role === "assistant") {
          flushToolsTo(turns[turns.length - 1]);
        } else {
          pendingTools = [];
        }
        if (!text) continue;
        const isSystem = row.initiator === "system";
        turns.push({ role: isSystem ? "system" : "user", text });
      } else if (row.role === "assistant") {
        if (!text && pendingTools.length === 0) continue;
        const turn: ContextTurn = {
          role: "assistant",
          text,
          ...(pendingTools.length > 0 ? { tools: pendingTools.slice(-MAX_TOOL_LINES_PER_TURN) } : {}),
        };
        pendingTools = [];
        turns.push(turn);
      }
    } else if (row.kind === "work") {
      const summary = summarizeWorkRow(row);
      if (summary) pendingTools.push(summary);
    } else if (row.kind === "system") {
      if (
        row.systemKind === "error" ||
        (row.systemKind === "operation" && row.operationKind === "thread-interrupted")
      ) {
        const title = typeof row.title === "string" ? row.title : "System error";
        const detail = typeof row.detail === "string" && row.detail ? `: ${compactOneLine(row.detail, 200)}` : "";
        turns.push({ role: "system", text: `${title}${detail}` });
      }
    }
  }

  if (pendingTools.length > 0) {
    const last = turns[turns.length - 1];
    flushToolsTo(last?.role === "assistant" ? last : undefined);
  }

  return turns.slice(-maxTurns);
}

// ---------------------------------------------------------------------------
// Workspace git & PR readers via sibling plugin RPCs

const gitRowSchema = z.object({
  outcome: z.string().optional(),
  workspace: z
    .object({
      workingTree: z
        .object({
          fileCount: z.number().optional(),
          hasUncommittedChanges: z.boolean().optional(),
        })
        .optional(),
      branch: z
        .object({
          name: z.string().nullable().optional(),
          defaultBranch: z.string().nullable().optional(),
        })
        .optional(),
      mergeBase: z
        .object({
          aheadCount: z.number().optional(),
          hasCommittedUnmergedChanges: z.boolean().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
});
type GitRow = z.infer<typeof gitRowSchema>;

const gitStatusMapSchema = z.record(z.string(), z.unknown());

const prRowSchema = z.object({
  outcome: z.string().optional(),
  pullRequest: z
    .object({
      number: z.number(),
      title: z.string(),
      state: z.enum(["draft", "open", "merged", "closed"]),
      url: z.string().optional(),
      autoMerge: z.boolean().optional(),
      inMergeQueue: z.boolean().nullable().optional(),
      checks: z
        .object({
          state: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]),
          totalCount: z.number(),
          passedCount: z.number(),
          failedCount: z.number(),
          pendingCount: z.number(),
        })
        .optional(),
      review: z.object({ state: z.string() }).optional(),
      mergeability: z.object({ state: z.string() }).optional(),
    })
    .optional(),
});

const prMapSchema = z.record(z.string(), z.unknown());

function parseGitRow(raw: unknown): GitRow | null {
  const parsed = gitRowSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function buildGitContext(row: GitRow | null, remote: GitRow | null): ThreadGitContext {
  if (row?.outcome !== "available" || !row.workspace) return { ...EMPTY_GIT_CONTEXT };
  const workingTree = row.workspace.workingTree;
  const branchInfo = row.workspace.branch;
  const uncommittedFiles = workingTree?.hasUncommittedChanges ? (workingTree.fileCount ?? 1) : 0;
  const aheadOf = (status: GitRow | null): number => {
    const mb = status?.outcome === "available" ? status.workspace?.mergeBase : null;
    return mb?.hasCommittedUnmergedChanges ? (mb.aheadCount ?? 1) : 0;
  };
  const aheadOfMergeBase = aheadOf(row);
  const aheadOfOriginDefault = aheadOf(remote);
  const ahead = Math.max(aheadOfMergeBase, aheadOfOriginDefault);
  const defaultBranch = branchInfo?.defaultBranch ?? "main";
  const branch = branchInfo?.name ?? null;
  return {
    available: true,
    branch,
    defaultBranch,
    uncommittedFiles,
    aheadOfMergeBase,
    aheadOfOriginDefault,
    dirty: uncommittedFiles > 0,
    unpushed: ahead > 0,
    changes: uncommittedFiles + ahead,
  };
}

async function readGitContext(bb: BbPluginApi, environmentId: string): Promise<ThreadGitContext> {
  try {
    const statusMap = await bb.sdk.plugins.callRpc({
      pluginId: GIT_PLUGIN_ID,
      method: "status",
      input: { keys: [environmentId] },
      outputSchema: gitStatusMapSchema,
      signal: AbortSignal.timeout(4_000),
    });
    const row = parseGitRow(statusMap[environmentId]);
    if (row?.outcome !== "available" || !row.workspace) return { ...EMPTY_GIT_CONTEXT };
    const defaultBranch = row.workspace.branch?.defaultBranch;
    let remote: GitRow | null = null;
    if (defaultBranch) {
      const rawRemote = await bb.sdk.plugins
        .callRpc({
          pluginId: GIT_PLUGIN_ID,
          method: "workspaceStatus",
          input: { environmentId, mergeBaseBranch: `origin/${defaultBranch}` },
          outputSchema: z.unknown(),
          signal: AbortSignal.timeout(4_000),
        })
        .catch(() => null);
      remote = parseGitRow(rawRemote);
    }
    return buildGitContext(row, remote);
  } catch {
    return { ...EMPTY_GIT_CONTEXT };
  }
}

async function readPrContext(bb: BbPluginApi, environmentId: string): Promise<ThreadPrContext> {
  try {
    const prMap = await bb.sdk.plugins.callRpc({
      pluginId: PR_PLUGIN_ID,
      method: "pullRequests",
      input: { keys: [environmentId] },
      outputSchema: prMapSchema,
      signal: AbortSignal.timeout(4_000),
    });
    const parsed = prRowSchema.safeParse(prMap[environmentId]);
    if (!parsed.success || parsed.data.outcome !== "available" || !parsed.data.pullRequest) {
      return { ...EMPTY_PR_CONTEXT };
    }
    const pr = parsed.data.pullRequest;
    return {
      available: true,
      number: pr.number,
      title: pr.title,
      state: pr.state,
      checksState: pr.checks?.state,
      totalChecks: pr.checks?.totalCount,
      passedChecks: pr.checks?.passedCount,
      failedChecks: pr.checks?.failedCount,
      pendingChecks: pr.checks?.pendingCount,
      reviewState: pr.review?.state,
      mergeability: pr.mergeability?.state,
      autoMerge: pr.autoMerge,
      inMergeQueue: pr.inMergeQueue,
      url: pr.url,
    };
  } catch {
    return { ...EMPTY_PR_CONTEXT };
  }
}

// ---------------------------------------------------------------------------
// Context formatting & fingerprinting

export function buildStateFingerprint(input: {
  latestReply: string;
  git: ThreadGitContext;
  pr: ThreadPrContext;
  activity: ThreadActivityContext;
}): string {
  const payload = JSON.stringify({
    reply: input.latestReply,
    git: input.git.available
      ? {
          b: input.git.branch,
          d: input.git.defaultBranch,
          u: input.git.uncommittedFiles,
          am: input.git.aheadOfMergeBase,
          ao: input.git.aheadOfOriginDefault,
        }
      : null,
    pr: input.pr.available
      ? {
          n: input.pr.number,
          s: input.pr.state,
          c: input.pr.checksState,
          fc: input.pr.failedChecks,
          pc: input.pr.pendingChecks,
          r: input.pr.reviewState,
          m: input.pr.mergeability,
          q: input.pr.inMergeQueue,
        }
      : null,
    act: {
      ar: input.activity.archived,
      bc: input.activity.runningBackgroundCommands,
      ba: input.activity.runningBackgroundAgents,
      wf: input.activity.runningWorkflows,
      rd: input.activity.runningDescendants,
      ad: input.activity.activeDescendants,
      td: input.activity.pendingTodos.length,
    },
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

/**
 * Format the full thread context into a clean structured document for the
 * decision model, preserving the latest turns in full and staying within
 * `maxChars` (~40k chars by default).
 */
export function formatContextForDecision(
  snapshot: Pick<ThreadContextSnapshot, "title" | "turns" | "git" | "pr" | "activity">,
  maxChars = MAX_CONTEXT_CHARS,
): string {
  const headerLines: string[] = ["<thread_state>"];
  if (snapshot.title) headerLines.push(`title: ${snapshot.title}`);
  headerLines.push(`archived: ${snapshot.activity.archived}`);
  headerLines.push(
    `running_background_commands: ${snapshot.activity.runningBackgroundCommands}`,
    `running_background_agents: ${snapshot.activity.runningBackgroundAgents}`,
    `running_workflows: ${snapshot.activity.runningWorkflows}`,
    `active_child_threads: ${snapshot.activity.activeDescendants} (running: ${snapshot.activity.runningDescendants})`,
  );
  if (snapshot.activity.pendingTodos.length > 0) {
    headerLines.push(
      `open_todos: ${snapshot.activity.pendingTodos.slice(0, 8).map((item) => compactOneLine(item, 80)).join(" | ")}`,
    );
  }
  headerLines.push("</thread_state>");

  headerLines.push("", "<git_status>");
  if (!snapshot.git.available) {
    headerLines.push("not a git workspace (or git status unavailable)");
  } else {
    headerLines.push(
      `branch: ${snapshot.git.branch ?? "unknown"} (default: ${snapshot.git.defaultBranch ?? "main"})`,
      `uncommitted_files: ${snapshot.git.uncommittedFiles}`,
      `commits_ahead_of_merge_base: ${snapshot.git.aheadOfMergeBase}`,
      `commits_ahead_of_origin_default: ${snapshot.git.aheadOfOriginDefault}`,
      `has_unshipped_git_changes: ${snapshot.git.dirty || snapshot.git.unpushed}`,
    );
  }
  headerLines.push("</git_status>");

  headerLines.push("", "<pull_request>");
  if (!snapshot.pr.available) {
    headerLines.push("none");
  } else {
    headerLines.push(
      `pr: #${snapshot.pr.number} (${snapshot.pr.state}) — ${snapshot.pr.title ?? ""}`,
      `checks: ${snapshot.pr.checksState ?? "unknown"} (passed: ${snapshot.pr.passedChecks ?? 0}, failed: ${snapshot.pr.failedChecks ?? 0}, pending: ${snapshot.pr.pendingChecks ?? 0}, total: ${snapshot.pr.totalChecks ?? 0})`,
      `review: ${snapshot.pr.reviewState ?? "none"}`,
      `mergeability: ${snapshot.pr.mergeability ?? "unknown"}`,
      `auto_merge: ${Boolean(snapshot.pr.autoMerge)}, in_merge_queue: ${Boolean(snapshot.pr.inMergeQueue)}`,
    );
  }
  headerLines.push("</pull_request>");

  const header = headerLines.join("\n");
  const budget = Math.max(4_000, maxChars - header.length - 64);

  // Render turns newest-first into the character budget so recent context
  // (especially the latest turn) is never dropped.
  const renderedTurns: string[] = [];
  let used = 0;
  for (let i = snapshot.turns.length - 1; i >= 0; i--) {
    const turn = snapshot.turns[i]!;
    const isLatest = i === snapshot.turns.length - 1;
    const isRecent = i >= snapshot.turns.length - 4;
    const perMsgLimit = isLatest
      ? MAX_LATEST_REPLY_CHARS
      : isRecent
        ? MAX_OLDER_MESSAGE_CHARS * 2
        : MAX_OLDER_MESSAGE_CHARS;

    const tag = turn.role === "user" ? "USER" : turn.role === "assistant" ? "ASSISTANT" : "SYSTEM";
    const lines: string[] = [`[${tag}]`];
    if (turn.tools && turn.tools.length > 0) {
      lines.push(`Tools: ${turn.tools.join("; ")}`);
    }
    if (turn.text) {
      lines.push(clipMiddle(turn.text, perMsgLimit));
    }
    const block = lines.join("\n");

    if (used + block.length + 2 > budget) {
      if (renderedTurns.length === 0) {
        renderedTurns.push(clipMiddle(block, budget));
      }
      break;
    }
    renderedTurns.push(block);
    used += block.length + 2;
  }

  renderedTurns.reverse();
  return `${header}\n\n<conversation>\n${renderedTurns.join("\n\n")}\n</conversation>`;
}

// ---------------------------------------------------------------------------
// Main collector entry point

export async function collectThreadContext(
  bb: BbPluginApi,
  threadId: string,
  options?: { userMessagesForStyle?: number; maxPromptChars?: number },
): Promise<ThreadContextSnapshot | null> {
  const maxStyleMessages = options?.userMessagesForStyle ?? 3;
  const maxPromptChars = options?.maxPromptChars ?? 2_000;

  const [{ output }, thread, timeline] = await Promise.all([
    bb.sdk.threads.output({ threadId }),
    bb.sdk.threads.get({ threadId }).catch(() => null),
    bb.sdk.threads
      .timeline({ threadId, includeNestedRows: true, deferContent: true, segmentLimit: 30 })
      .catch(() => null),
  ]);

  const latestReply = output?.trim() ?? "";
  if (latestReply === "") return null;

  const threadRecord = thread as {
    title?: unknown;
    environmentId?: unknown;
    archivedAt?: unknown;
    activity?: {
      activeBackgroundAgentCount?: unknown;
      activeBackgroundCommandCount?: unknown;
      activePlanModeCount?: unknown;
      activeWorkflowCount?: unknown;
    };
  } | null;

  const title =
    typeof threadRecord?.title === "string" && threadRecord.title.trim() !== ""
      ? threadRecord.title.trim()
      : null;
  const environmentId =
    typeof threadRecord?.environmentId === "string" && threadRecord.environmentId !== ""
      ? threadRecord.environmentId
      : null;

  const [git, pr, descendantsInfo] = await Promise.all([
    environmentId ? readGitContext(bb, environmentId) : Promise.resolve({ ...EMPTY_GIT_CONTEXT }),
    environmentId ? readPrContext(bb, environmentId) : Promise.resolve({ ...EMPTY_PR_CONTEXT }),
    readDescendantsActivity(bb, threadId),
  ]);

  const rawRows = Array.isArray((timeline as { rows?: unknown } | null)?.rows)
    ? ((timeline as { rows: RawTimelineRow[] }).rows)
    : [];
  const turns = extractTurnsFromTimelineRows(rawRows, MAX_CONTEXT_TURNS);

  // Ensure the latest assistant reply is always present at the tail even if
  // the timeline page did not include it (e.g. brand-new turn or fallback).
  const lastAssistant = [...turns].reverse().find((t) => t.role === "assistant");
  if (!lastAssistant || lastAssistant.text.trim() !== latestReply) {
    turns.push({ role: "assistant", text: latestReply });
  }

  const timelineBackgroundCount = Array.isArray(
    (timeline as { activeBackgroundCommands?: unknown } | null)?.activeBackgroundCommands,
  )
    ? (timeline as { activeBackgroundCommands: { taskStatus?: unknown }[] }).activeBackgroundCommands.filter(
        (cmd) => cmd.taskStatus === "running" || cmd.taskStatus === "pending",
      ).length
    : 0;

  const pendingTodos = Array.isArray(
    (timeline as { pendingTodos?: { items?: unknown } | null } | null)?.pendingTodos?.items,
  )
    ? (
        (timeline as { pendingTodos: { items: { status?: unknown; text?: unknown }[] } }).pendingTodos.items
      )
        .filter((item) => item.status !== "completed" && typeof item.text === "string" && item.text.trim() !== "")
        .map((item) => String(item.text).trim())
    : [];

  const activity: ThreadActivityContext = {
    archived: threadRecord?.archivedAt !== null && threadRecord?.archivedAt !== undefined,
    runningBackgroundCommands: Math.max(
      typeof threadRecord?.activity?.activeBackgroundCommandCount === "number"
        ? threadRecord.activity.activeBackgroundCommandCount
        : 0,
      timelineBackgroundCount,
    ),
    runningBackgroundAgents:
      typeof threadRecord?.activity?.activeBackgroundAgentCount === "number"
        ? threadRecord.activity.activeBackgroundAgentCount
        : 0,
    runningWorkflows:
      typeof threadRecord?.activity?.activeWorkflowCount === "number"
        ? threadRecord.activity.activeWorkflowCount
        : 0,
    activePlanModes:
      typeof threadRecord?.activity?.activePlanModeCount === "number"
        ? threadRecord.activity.activePlanModeCount
        : 0,
    activeDescendants: descendantsInfo.active,
    runningDescendants: descendantsInfo.running,
    pendingTodos,
  };

  // Extract recent user messages for Claude style matching (oldest first).
  let userMessages = turns
    .filter((t) => t.role === "user" && t.text.trim() !== "")
    .slice(-maxStyleMessages)
    .map((t) => clipMiddle(t.text, maxPromptChars));

  if (userMessages.length === 0) {
    userMessages = await readFallbackUserMessages(bb, threadId, maxStyleMessages, maxPromptChars);
  }

  const stateFingerprint = buildStateFingerprint({ latestReply, git, pr, activity });

  return {
    threadId,
    title,
    latestReply,
    userMessages,
    turns: turns.slice(-MAX_CONTEXT_TURNS),
    git,
    pr,
    activity,
    stateFingerprint,
  };
}

async function readDescendantsActivity(
  bb: BbPluginApi,
  threadId: string,
): Promise<{ active: number; running: number }> {
  try {
    const result = (await bb.sdk.threads.experimental_listDescendants({
      threadIds: [threadId],
    })) as {
      items?: readonly { threadId?: string; descendantThreadIds?: readonly string[] }[];
    };
    const item = result.items?.find((entry) => entry.threadId === threadId);
    const descendantIds = item?.descendantThreadIds ?? [];
    if (descendantIds.length === 0) return { active: 0, running: 0 };
    const running = (await bb.sdk.threads.listRunning().catch(() => null)) as {
      threads?: readonly { id?: string }[];
      threadIds?: readonly string[];
    } | null;
    const runningIds = new Set<string>([
      ...(running?.threadIds ?? []),
      ...(running?.threads?.map((t) => t.id).filter((id): id is string => typeof id === "string") ?? []),
    ]);
    let runningCount = 0;
    for (const id of descendantIds) {
      if (runningIds.has(id)) runningCount++;
    }
    return { active: descendantIds.length, running: runningCount };
  } catch {
    return { active: 0, running: 0 };
  }
}

async function readFallbackUserMessages(
  bb: BbPluginApi,
  threadId: string,
  limit: number,
  maxChars: number,
): Promise<string[]> {
  try {
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: "20",
    });
    const messages: string[] = [];
    for (const event of events) {
      const data = event.data as {
        initiator?: unknown;
        input?: readonly { type?: unknown; text?: unknown }[];
      };
      if (data.initiator !== "user" || !Array.isArray(data.input)) continue;
      const text = data.input
        .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
        .join("\n")
        .trim();
      if (text === "") continue;
      messages.push(clipMiddle(text, maxChars));
      if (messages.length >= limit) break;
    }
    return messages.reverse();
  } catch {
    return [];
  }
}
