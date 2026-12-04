// Quick Actions — backend.
//
// Generates short, actionable follow-up prompts for the latest agent reply in
// a thread. The composer banner (app.tsx) asks for them over RPC once a turn
// has ended; the result is cached per thread and keyed by a hash of the reply,
// so reopening a thread does not call the model again.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const MAX_SUGGESTIONS = 4;

const suggestionsSchema = z.object({
  /** Hash of the agent reply the suggestions answer; null when there is none. */
  key: z.string().nullable(),
  suggestions: z.array(z.string()),
});
export type SuggestionsResult = z.infer<typeof suggestionsSchema>;

export const rpcContract = defineRpcContract({
  suggestions_get: {
    input: z.object({ threadId: z.string().min(1).max(200) }),
    output: suggestionsSchema,
  },
});

// Variables a parent Claude Code session sets; a nested one-shot run must not
// inherit them.
const INHERITED_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
];

const SYSTEM_PROMPT =
  "You suggest the user's next message in a chat with a coding agent. Reply with only a JSON array of strings.";

/** Longest agent reply and user prompt passed to the model, in characters. */
const MAX_REPLY_CHARS = 8_000;
const MAX_PROMPT_CHARS = 2_000;
const MAX_SUGGESTION_CHARS = 140;
const MEMORY_CACHE_SIZE = 300;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: tmpdir(),
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Keep the end of a long reply: its conclusion and questions sit there.
  const head = Math.floor(max * 0.25);
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head))}`;
}

export function buildPrompt(args: {
  reply: string;
  userPrompt: string | null;
  title: string | null;
  count: number;
}): string {
  const parts = [
    `Below is the latest reply of a coding agent to its user${args.title ? ` in a conversation titled "${args.title}"` : ""}.`,
    `Write up to ${args.count} short messages the user is most likely to send next, each a direct, actionable reaction to that reply.`,
    "",
    "Rules:",
    "- Each one is a complete instruction to the agent, written as the user (imperative, e.g. \"Clone the Owen repos and tell me what needs work\").",
    "- Act on what the reply offers, proposes, asks or leaves open: pick an option it lists, approve its proposed next step, answer its question, ask it to fix what it found.",
    "- Be specific: name the concrete files, repos, options or items from the reply instead of saying \"it\" or \"that\".",
    `- At most ${MAX_SUGGESTION_CHARS} characters each, ideally under 70. No numbering, no quotes inside, no trailing period.`,
    "- Write in the language the user writes in (see their last message); if unknown, use the reply's language.",
    "- Each suggestion must be different in intent. Order them by likelihood.",
    "- If nothing sensible follows (e.g. a plain greeting or a finished task with nothing left), return fewer items or [].",
    "",
    'Reply with only a JSON array of strings, e.g. ["…", "…"].',
  ];
  if (args.userPrompt) {
    parts.push("", "<user_last_message>", args.userPrompt, "</user_last_message>");
  }
  parts.push("", "<agent_reply>", args.reply, "</agent_reply>");
  return parts.join("\n");
}

/** Pull the suggestion strings out of a model reply; tolerant of fences and prose. */
export function parseSuggestions(raw: string, count: number): string[] {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  let items: unknown = null;
  if (start !== -1 && end > start) {
    try {
      items = JSON.parse(raw.slice(start, end + 1));
    } catch {
      items = null;
    }
  }
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const text = item
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["'„“]+|["'“”]+$/g, "")
      .replace(/\.$/, "")
      .trim();
    if (text === "" || text.length > MAX_SUGGESTION_CHARS * 1.5) continue;
    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(text);
    if (result.length >= count) break;
  }
  return result;
}

interface CacheEntry {
  key: string;
  suggestions: string[];
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    model: {
      type: "string",
      label: "Model",
      description:
        "Claude model id that writes the suggestions. A small, fast model keeps them quick.",
      default: "claude-haiku-5-5",
    },
    count: {
      type: "number",
      label: "Number of suggestions",
      description: `How many quick actions to offer (1–${MAX_SUGGESTIONS}).`,
      default: 3,
    },
    claudePath: {
      type: "string",
      label: "Claude Code command",
      description: "The claude executable on the bb server machine.",
      default: "claude",
    },
    baseUrl: {
      type: "string",
      label: "Base URL",
      description:
        "Optional ANTHROPIC_BASE_URL for the claude command, such as the Account Pooler route. Empty uses the machine's own Claude login.",
      default: "",
    },
    authToken: {
      type: "string",
      label: "Auth token",
      description:
        "Optional ANTHROPIC_AUTH_TOKEN sent to the base URL, such as an Account Pooler machine token.",
      secret: true,
    },
  });
  const { model, claudePath, baseUrl, authToken, count: rawCount } =
    await settings.get();
  const count = Math.min(
    MAX_SUGGESTIONS,
    Math.max(1, Math.round(Number(rawCount) || 3)),
  );

  function environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of INHERITED_SESSION_VARIABLES) delete env[name];
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    if (authToken) env.ANTHROPIC_AUTH_TOKEN = authToken;
    return env;
  }

  async function complete(prompt: string, signal: AbortSignal): Promise<string> {
    const result = await run(
      claudePath,
      [
        "--print",
        "--model",
        model,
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
        SYSTEM_PROMPT,
      ],
      { env: environment(), input: prompt, signal },
    );
    const text = result.stdout.trim();
    if (result.code !== 0 || text === "") {
      const detail = (result.stderr.trim() || text).slice(0, 300);
      throw new Error(
        `claude exited with code ${result.code}${detail ? `: ${detail}` : ""}`,
      );
    }
    return text;
  }

  // Thread id → latest suggestions. Memory first, kv so reloads keep them.
  const memory = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<SuggestionsResult>>();
  const kvKey = (threadId: string) => `thread:${threadId}`;

  function remember(threadId: string, entry: CacheEntry) {
    memory.delete(threadId);
    memory.set(threadId, entry);
    while (memory.size > MEMORY_CACHE_SIZE) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
    }
  }

  async function cached(threadId: string): Promise<CacheEntry | null> {
    const hit = memory.get(threadId);
    if (hit) return hit;
    const stored = await bb.storage.kv.get<CacheEntry>(kvKey(threadId));
    if (stored && typeof stored.key === "string" && Array.isArray(stored.suggestions)) {
      remember(threadId, stored);
      return stored;
    }
    return null;
  }

  async function latestUserPrompt(threadId: string): Promise<string | null> {
    try {
      const history = await bb.sdk.threads.promptHistory({ threadId, limit: "1" });
      const entry = history[0];
      if (!entry) return null;
      const text = entry.input
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n")
        .trim();
      return text === "" ? null : clip(text, MAX_PROMPT_CHARS);
    } catch {
      return null;
    }
  }

  async function threadTitle(threadId: string): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const title = (thread as { title?: unknown }).title;
      return typeof title === "string" && title.trim() !== "" ? title.trim() : null;
    } catch {
      return null;
    }
  }

  async function generate(threadId: string): Promise<SuggestionsResult> {
    const { output } = await bb.sdk.threads.output({ threadId });
    const reply = output?.trim() ?? "";
    if (reply === "") return { key: null, suggestions: [] };
    const key = createHash("sha256").update(reply).digest("hex").slice(0, 24);

    const hit = await cached(threadId);
    if (hit && hit.key === key) return hit;

    const flightKey = `${threadId}:${key}`;
    const pending = inFlight.get(flightKey);
    if (pending) return pending;

    const work = (async (): Promise<SuggestionsResult> => {
      const startedAt = Date.now();
      const [userPrompt, title] = await Promise.all([
        latestUserPrompt(threadId),
        threadTitle(threadId),
      ]);
      const prompt = buildPrompt({
        reply: clip(reply, MAX_REPLY_CHARS),
        userPrompt,
        title,
        count,
      });
      const raw = await complete(prompt, AbortSignal.timeout(45_000));
      const suggestions = parseSuggestions(raw, count);
      const entry: CacheEntry = { key, suggestions };
      remember(threadId, entry);
      await bb.storage.kv.set(kvKey(threadId), entry);
      bb.log.info(
        `${threadId}: ${suggestions.length} suggestions in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
      );
      return entry;
    })();
    inFlight.set(flightKey, work);
    try {
      return await work;
    } catch (error) {
      bb.log.warn(
        `${threadId}: generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    } finally {
      inFlight.delete(flightKey);
    }
  }

  bb.rpc.register(rpcContract, {
    suggestions_get: ({ threadId }) => generate(threadId),
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    memory.delete(thread.id);
    void bb.storage.kv.delete(kvKey(thread.id)).catch(() => {});
  });

  bb.cli.register({
    name: "quick-actions",
    summary: "Show the quick-action suggestions for a thread's latest agent reply",
    commands: [
      {
        name: "suggest",
        summary:
          "Generate (or read cached) quick actions for a thread's latest agent reply",
        usage: "bb quick-actions suggest [thread-id] [--json]",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const [command, ...rest] = argv.filter((arg) => arg !== "--json");
      const usage = "Usage: bb quick-actions suggest [thread-id] [--json]";
      if (command === undefined || command === "help" || command === "--help") {
        return { exitCode: 0, stdout: usage };
      }
      if (command !== "suggest" || rest.length > 1) {
        return { exitCode: 1, stderr: usage };
      }
      const threadId = rest[0] ?? ctx.threadId;
      if (!threadId) {
        return { exitCode: 1, stderr: `No thread id given.\n${usage}` };
      }
      try {
        const result = await generate(threadId);
        if (json) return { exitCode: 0, stdout: JSON.stringify(result) };
        if (result.key === null) {
          return { exitCode: 0, stdout: "The thread has no agent reply yet." };
        }
        return {
          exitCode: 0,
          stdout:
            result.suggestions.length === 0
              ? "No suggestions for the latest reply."
              : result.suggestions.map((text, index) => `${index + 1}. ${text}`).join("\n"),
        };
      } catch (error) {
        return {
          exitCode: 1,
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  bb.log.info(`loaded; ${count} suggestions with ${model}`);
}
