// Quick Actions — hybrid backend.
//
// Combines two complementary layers once a turn settles:
// 1. Fast decision model (`actions_get`, ~150 ms) with full thread context
//    (recent turns + tool summary + git + PR + running tasks/subthreads) to
//    evaluate fixed action chips: Ship, Monitor, and Archive.
// 2. Classic generative LLM (`suggestions_get`, Claude via Account Pooler) to
//    write up to four short follow-up replies in the user's language and tone.
//
// Without a decision API key (or with `decisionProvider = "off"`), `actions_get`
// returns `source: "fallback"` and the plugin falls back seamlessly to the
// single-LLM Ship + deterministic git check.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk"
import { z } from "zod"
import {
  EMPTY_ACTIVITY_CONTEXT,
  EMPTY_GIT_CONTEXT,
  EMPTY_PR_CONTEXT,
  collectThreadContext,
  extractUserTurnText,
  extractWorkspaceSignals,
  formatContextForDecision,
  type ContextTurn,
  type ThreadActivityContext,
  type ThreadGitContext,
  type ThreadPrContext,
  type ThreadWorkspaceSignals
} from "./lib/context"
import {
  DECISION_VERSION,
  DEFAULT_THRESHOLDS,
  callDecisionModel,
  isDecisionProviderSetting,
  resolveActions,
  resolveDecisionConfig,
  type ActionScores,
  type CompactDecision,
  type FixDecision,
  type ShipDecision
} from "./lib/decisions"
import {
  INLINE_DECISIONS_EXTRACT_METHOD,
  MAX_INLINE_DECISIONS_CHARS,
  decisionCardsPromptRules,
  decisionsSignature,
  dropSuggestionsCoveredByCards,
  inlineDecisionsSchema,
  mayContainDecisionCards,
  type InlineDecision,
  type InlineDecisions
} from "./lib/inline-decisions"

export const MAX_SUGGESTIONS = 4

const shipDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("live") }),
  z.object({
    kind: z.literal("pr"),
    prNumber: z.number().int().positive(),
    branch: z.string(),
    title: z.string().optional()
  }),
  z.object({
    kind: z.literal("git"),
    branch: z.string(),
    changes: z.number().int().min(1)
  })
])

const fixDecisionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ci"),
    prNumber: z.number().int().positive().optional(),
    failedChecks: z.number().int().min(0).optional()
  }),
  z.object({ kind: z.literal("local") })
])

const compactDecisionSchema = z.object({
  usedPercent: z.number().int().min(0).max(100)
})

const actionScoresSchema = z.object({
  shipLive: z.number(),
  shipGit: z.number(),
  fixErrors: z.number(),
  verify: z.number(),
  implement: z.number(),
  monitor: z.number(),
  discard: z.number(),
  archive: z.number(),
  remember: z.number(),
  logTask: z.number(),
  compact: z.number(),
  needsSuggestions: z.number()
})

const actionsSchema = z.object({
  /** Hash of the agent reply these actions belong to; null when there is none. */
  key: z.string().nullable(),
  /** Whether a decision model produced these actions or the UI should use classic fallback. */
  source: z.enum(["decision-model", "fallback"]),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  ship: shipDecisionSchema.nullable(),
  fix: fixDecisionSchema.nullable(),
  verify: z.boolean(),
  implement: z.boolean(),
  monitor: z.boolean(),
  discard: z.boolean(),
  archive: z.boolean(),
  compact: compactDecisionSchema.nullable(),
  remember: z.boolean(),
  logTask: z.boolean(),
  /** True when the primary action or open inline decision cards cover the turn so Haiku can be skipped. */
  skipSuggestions: z.boolean(),
  scores: actionScoresSchema.nullable()
})
export type ActionsResult = z.infer<typeof actionsSchema>

const suggestionsSchema = z.object({
  /** Hash of the agent reply the suggestions answer; null when there is none. */
  key: z.string().nullable(),
  suggestions: z.array(z.string()),
  /** The reply has finished work ready to go live that only waits for a go-ahead. */
  ship: z.boolean()
})
export type SuggestionsResult = z.infer<typeof suggestionsSchema>

const actionsConfigSchema = z.object({
  ship: z.object({
    enabled: z.boolean(),
    prompt: z.string(),
    livePrompt: z.string()
  }),
  fix: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  verify: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  implement: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  monitor: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  discard: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  archive: z.object({
    enabled: z.boolean()
  }),
  compact: z.object({
    enabled: z.boolean()
  }),
  remember: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  logTask: z.object({
    enabled: z.boolean(),
    prompt: z.string()
  }),
  skipRedundantSuggestions: z.boolean()
})
export type ActionsConfig = z.infer<typeof actionsConfigSchema>

export const rpcContract = defineRpcContract({
  actions_get: {
    input: z.object({ threadId: z.string().min(1).max(200) }),
    output: actionsSchema
  },
  suggestions_get: {
    input: z.object({ threadId: z.string().min(1).max(200) }),
    output: suggestionsSchema
  },
  actions_config_get: {
    input: z.object({}),
    output: actionsConfigSchema
  },
  ship_config_get: {
    input: z.object({}),
    output: z.object({
      /** Show the Ship chip when something can go live. */
      enabled: z.boolean(),
      /** Custom git ship prompt ({branch} = default branch); empty uses the built-in one. */
      prompt: z.string(),
      /** Custom prompt for work the agent says is ready to go live; empty uses the built-in one. */
      livePrompt: z.string()
    })
  }
})

// Variables a parent Claude Code session sets; a nested one-shot run must not
// inherit them.
const INHERITED_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN"
]

/** The Account Pooler's discoverable RPC that hands a plugin its own route. */
const ACCOUNT_POOL_ROUTE_METHOD = "account-pool.v1.route"
const ACCOUNT_POOL_ROUTE_TTL_MS = 10 * 60 * 1_000
const poolRouteSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("routed"),
    baseUrl: z.string().url(),
    token: z.string().min(1)
  }),
  z.object({ kind: z.literal("unavailable") })
])
type PoolRoute = { baseUrl: string; token: string } | null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const SYSTEM_PROMPT = "You suggest the user's next message in a chat with a coding agent. Reply with only the requested JSON."

/** Longest agent reply and user prompt passed to the classic LLM, in characters. */
const MAX_REPLY_CHARS = 8_000
const MAX_PROMPT_CHARS = 2_000
/** Hard cap; the prompt asks for far less. Longer items are dropped. */
const MAX_SUGGESTION_CHARS = 90
/** How many of the user's latest messages show the model their style. */
const USER_MESSAGES_FOR_STYLE = 3
/** Bump when the suggestion prompt changes so cached suggestions are regenerated. */
const PROMPT_VERSION = "10"
const MEMORY_CACHE_SIZE = 300
/** How long a lookup of the Inline Decisions plugin holds; it can be switched on or off any time. */
const INLINE_DECISIONS_DISCOVERY_TTL_MS = 30_000

function replyHash(reply: string): string {
  return createHash("sha256").update(reply).digest("hex").slice(0, 24)
}

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

function run(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal }
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: tmpdir(),
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"]
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      if (!options.signal?.aborted) return reject(error)
      const detail = failureDetail(stderr, stdout)
      reject(new Error(`${command} timed out${detail ? `: ${detail}` : ""}`))
    })
    child.on("close", (code) => resolve({ code, stdout, stderr }))
    child.stdin.on("error", () => {})
    child.stdin.end(options.input ?? "")
  })
}

/**
 * The line that says why the CLI failed: the last line of its output that is
 * not a "⚠" notice (such as the claude.ai connectors notice, which the CLI
 * prints whenever an auth token is set and which hides the real error).
 */
function failureDetail(...outputs: string[]): string {
  const lines = outputs
    .flatMap((output) => output.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line !== "")
  const real = lines.filter((line) => !line.startsWith("⚠"))
  return (real.pop() ?? lines.pop() ?? "").slice(0, 300)
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  // Keep the end of a long reply: its conclusion and questions sit there.
  const head = Math.floor(max * 0.25)
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head))}`
}

export function buildPrompt(args: {
  reply: string
  userMessages: readonly string[]
  title: string | null
  count: number
  /** The reply's questions are Inline Decisions cards, shown as [Decision card: …] lines. */
  decisionCards?: boolean
}): string {
  // Approach after Qwen Code's follow-up suggestions (Apache-2.0), which model
  // Claude Code's prompt suggestions: predict what the user would type next,
  // in their own words, instead of what an assistant thinks they should do.
  const parts = [
    `Predict up to ${args.count} messages this user would most naturally type next in their chat with a coding agent${args.title ? ` (conversation: "${args.title}")` : ""}. ${args.count} is a limit, not a target: most replies deserve one or two, many deserve none.`,
    "",
    "First read the END of the agent's latest reply: that is where it offers options, proposes a next step, asks a question or leaves something open. Then read the user's recent messages to see what they are after and how they write.",
    "",
    'Your job is to predict what THEY would type, not what you think they should do. The test: would they think "I was just about to type that"? Only include a suggestion that clearly passes it.',
    "",
    "Typical cases:",
    '- The agent offers options → the options they would pick, each as its own suggestion ("go with option B", "do both").',
    '- The agent proposes a next step or asks whether to continue → "yes, do it" or the step itself ("update the comment").',
    '- The agent reports a problem or a gap → "fix that" with what to fix.',
    "- The agent reports finished work and leaves nothing open (no question, no proposal, no problem) → usually no suggestions at all. Do not invent chores such as checking, verifying or asking about status.",
    "",
    "Rules:",
    "- Write exactly like this user writes: same language, tone, casing and brevity. Mostly 2 to 8 words, one short sentence, never more than 80 characters.",
    '- Be specific where it helps ("run the tests" beats "continue"), but do not cram details in; the agent has the context.',
    '- Never: praise or thanks ("looks good"), AI voice ("Let me…", "I\'ll…"), new ideas or tasks the reply did not raise, several sentences, explanations.',
    "- The suggestions must differ in intent. Most likely first.",
    "- When in doubt, leave it out: an empty list is a good answer, and fewer strong suggestions beat more weak ones.",
    "- Language: the language the user's messages are written in (the language of their words, not a language they ask for).",
    "",
    "Also decide `ship`, which shows a Ship button that tells the agent to bring the work live:",
    "- true only when the reply says finished work is ready to go live and just waits for the user's go-ahead: it asks whether to commit and push, merge, deploy, release, publish, tag or roll out, or says it is ready to ship.",
    "- false when the work is unfinished, the reply reports failures or open questions about the change, everything is already live, or nothing in the conversation can go live.",
    '- When ship is true, leave out plain go-ahead suggestions ("yes, ship it", "publish it"); the Ship button covers them. Keep suggestions that change what goes live or do something else first.',
    "",
    'Reply with only a JSON object: {"language": "<user\'s language>", "ship": true|false, "suggestions": ["…", "…"]}.'
  ]
  if (args.decisionCards) parts.splice(parts.length - 1, 0, ...decisionCardsPromptRules(), "")
  if (args.userMessages.length > 0) {
    parts.push("", "<user_recent_messages>")
    for (const message of args.userMessages) {
      parts.push("<message>", message, "</message>")
    }
    parts.push("</user_recent_messages>")
  }
  parts.push("", "<agent_reply>", args.reply, "</agent_reply>")
  return parts.join("\n")
}

/** Pull the suggestion strings out of a model reply; tolerant of fences and prose. */
export function parseSuggestions(raw: string, count: number): string[] {
  const start = raw.indexOf("[")
  const end = raw.lastIndexOf("]")
  let items: unknown = null
  if (start !== -1 && end > start) {
    try {
      items = JSON.parse(raw.slice(start, end + 1))
    } catch {
      items = null
    }
  }
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    if (typeof item !== "string") continue
    const text = item
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["'„“]+|["'“”]+$/g, "")
      .replace(/\.$/, "")
      .trim()
    if (text === "" || text.length > MAX_SUGGESTION_CHARS) continue
    const dedupeKey = text.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push(text)
    if (result.length >= count) break
  }
  return result
}

/** Whether the model marked the reply as ready to ship; false when unclear. */
export function parseShip(raw: string): boolean {
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start === -1 || end <= start) return false
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1))
    return typeof value === "object" && value !== null && "ship" in value && value.ship === true
  } catch {
    return false
  }
}

const evalTurnSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  tools: z.array(z.string()).optional()
})

const evalCasesSchema = z.array(
  z.object({
    name: z.string().min(1),
    reply: z.string().min(1),
    userMessages: z.array(z.string()).default([]),
    title: z.string().optional(),
    turns: z.array(evalTurnSchema).optional(),
    git: z
      .object({
        available: z.boolean().default(true),
        branch: z.string().nullable().default("main"),
        defaultBranch: z.string().nullable().default("main"),
        uncommittedFiles: z.number().int().min(0).default(0),
        aheadOfMergeBase: z.number().int().min(0).default(0),
        aheadOfOriginDefault: z.number().int().min(0).default(0)
      })
      .optional(),
    pr: z
      .object({
        available: z.boolean().default(true),
        number: z.number().int().positive().optional(),
        title: z.string().optional(),
        state: z.enum(["draft", "open", "merged", "closed"]).optional(),
        checksState: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]).optional(),
        totalChecks: z.number().int().min(0).optional(),
        passedChecks: z.number().int().min(0).optional(),
        failedChecks: z.number().int().min(0).optional(),
        pendingChecks: z.number().int().min(0).optional(),
        reviewState: z.string().optional(),
        mergeability: z.string().optional(),
        autoMerge: z.boolean().optional(),
        inMergeQueue: z.boolean().nullable().optional()
      })
      .optional(),
    activity: z
      .object({
        archived: z.boolean().default(false),
        runningBackgroundCommands: z.number().int().min(0).default(0),
        runningBackgroundAgents: z.number().int().min(0).default(0),
        runningWorkflows: z.number().int().min(0).default(0),
        activePlanModes: z.number().int().min(0).default(0),
        activeDescendants: z.number().int().min(0).default(0),
        runningDescendants: z.number().int().min(0).default(0),
        pendingTodos: z.array(z.string()).default([]),
        contextUsedTokens: z.number().int().min(0).nullable().default(null),
        contextWindowTokens: z.number().int().min(0).nullable().default(null),
        contextUsageRatio: z.number().min(0).max(1).nullable().default(null),
        compactionSuggested: z.boolean().default(false)
      })
      .optional(),
    openInlineDecisions: z.boolean().optional(),
    expect: z
      .object({
        ship: z.boolean().optional(),
        shipKind: z.enum(["live", "pr", "git"]).optional(),
        fix: z.boolean().optional(),
        fixKind: z.enum(["ci", "local"]).optional(),
        verify: z.boolean().optional(),
        implement: z.boolean().optional(),
        monitor: z.boolean().optional(),
        discard: z.boolean().optional(),
        archive: z.boolean().optional(),
        compact: z.boolean().optional(),
        remember: z.boolean().optional(),
        logTask: z.boolean().optional(),
        skipSuggestions: z.boolean().optional(),
        min: z.number().int().min(0).optional(),
        max: z.number().int().min(0).optional()
      })
      .default({})
  })
)
type EvalCase = z.infer<typeof evalCasesSchema>[number]

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const queue = [...items.entries()]
  const boxes: Array<{ readonly value: R } | undefined> = Array.from({ length: queue.length }, () => undefined)
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length) {
      const entry = queue[cursor++]
      if (entry === undefined) break
      const [index, item] = entry
      boxes[index] = { value: await fn(item) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker))
  return boxes.flatMap((box) => (box ? [box.value] : []))
}

function evalCaseToContext(
  test: EvalCase,
  cards: InlineDecisions | null
): {
  title: string | null
  turns: ContextTurn[]
  git: ThreadGitContext
  pr: ThreadPrContext
  activity: ThreadActivityContext
  signals: ThreadWorkspaceSignals
  openInlineDecisions: boolean
} {
  const openInlineDecisions = test.openInlineDecisions ?? (cards !== null || mayContainDecisionCards(test.reply))
  const effectiveReply = cards?.text ?? test.reply
  const turns: ContextTurn[] =
    test.turns && test.turns.length > 0
      ? test.turns.map((turn, idx, all) =>
          idx === all.length - 1 && turn.role === "assistant" && cards ? { ...turn, text: effectiveReply } : { ...turn }
        )
      : [...test.userMessages.map((text): ContextTurn => ({ role: "user", text })), { role: "assistant", text: effectiveReply }]
  const git: ThreadGitContext = test.git
    ? {
        ...test.git,
        dirty: test.git.uncommittedFiles > 0,
        unpushed: Math.max(test.git.aheadOfMergeBase, test.git.aheadOfOriginDefault) > 0,
        changes: test.git.uncommittedFiles + Math.max(test.git.aheadOfMergeBase, test.git.aheadOfOriginDefault)
      }
    : { ...EMPTY_GIT_CONTEXT }
  const pr: ThreadPrContext = test.pr ? { ...test.pr } : { ...EMPTY_PR_CONTEXT }
  const activity: ThreadActivityContext = test.activity ? { ...EMPTY_ACTIVITY_CONTEXT, ...test.activity } : { ...EMPTY_ACTIVITY_CONTEXT }
  const signals = extractWorkspaceSignals(turns)
  return { title: test.title ?? null, turns, git, pr, activity, signals, openInlineDecisions }
}

interface SuggestionsCacheEntry {
  cacheKey: string
  key: string
  suggestions: string[]
  ship: boolean
}

interface ActionsCacheEntry {
  cacheKey: string
  result: ActionsResult
}

function rememberLru<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key)
  map.set(key, value)
  while (map.size > MEMORY_CACHE_SIZE) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function formatScores(scores: ActionScores | null): string {
  if (!scores) return ""
  const entries: Array<[string, number]> = [
    ["shipLive", scores.shipLive],
    ["shipGit", scores.shipGit],
    ["fix", scores.fixErrors],
    ["verify", scores.verify],
    ["impl", scores.implement],
    ["mon", scores.monitor],
    ["disc", scores.discard],
    ["arch", scores.archive],
    ["mem", scores.remember],
    ["task", scores.logTask],
    ["comp", scores.compact],
    ["sug", scores.needsSuggestions]
  ]
  const notable = entries.filter(([key, value]) => value >= 0.25 || key === "sug")
  const list = notable.length > 0 ? notable : entries.slice(0, 4)
  return ` (${list.map(([key, value]) => `${key}=${value.toFixed(2)}`).join(" ")})`
}

function formatShipTag(ship: ShipDecision | null): string | null {
  if (!ship) return null
  if (ship.kind === "live") return "[Ship:live]"
  if (ship.kind === "pr") return `[Ship:pr(#${ship.prNumber})]`
  return `[Ship:git(${ship.changes}→${ship.branch})]`
}

function formatFixTag(fix: FixDecision | null): string | null {
  if (!fix) return null
  if (fix.kind === "ci") {
    return fix.prNumber !== undefined ? `[Fix:ci(#${fix.prNumber})]` : "[Fix:ci]"
  }
  return "[Fix:local]"
}

function formatCompactTag(compact: CompactDecision | null): string | null {
  if (!compact) return null
  return `[Compact(${compact.usedPercent}%)]`
}

function formatActionTags(actions: {
  ship: ShipDecision | null
  fix: FixDecision | null
  verify: boolean
  implement: boolean
  monitor: boolean
  discard: boolean
  archive: boolean
  compact: CompactDecision | null
  remember: boolean
  logTask: boolean
  skipSuggestions?: boolean
}): string[] {
  return [
    formatFixTag(actions.fix),
    formatShipTag(actions.ship),
    actions.verify ? "[Verify]" : null,
    actions.implement ? "[Implement]" : null,
    actions.monitor ? "[Monitor]" : null,
    actions.discard ? "[Discard]" : null,
    actions.archive ? "[Archive]" : null,
    formatCompactTag(actions.compact),
    actions.remember ? "[Remember]" : null,
    actions.logTask ? "[LogTask]" : null,
    actions.skipSuggestions ? "(skip-llm)" : null
  ].filter((tag): tag is string => tag !== null)
}

function emptyActionsResult(input: {
  key: string | null
  source: "decision-model" | "fallback"
  provider: string | null
  model: string | null
}): ActionsResult {
  return {
    key: input.key,
    source: input.source,
    provider: input.provider,
    model: input.model,
    ship: null,
    fix: null,
    verify: false,
    implement: false,
    monitor: false,
    discard: false,
    archive: false,
    compact: null,
    remember: false,
    logTask: false,
    skipSuggestions: false,
    scores: null
  }
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    model: {
      type: "string",
      label: "Model",
      description: "Claude model id that writes the follow-up suggestions. A small, fast model keeps them quick.",
      default: "claude-haiku-5-5"
    },
    count: {
      type: "number",
      label: "Maximum suggestions",
      description: `At most how many quick actions to offer (1–${MAX_SUGGESTIONS}); fewer or none when the reply leaves little to answer.`,
      default: 3
    },
    claudePath: {
      type: "string",
      label: "Claude Code command",
      description: "The claude executable on the bb server machine.",
      default: "claude"
    },
    baseUrl: {
      type: "string",
      label: "Base URL",
      description:
        "Optional ANTHROPIC_BASE_URL override for the claude command. Empty routes through the Account Pooler automatically when it is on, otherwise uses the machine's own Claude login.",
      default: ""
    },
    authToken: {
      type: "string",
      label: "Auth token",
      description: "Optional ANTHROPIC_AUTH_TOKEN sent to the Base URL override. Not needed for the Account Pooler.",
      secret: true
    },
    decisionProvider: {
      type: "select",
      label: "Decision model provider",
      description:
        "Fast decision model used to evaluate lifecycle and utility chips (Fix, Ship, Verify, Implement, Monitor, Discard, Archive, Compact, Remember, Log Task) with full thread context. Auto uses GEMINI_API_KEY, OPENROUTER_API_KEY or OPENAI_API_KEY when present.",
      options: ["auto", "openrouter", "gemini", "openai", "off"],
      experimental_optionLabels: {
        auto: "Auto (detect from key / env)",
        openrouter: "OpenRouter (Gemini Decision 2, GPT-6 Luna, …)",
        gemini: "Google AI Studio (Gemini Decision 2)",
        openai: "OpenAI Decisions (GPT-6 Luna)",
        off: "Off (classic LLM + git fallback)"
      },
      default: "auto"
    },
    decisionModel: {
      type: "string",
      label: "Decision model",
      description:
        "Optional decision model id override. Empty uses google/gemini-decision-2 (OpenRouter), gemini-decision-2 (Gemini), or gpt-6-luna (OpenAI).",
      default: ""
    },
    decisionApiKey: {
      type: "string",
      label: "Decision API key",
      description:
        "Optional API key for the decision provider. Leave empty to use GEMINI_API_KEY, OPENROUTER_API_KEY or OPENAI_API_KEY from the bb server environment.",
      secret: true
    },
    decisionBaseUrl: {
      type: "string",
      label: "Decision base URL",
      description: "Optional endpoint override for the decision model provider (for proxies, Azure, or self-hosted decision servers).",
      default: ""
    },
    ship: {
      type: "boolean",
      label: "Ship button",
      description:
        "Show a Ship / Merge PR chip when finished work can go live (push, merge, deploy, release, publish …) or the git workspace has verified unshipped changes.",
      default: true
    },
    shipLivePrompt: {
      type: "string",
      label: "Ship prompt",
      description:
        "The message Ship sends when the agent says work is ready to go live. Empty uses the built-in prompt (go live the way the agent proposed, checks first).",
      experimental_multiline: true,
      default: ""
    },
    shipPrompt: {
      type: "string",
      label: "Ship prompt for git changes",
      description:
        "The message Ship sends for uncommitted or unpushed changes the agent did not offer to ship itself. {branch} becomes the default branch. Empty uses the built-in prompt (commit, rebase, test, push).",
      experimental_multiline: true,
      default: ""
    },
    fix: {
      type: "boolean",
      label: "Fix CI / Fix button",
      description: "Show a Fix CI or Fix chip when PR checks are failing or tests/build failed without a blocking user question.",
      default: true
    },
    fixPrompt: {
      type: "string",
      label: "Fix prompt",
      description: "Optional override for the message Fix / Fix CI sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    verify: {
      type: "boolean",
      label: "Verify button",
      description:
        "Show a Verify chip when code was edited in this thread without running tests, typecheck, lint, or build after the final edit.",
      default: true
    },
    verifyPrompt: {
      type: "string",
      label: "Verify prompt",
      description: "Optional override for the message Verify sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    implement: {
      type: "boolean",
      label: "Implement button",
      description: "Show an Implement chip when the agent presented a concrete plan ready to execute with no open blockers.",
      default: true
    },
    implementPrompt: {
      type: "string",
      label: "Implement prompt",
      description: "Optional override for the message Implement sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    monitor: {
      type: "boolean",
      label: "Monitor button",
      description:
        "Show a Monitor chip when CI, PR checks, a deploy, release, build or background job from this thread is still running and worth watching.",
      default: true
    },
    monitorPrompt: {
      type: "string",
      label: "Monitor prompt",
      description:
        "The message Monitor sends when something external from this thread is still in progress. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    discard: {
      type: "boolean",
      label: "Discard button",
      description: "Show a Discard chip when an experiment or spike was abandoned while uncommitted changes remain in git.",
      default: true
    },
    discardPrompt: {
      type: "string",
      label: "Discard prompt",
      description: "Optional override for the message Discard sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    archive: {
      type: "boolean",
      label: "Archive button",
      description: "Show a one-click Archive chip when the thread is completely finished, git is clean, and nothing is still running.",
      default: true
    },
    compact: {
      type: "boolean",
      label: "Compact button",
      description:
        "Show a one-click Compact chip when context usage is high (≥ 60% or compaction offered) and the thread reached a clean milestone.",
      default: true
    },
    remember: {
      type: "boolean",
      label: "Remember button",
      description:
        "Show a Remember chip when the thread surfaced a durable preference, correction, or gotcha worth saving via bb memory / AGENTS.md.",
      default: true
    },
    rememberPrompt: {
      type: "string",
      label: "Remember prompt",
      description: "Optional override for the message Remember sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    logTask: {
      type: "boolean",
      label: "Log Task button",
      description:
        "Show a Log Task chip when the agent flagged a concrete out-of-scope bug or deferred follow-up worth capturing in bb tasks.",
      default: true
    },
    logTaskPrompt: {
      type: "string",
      label: "Log Task prompt",
      description: "Optional override for the message Log Task sends. Empty uses the built-in prompt.",
      experimental_multiline: true,
      default: ""
    },
    skipRedundantSuggestions: {
      type: "boolean",
      label: "Skip redundant reply suggestions",
      description:
        "Skip the slower Claude suggestion call when the decision model confirms a primary action chip or Inline Decisions cards already cover the reply.",
      default: true
    }
  })

  let current = await settings.get()
  const getCount = () => Math.min(MAX_SUGGESTIONS, Math.max(1, Math.round(Number(current.count) || 3)))

  // Caches: memory first, kv so reloads keep them.
  const suggestionsMemory = new Map<string, SuggestionsCacheEntry>()
  const suggestionsInFlight = new Map<string, Promise<SuggestionsResult>>()
  const actionsMemory = new Map<string, ActionsCacheEntry>()
  const actionsInFlight = new Map<string, Promise<ActionsResult>>()
  const suggestionsKvKey = (threadId: string) => `thread:${threadId}`
  const actionsKvKey = (threadId: string) => `actions:${threadId}`

  let poolRoute: { route: PoolRoute; until: number } | null = null
  /** Which plugin serves Inline Decisions' extract RPC; null while it is off or not installed. */
  let inlineDecisionsSource: { pluginId: string | null; until: number } | null = null
  const inlineDecisionsMemory = new Map<string, InlineDecisions | null>()

  settings.onChange((next) => {
    current = next
    poolRoute = null
    actionsMemory.clear()
  })

  async function accountPoolRoute(): Promise<PoolRoute> {
    if (poolRoute !== null && poolRoute.until > Date.now()) return poolRoute.route
    const [source] = await bb.sdk.plugins.experimental_discoverRpc({
      method: ACCOUNT_POOL_ROUTE_METHOD
    })
    const route: PoolRoute =
      source === undefined
        ? null
        : await bb.sdk.plugins
            .callRpc({
              pluginId: source.pluginId,
              method: ACCOUNT_POOL_ROUTE_METHOD,
              input: { api: "anthropic-messages" },
              outputSchema: poolRouteSchema,
              signal: AbortSignal.timeout(10_000)
            })
            .then((result) => (result.kind === "routed" ? result : null))
    poolRoute = { route, until: Date.now() + ACCOUNT_POOL_ROUTE_TTL_MS }
    return route
  }

  async function inlineDecisionsPluginId(): Promise<string | null> {
    if (inlineDecisionsSource !== null && inlineDecisionsSource.until > Date.now()) return inlineDecisionsSource.pluginId
    const [source] = await bb.sdk.plugins.experimental_discoverRpc({ method: INLINE_DECISIONS_EXTRACT_METHOD })
    const pluginId = source?.pluginId ?? null
    inlineDecisionsSource = { pluginId, until: Date.now() + INLINE_DECISIONS_DISCOVERY_TTL_MS }
    return pluginId
  }

  /**
   * The reply's Inline Decisions cards, or null when it has none or the
   * Inline Decisions plugin is not on (then the cards show as plain code and
   * suggestions may answer them as usual).
   */
  async function inlineDecisions(reply: string): Promise<InlineDecisions | null> {
    if (!mayContainDecisionCards(reply) || reply.length > MAX_INLINE_DECISIONS_CHARS) return null
    let pluginId: string | null
    try {
      pluginId = await inlineDecisionsPluginId()
    } catch (error) {
      bb.log.warn(`Inline Decisions discovery failed: ${errorMessage(error)}`)
      return null
    }
    if (pluginId === null) return null
    const memoKey = `${pluginId}:${replyHash(reply)}`
    if (inlineDecisionsMemory.has(memoKey)) return inlineDecisionsMemory.get(memoKey) ?? null
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId,
        method: INLINE_DECISIONS_EXTRACT_METHOD,
        input: { markdown: reply },
        outputSchema: inlineDecisionsSchema,
        signal: AbortSignal.timeout(5_000)
      })
      const value = result.decisions.length > 0 ? result : null
      rememberLru(inlineDecisionsMemory, memoKey, value)
      return value
    } catch (error) {
      inlineDecisionsSource = null
      bb.log.warn(`Inline Decisions extract failed: ${errorMessage(error)}`)
      return null
    }
  }

  async function environment(): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const name of INHERITED_SESSION_VARIABLES) delete env[name]
    // Fail fast instead of letting the CLI's ten retries run into the timeout.
    env.CLAUDE_CODE_MAX_RETRIES = "2"
    if (current.baseUrl) {
      env.ANTHROPIC_BASE_URL = current.baseUrl
      if (current.authToken) env.ANTHROPIC_AUTH_TOKEN = current.authToken
      return env
    }
    const route = await accountPoolRoute().catch((error: unknown) => {
      bb.log.warn(`Account Pooler route unavailable: ${errorMessage(error)}`)
      return null
    })
    if (route !== null) {
      env.ANTHROPIC_BASE_URL = route.baseUrl
      env.ANTHROPIC_AUTH_TOKEN = route.token
    }
    return env
  }

  async function complete(prompt: string, signal: AbortSignal): Promise<string> {
    const env = await environment()
    const result = await run(
      current.claudePath,
      [
        "--print",
        "--model",
        current.model,
        "--effort",
        "low",
        "--tools",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--system-prompt",
        SYSTEM_PROMPT
      ],
      { env, input: prompt, signal }
    )
    const text = result.stdout.trim()
    if (result.code !== 0 || text === "") {
      poolRoute = null
      const detail = failureDetail(result.stderr, text)
      throw new Error(`claude exited with code ${result.code}${detail ? `: ${detail}` : ""}`)
    }
    return text
  }

  /** One classic LLM call for a reply; no thread, no cache. */
  async function predictSuggestions(input: {
    reply: string
    userMessages: readonly string[]
    title: string | null
    /** The reply's Inline Decisions cards; their choices are not offered again. */
    cards: InlineDecisions | null
  }): Promise<{ suggestions: string[]; ship: boolean }> {
    const count = getCount()
    const decisions: readonly InlineDecision[] = input.cards?.decisions ?? []
    const prompt = buildPrompt({
      reply: clip(input.cards?.text ?? input.reply, MAX_REPLY_CHARS),
      userMessages: input.userMessages.map((message) => clip(message, MAX_PROMPT_CHARS)),
      title: input.title,
      count,
      decisionCards: decisions.length > 0
    })
    const raw = await complete(prompt, AbortSignal.timeout(45_000))
    return { suggestions: dropSuggestionsCoveredByCards(parseSuggestions(raw, count), decisions), ship: parseShip(raw) }
  }

  function currentDecisionConfig() {
    return resolveDecisionConfig({
      provider: isDecisionProviderSetting(current.decisionProvider) ? current.decisionProvider : "auto",
      model: current.decisionModel,
      apiKey: current.decisionApiKey,
      baseUrl: current.decisionBaseUrl
    })
  }

  async function cachedSuggestions(threadId: string): Promise<SuggestionsCacheEntry | null> {
    const hit = suggestionsMemory.get(threadId)
    if (hit) return hit
    const stored = await bb.storage.kv.get<SuggestionsCacheEntry>(suggestionsKvKey(threadId))
    if (
      stored &&
      typeof stored.cacheKey === "string" &&
      typeof stored.key === "string" &&
      Array.isArray(stored.suggestions) &&
      typeof stored.ship === "boolean"
    ) {
      rememberLru(suggestionsMemory, threadId, stored)
      return stored
    }
    return null
  }

  async function cachedActions(threadId: string): Promise<ActionsCacheEntry | null> {
    const hit = actionsMemory.get(threadId)
    if (hit) return hit
    const stored = await bb.storage.kv.get<ActionsCacheEntry>(actionsKvKey(threadId))
    if (stored && typeof stored.cacheKey === "string") {
      const parsed = actionsSchema.safeParse(stored.result)
      if (parsed.success) {
        const entry: ActionsCacheEntry = { cacheKey: stored.cacheKey, result: parsed.data }
        rememberLru(actionsMemory, threadId, entry)
        return entry
      }
    }
    return null
  }

  async function recentUserMessages(threadId: string): Promise<string[]> {
    try {
      const events = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "20"
      })
      const messages: string[] = []
      for (const event of events) {
        const text = extractUserTurnText(event.data)
        if (text === null) continue
        messages.push(clip(text, MAX_PROMPT_CHARS))
        if (messages.length >= USER_MESSAGES_FOR_STYLE) break
      }
      return messages.reverse()
    } catch (error) {
      bb.log.warn(`${threadId}: could not read user messages: ${errorMessage(error)}`)
      return []
    }
  }

  async function threadTitle(threadId: string): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId })
      return typeof thread.title === "string" && thread.title.trim() !== "" ? thread.title.trim() : null
    } catch {
      return null
    }
  }

  /** Fast full-context decision model pass for lifecycle & utility chips. */
  async function evaluateActions(threadId: string): Promise<ActionsResult> {
    const config = currentDecisionConfig()
    const anyActionEnabled =
      current.ship ||
      current.fix ||
      current.verify ||
      current.implement ||
      current.monitor ||
      current.discard ||
      current.archive ||
      current.compact ||
      current.remember ||
      current.logTask ||
      current.skipRedundantSuggestions

    if (!config || !anyActionEnabled) {
      const { output } = await bb.sdk.threads.output({ threadId })
      const reply = output?.trim() ?? ""
      return emptyActionsResult({
        key: reply ? replyHash(reply) : null,
        source: "fallback",
        provider: null,
        model: null
      })
    }

    const snapshot = await collectThreadContext(bb, threadId, {
      userMessagesForStyle: USER_MESSAGES_FOR_STYLE,
      maxPromptChars: MAX_PROMPT_CHARS
    })
    if (!snapshot) {
      return emptyActionsResult({
        key: null,
        source: "decision-model",
        provider: config.provider,
        model: config.model
      })
    }

    const key = replyHash(snapshot.latestReply)
    // Open decision cards mean the thread waits for the user in the cards UI.
    const cards = await inlineDecisions(snapshot.latestReply)
    const openCards = cards !== null
    const settingsSignature = [
      current.ship,
      current.fix,
      current.verify,
      current.implement,
      current.monitor,
      current.discard,
      current.archive,
      current.compact,
      current.remember,
      current.logTask,
      current.skipRedundantSuggestions
    ].join(",")
    const cacheKey = createHash("sha256")
      .update(`${DECISION_VERSION}\n${config.provider}\n${config.model}\n${settingsSignature}\n${openCards}\n${snapshot.stateFingerprint}`)
      .digest("hex")
      .slice(0, 24)

    const hit = await cachedActions(threadId)
    if (hit && hit.cacheKey === cacheKey) return hit.result

    const flightKey = `${threadId}:${cacheKey}`
    const pending = actionsInFlight.get(flightKey)
    if (pending) return pending

    const work = (async (): Promise<ActionsResult> => {
      try {
        const turnsForDecision =
          cards !== null
            ? snapshot.turns.map((turn, idx, all) =>
                idx === all.length - 1 && turn.role === "assistant" ? { ...turn, text: cards.text } : turn
              )
            : snapshot.turns
        const contextText = formatContextForDecision({
          ...snapshot,
          turns: turnsForDecision,
          openInlineDecisions: openCards
        })
        const { scores, resolvedModel, latencyMs } = await callDecisionModel(config, contextText, {
          signal: AbortSignal.timeout(12_000)
        })
        const resolved = resolveActions({
          scores,
          git: snapshot.git,
          pr: snapshot.pr,
          activity: snapshot.activity,
          signals: snapshot.signals,
          openCards
        })
        const ship = current.ship ? resolved.ship : null
        const fix = current.fix ? resolved.fix : null
        const verify = current.verify && resolved.verify
        const implement = current.implement && resolved.implement
        const monitor = current.monitor && resolved.monitor
        const discard = current.discard && resolved.discard
        const archive = current.archive && resolved.archive
        const compact = current.compact ? resolved.compact : null
        const remember = current.remember && resolved.remember
        const logTask = current.logTask && resolved.logTask
        const hasActivePrimary = fix !== null || ship !== null || verify || implement || monitor || discard || archive
        const skipSuggestions =
          current.skipRedundantSuggestions &&
          (openCards || hasActivePrimary) &&
          resolved.scores.needsSuggestions < DEFAULT_THRESHOLDS.needsSuggestions

        const result: ActionsResult = {
          key,
          source: "decision-model",
          provider: config.provider,
          model: resolvedModel,
          ship,
          fix,
          verify,
          implement,
          monitor,
          discard,
          archive,
          compact,
          remember,
          logTask,
          skipSuggestions,
          scores: resolved.scores
        }
        const entry: ActionsCacheEntry = { cacheKey, result }
        rememberLru(actionsMemory, threadId, entry)
        await bb.storage.kv.set(actionsKvKey(threadId), entry)
        const tags = formatActionTags(result).join(" ")
        bb.log.info(
          `${threadId}: actions ${tags || "(none)"} via ${config.provider}/${resolvedModel} in ${latencyMs}ms${formatScores(scores)}`
        )
        return result
      } catch (error) {
        bb.log.warn(`${threadId}: decision model failed (${config.provider}/${config.model}), using fallback: ${errorMessage(error)}`)
        return emptyActionsResult({
          key,
          source: "fallback",
          provider: config.provider,
          model: config.model
        })
      }
    })()

    actionsInFlight.set(flightKey, work)
    try {
      return await work
    } finally {
      actionsInFlight.delete(flightKey)
    }
  }

  /** Classic generative LLM pass for short follow-up reply suggestions. */
  async function generateSuggestions(threadId: string): Promise<SuggestionsResult> {
    const { output } = await bb.sdk.threads.output({ threadId })
    const reply = output?.trim() ?? ""
    if (reply === "") return { key: null, suggestions: [], ship: false }

    const key = replyHash(reply)
    const count = getCount()
    const cards = await inlineDecisions(reply)
    const cacheKey = createHash("sha256")
      .update(`${PROMPT_VERSION}\n${count}\n${current.model}\n${cards ? decisionsSignature(cards.decisions) : "-"}\n${reply}`)
      .digest("hex")
      .slice(0, 24)

    const hit = await cachedSuggestions(threadId)
    if (hit && hit.cacheKey === cacheKey) {
      return { key: hit.key, suggestions: hit.suggestions, ship: hit.ship }
    }

    const flightKey = `${threadId}:${cacheKey}`
    const pending = suggestionsInFlight.get(flightKey)
    if (pending) return pending

    const work = (async (): Promise<SuggestionsResult> => {
      const startedAt = Date.now()
      const [userMessages, title] = await Promise.all([recentUserMessages(threadId), threadTitle(threadId)])
      const { suggestions, ship } = await predictSuggestions({ reply, userMessages, title, cards })
      const entry: SuggestionsCacheEntry = { cacheKey, key, suggestions, ship }
      rememberLru(suggestionsMemory, threadId, entry)
      await bb.storage.kv.set(suggestionsKvKey(threadId), entry)
      bb.log.info(
        `${threadId}: ${suggestions.length} suggestions${entry.ship ? " + ship" : ""} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
      )
      return { key, suggestions, ship }
    })()
    suggestionsInFlight.set(flightKey, work)
    try {
      return await work
    } catch (error) {
      bb.log.warn(`${threadId}: generation failed: ${errorMessage(error)}`)
      throw error
    } finally {
      suggestionsInFlight.delete(flightKey)
    }
  }

  async function runEval(
    file: string,
    mode: "all" | "decisions" | "suggestions"
  ): Promise<{ ok: boolean; lines: string[]; results: unknown[] }> {
    const cases = evalCasesSchema.parse(JSON.parse(await readFile(file, "utf8")))
    const decisionConfig = mode !== "suggestions" ? currentDecisionConfig() : null
    if (mode === "decisions" && !decisionConfig) {
      throw new Error(
        "No decision model configured. Set decisionProvider/decisionApiKey or GEMINI_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY."
      )
    }

    const results = await mapLimit(cases, 3, async (test) => {
      try {
        const cards = await inlineDecisions(test.reply)
        const problems: string[] = []
        let suggestions: string[] = []
        let llmShip = false
        let decisionShip: ShipDecision | null = null
        let fix: FixDecision | null = null
        let verify = false
        let implement = false
        let monitor = false
        let discard = false
        let archive = false
        let compact: CompactDecision | null = null
        let remember = false
        let logTask = false
        let skipSuggestions = false
        let scores: ActionScores | null = null
        let decisionLatencyMs: number | null = null

        if (decisionConfig && mode !== "suggestions") {
          const ctx = evalCaseToContext(test, cards)
          const text = formatContextForDecision(ctx)
          const call = await callDecisionModel(decisionConfig, text, {
            signal: AbortSignal.timeout(15_000)
          })
          const resolved = resolveActions({
            scores: call.scores,
            git: ctx.git,
            pr: ctx.pr,
            activity: ctx.activity,
            signals: ctx.signals,
            openCards: ctx.openInlineDecisions
          })
          decisionShip = resolved.ship
          fix = resolved.fix
          verify = resolved.verify
          implement = resolved.implement
          monitor = resolved.monitor
          discard = resolved.discard
          archive = resolved.archive
          compact = resolved.compact
          remember = resolved.remember
          logTask = resolved.logTask
          skipSuggestions = resolved.skipSuggestions
          scores = resolved.scores
          decisionLatencyMs = call.latencyMs
        }

        if (mode !== "decisions") {
          const got = await predictSuggestions({
            reply: test.reply,
            userMessages: test.userMessages,
            title: test.title ?? null,
            cards
          })
          suggestions = got.suggestions
          llmShip = got.ship
        }

        const checkDecisionShip = decisionConfig && mode !== "suggestions"
        const effectiveShip = checkDecisionShip ? decisionShip !== null : llmShip
        const {
          ship,
          shipKind,
          fix: expectFix,
          fixKind,
          verify: expectVerify,
          implement: expectImplement,
          monitor: expectMonitor,
          discard: expectDiscard,
          archive: expectArchive,
          compact: expectCompact,
          remember: expectRemember,
          logTask: expectLogTask,
          skipSuggestions: expectSkipSuggestions,
          min,
          max
        } = test.expect

        // `shipKind: "git" | "pr"` relies on workspace git/PR status, which only
        // the full-context decision model evaluates (classic LLM checks reply only).
        const checkShipHere = ship !== undefined && (checkDecisionShip || (shipKind !== "git" && shipKind !== "pr"))
        if (checkShipHere && effectiveShip !== ship) {
          problems.push(`ship ${effectiveShip}, expected ${ship}`)
        }
        if (shipKind !== undefined && checkDecisionShip && decisionShip?.kind !== shipKind) {
          problems.push(`shipKind ${decisionShip?.kind ?? "none"}, expected ${shipKind}`)
        }
        if (expectFix !== undefined && checkDecisionShip && (fix !== null) !== expectFix) {
          problems.push(`fix ${fix !== null}, expected ${expectFix}`)
        }
        if (fixKind !== undefined && checkDecisionShip && fix?.kind !== fixKind) {
          problems.push(`fixKind ${fix?.kind ?? "none"}, expected ${fixKind}`)
        }
        if (expectVerify !== undefined && checkDecisionShip && verify !== expectVerify) {
          problems.push(`verify ${verify}, expected ${expectVerify}`)
        }
        if (expectImplement !== undefined && checkDecisionShip && implement !== expectImplement) {
          problems.push(`implement ${implement}, expected ${expectImplement}`)
        }
        if (expectMonitor !== undefined && checkDecisionShip && monitor !== expectMonitor) {
          problems.push(`monitor ${monitor}, expected ${expectMonitor}`)
        }
        if (expectDiscard !== undefined && checkDecisionShip && discard !== expectDiscard) {
          problems.push(`discard ${discard}, expected ${expectDiscard}`)
        }
        if (expectArchive !== undefined && checkDecisionShip && archive !== expectArchive) {
          problems.push(`archive ${archive}, expected ${expectArchive}`)
        }
        if (expectCompact !== undefined && checkDecisionShip && (compact !== null) !== expectCompact) {
          problems.push(`compact ${compact !== null}, expected ${expectCompact}`)
        }
        if (expectRemember !== undefined && checkDecisionShip && remember !== expectRemember) {
          problems.push(`remember ${remember}, expected ${expectRemember}`)
        }
        if (expectLogTask !== undefined && checkDecisionShip && logTask !== expectLogTask) {
          problems.push(`logTask ${logTask}, expected ${expectLogTask}`)
        }
        if (expectSkipSuggestions !== undefined && checkDecisionShip && skipSuggestions !== expectSkipSuggestions) {
          problems.push(`skipSuggestions ${skipSuggestions}, expected ${expectSkipSuggestions}`)
        }
        if (mode !== "decisions") {
          if (min !== undefined && suggestions.length < min) {
            problems.push(`${suggestions.length} suggestions, expected ≥ ${min}`)
          }
          if (max !== undefined && suggestions.length > max) {
            problems.push(`${suggestions.length} suggestions, expected ≤ ${max}`)
          }
        }

        return {
          name: test.name,
          suggestions,
          ship: effectiveShip,
          shipDecision: decisionShip,
          fix,
          verify,
          implement,
          monitor,
          discard,
          archive,
          compact,
          remember,
          logTask,
          skipSuggestions,
          scores,
          decisionLatencyMs,
          problems
        }
      } catch (error) {
        return {
          name: test.name,
          suggestions: [],
          ship: false,
          shipDecision: null,
          fix: null,
          verify: false,
          implement: false,
          monitor: false,
          discard: false,
          archive: false,
          compact: null,
          remember: false,
          logTask: false,
          skipSuggestions: false,
          scores: null,
          decisionLatencyMs: null,
          problems: [`failed: ${errorMessage(error)}`]
        }
      }
    })

    const lines = results.map((result) => {
      const chips = formatActionTags({
        ship: result.shipDecision ?? (result.ship ? { kind: "live" } : null),
        fix: result.fix,
        verify: result.verify,
        implement: result.implement,
        monitor: result.monitor,
        discard: result.discard,
        archive: result.archive,
        compact: result.compact,
        remember: result.remember,
        logTask: result.logTask,
        skipSuggestions: result.skipSuggestions
      }).join(" ")
      const sugText =
        mode === "decisions"
          ? ""
          : result.suggestions.length === 0
            ? "(no suggestions)"
            : result.suggestions.map((text) => `"${text}"`).join(", ")
      const timing = result.decisionLatencyMs !== null ? ` [${result.decisionLatencyMs}ms]` : ""
      const body = [chips, sugText].filter(Boolean).join(" ") || "(none)"
      return `${result.problems.length === 0 ? "PASS" : "FAIL"} ${result.name}: ${body}${formatScores(result.scores)}${timing}${result.problems.length ? `  ← ${result.problems.join("; ")}` : ""}`
    })

    const failed = results.filter((result) => result.problems.length > 0).length
    const summaryParts = [
      `${results.length - failed}/${results.length} passed`,
      decisionConfig && mode !== "suggestions"
        ? `decisions: ${decisionConfig.provider}/${decisionConfig.model} (v${DECISION_VERSION})`
        : null,
      mode !== "decisions" ? `suggestions: ${current.model} (prompt v${PROMPT_VERSION})` : null
    ].filter(Boolean)
    lines.push(summaryParts.join(" · "))
    return { ok: failed === 0, lines, results }
  }

  bb.rpc.register(rpcContract, {
    actions_get: ({ threadId }) => evaluateActions(threadId),
    suggestions_get: ({ threadId }) => generateSuggestions(threadId),
    actions_config_get: () => ({
      ship: {
        enabled: current.ship,
        prompt: current.shipPrompt,
        livePrompt: current.shipLivePrompt
      },
      fix: {
        enabled: current.fix,
        prompt: current.fixPrompt
      },
      verify: {
        enabled: current.verify,
        prompt: current.verifyPrompt
      },
      implement: {
        enabled: current.implement,
        prompt: current.implementPrompt
      },
      monitor: {
        enabled: current.monitor,
        prompt: current.monitorPrompt
      },
      discard: {
        enabled: current.discard,
        prompt: current.discardPrompt
      },
      archive: {
        enabled: current.archive
      },
      compact: {
        enabled: current.compact
      },
      remember: {
        enabled: current.remember,
        prompt: current.rememberPrompt
      },
      logTask: {
        enabled: current.logTask,
        prompt: current.logTaskPrompt
      },
      skipRedundantSuggestions: current.skipRedundantSuggestions
    }),
    ship_config_get: () => ({
      enabled: current.ship,
      prompt: current.shipPrompt,
      livePrompt: current.shipLivePrompt
    })
  })

  bb.events.on("thread.deleted", ({ thread }) => {
    suggestionsMemory.delete(thread.id)
    actionsMemory.delete(thread.id)
    void bb.storage.kv.delete(suggestionsKvKey(thread.id)).catch(() => {})
    void bb.storage.kv.delete(actionsKvKey(thread.id)).catch(() => {})
  })

  bb.cli.register({
    name: "quick-actions",
    summary:
      "Show quick actions (Fix, Ship, Verify, Implement, Monitor, Discard, Archive, Compact, Remember, Log Task + replies) or run evals",
    commands: [
      {
        name: "suggest",
        summary: "Generate (or read cached) action chips and suggested replies for a thread",
        usage: "bb quick-actions suggest [thread-id] [--json]"
      },
      {
        name: "actions",
        summary: "Evaluate all lifecycle and utility chips for a thread with the decision model and full context",
        usage: "bb quick-actions actions [thread-id] [--json]"
      },
      {
        name: "eval",
        summary: "Run sample cases through the decision model and/or suggestion prompt; creates no threads",
        usage: "bb quick-actions eval <cases.json> [--mode all|decisions|suggestions] [--json]"
      }
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json")
      let evalMode: "all" | "decisions" | "suggestions" = "all"
      const positional: string[] = []
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!
        if (arg === "--json") continue
        if (arg === "--mode" && i + 1 < argv.length) {
          const val = argv[++i]!
          if (val === "all" || val === "decisions" || val === "suggestions") {
            evalMode = val
            continue
          }
          return { exitCode: 1, stderr: `Invalid --mode "${val}". Use all, decisions, or suggestions.` }
        }
        if (arg.startsWith("--mode=")) {
          const val = arg.slice("--mode=".length)
          if (val === "all" || val === "decisions" || val === "suggestions") {
            evalMode = val
            continue
          }
          return { exitCode: 1, stderr: `Invalid --mode "${val}". Use all, decisions, or suggestions.` }
        }
        positional.push(arg)
      }

      const [command, ...rest] = positional
      const usage = [
        "Usage: bb quick-actions suggest [thread-id] [--json]",
        "       bb quick-actions actions [thread-id] [--json]",
        "       bb quick-actions eval <cases.json> [--mode all|decisions|suggestions] [--json]"
      ].join("\n")

      if (command === undefined || command === "help" || command === "--help") {
        return { exitCode: 0, stdout: usage }
      }

      if (command === "eval") {
        if (rest.length !== 1) return { exitCode: 1, stderr: usage }
        const file = isAbsolute(rest[0]!) ? rest[0]! : resolve(ctx.cwd ?? process.cwd(), rest[0]!)
        try {
          const { ok, lines, results } = await runEval(file, evalMode)
          return {
            exitCode: ok ? 0 : 1,
            stdout: json ? JSON.stringify({ ok, results }) : lines.join("\n")
          }
        } catch (error) {
          return { exitCode: 1, stderr: errorMessage(error) }
        }
      }

      if (command === "actions") {
        if (rest.length > 1) return { exitCode: 1, stderr: usage }
        const threadId = rest[0] ?? ctx.threadId
        if (!threadId) return { exitCode: 1, stderr: `No thread id given.\n${usage}` }
        try {
          const result = await evaluateActions(threadId)
          if (json) return { exitCode: 0, stdout: JSON.stringify(result) }
          if (result.key === null) {
            return { exitCode: 0, stdout: "The thread has no agent reply yet." }
          }
          const lines: string[] = []
          lines.push(
            result.source === "decision-model"
              ? `Source: ${result.provider}/${result.model}`
              : "Source: fallback (no decision model active)"
          )
          const active = formatActionTags(result)
          lines.push(`Actions: ${active.length > 0 ? active.join(" ") : "(none)"}`)
          if (result.scores) {
            const s = result.scores
            lines.push(
              `Scores: shipLive=${s.shipLive.toFixed(3)} shipGit=${s.shipGit.toFixed(3)} fix=${s.fixErrors.toFixed(3)} verify=${s.verify.toFixed(3)} implement=${s.implement.toFixed(3)} monitor=${s.monitor.toFixed(3)} discard=${s.discard.toFixed(3)} archive=${s.archive.toFixed(3)} compact=${s.compact.toFixed(3)} remember=${s.remember.toFixed(3)} logTask=${s.logTask.toFixed(3)} needsSuggestions=${s.needsSuggestions.toFixed(3)}`
            )
          }
          return { exitCode: 0, stdout: lines.join("\n") }
        } catch (error) {
          return { exitCode: 1, stderr: errorMessage(error) }
        }
      }

      if (command !== "suggest" || rest.length > 1) {
        return { exitCode: 1, stderr: usage }
      }

      const threadId = rest[0] ?? ctx.threadId
      if (!threadId) {
        return { exitCode: 1, stderr: `No thread id given.\n${usage}` }
      }
      try {
        const actions = await evaluateActions(threadId)
        const suggestions =
          actions.source === "decision-model" && actions.skipSuggestions
            ? { key: actions.key, suggestions: [], ship: false }
            : await generateSuggestions(threadId)
        const effectiveShip = actions.source === "decision-model" ? actions.ship !== null : suggestions.ship
        if (json) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              key: suggestions.key,
              suggestions: suggestions.suggestions,
              ship: effectiveShip,
              actions
            })
          }
        }
        if (suggestions.key === null) {
          return { exitCode: 0, stdout: "The thread has no agent reply yet." }
        }
        const lines: string[] = []
        if (actions.source === "decision-model") {
          if (actions.fix) {
            lines.push(
              actions.fix.kind === "ci"
                ? `Fix CI: PR ${actions.fix.prNumber ? `#${actions.fix.prNumber} ` : ""}checks are failing`
                : "Fix: failing tests, build, or errors"
            )
          }
          if (actions.ship) {
            lines.push(
              actions.ship.kind === "live"
                ? "Ship: ready to go live"
                : actions.ship.kind === "pr"
                  ? `Merge PR: PR #${actions.ship.prNumber} is green and mergeable`
                  : `Ship: ${actions.ship.changes} git changes → origin/${actions.ship.branch}`
            )
          }
          if (actions.verify) lines.push("Verify: code edited without running verification yet")
          if (actions.implement) lines.push("Implement: concrete plan ready to execute")
          if (actions.monitor) lines.push("Monitor: external work still in progress")
          if (actions.discard) lines.push("Discard: abandoned experiment with uncommitted changes")
          if (actions.archive) lines.push("Archive: thread is ready to archive")
          if (actions.compact) lines.push(`Compact: context ${actions.compact.usedPercent}% full at clean breakpoint`)
          if (actions.remember) lines.push("Remember: durable preference or lesson worth saving")
          if (actions.logTask) lines.push("Log Task: out-of-scope follow-up worth tracking")
        } else if (suggestions.ship) {
          lines.push("Ship: ready to go live")
        }
        if (suggestions.suggestions.length === 0) {
          lines.push(
            actions.source === "decision-model" && actions.skipSuggestions
              ? "Suggestions skipped (covered by quick action)."
              : "No suggestions for the latest reply."
          )
        } else {
          for (const [index, text] of suggestions.suggestions.entries()) {
            lines.push(`${index + 1}. ${text}`)
          }
        }
        return { exitCode: 0, stdout: lines.join("\n") }
      } catch (error) {
        return { exitCode: 1, stderr: errorMessage(error) }
      }
    }
  })

  const decisionConfig = currentDecisionConfig()
  bb.log.info(
    `loaded; ${getCount()} suggestions with ${current.model}; actions via ${
      decisionConfig ? `${decisionConfig.provider}/${decisionConfig.model} (${decisionConfig.keySource})` : "fallback"
    }`
  )
}
