// Quick Actions — backend.
//
// Generates short, actionable follow-up prompts for the latest agent reply in
// a thread. The composer banner (app.tsx) asks for them over RPC once a turn
// has ended; the result is cached per thread and keyed by a hash of the reply,
// so reopening a thread does not call the model again.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const MAX_SUGGESTIONS = 4;

const suggestionsSchema = z.object({
  /** Hash of the agent reply the suggestions answer; null when there is none. */
  key: z.string().nullable(),
  suggestions: z.array(z.string()),
  /** The reply has finished work ready to go live that only waits for a go-ahead. */
  ship: z.boolean(),
});
export type SuggestionsResult = z.infer<typeof suggestionsSchema>;

export const rpcContract = defineRpcContract({
  suggestions_get: {
    input: z.object({ threadId: z.string().min(1).max(200) }),
    output: suggestionsSchema,
  },
  ship_config_get: {
    input: z.object({}),
    output: z.object({
      /** Show the Ship chip when something can go live. */
      enabled: z.boolean(),
      /** Custom git ship prompt ({branch} = default branch); empty uses the built-in one. */
      prompt: z.string(),
      /** Custom prompt for work the agent says is ready to go live; empty uses the built-in one. */
      livePrompt: z.string(),
    }),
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

/** The Account Pooler's discoverable RPC that hands a plugin its own route. */
const ACCOUNT_POOL_ROUTE_METHOD = "account-pool.v1.route";
const ACCOUNT_POOL_ROUTE_TTL_MS = 10 * 60 * 1_000;
const poolRouteSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("routed"),
    baseUrl: z.string().url(),
    token: z.string().min(1),
  }),
  z.object({ kind: z.literal("unavailable") }),
]);
type PoolRoute = { baseUrl: string; token: string } | null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SYSTEM_PROMPT =
  "You suggest the user's next message in a chat with a coding agent. Reply with only the requested JSON.";

/** Longest agent reply and user prompt passed to the model, in characters. */
const MAX_REPLY_CHARS = 8_000;
const MAX_PROMPT_CHARS = 2_000;
/** Hard cap; the prompt asks for far less. Longer items are dropped. */
const MAX_SUGGESTION_CHARS = 90;
/** How many of the user's latest messages show the model their style. */
const USER_MESSAGES_FOR_STYLE = 3;
/** Bump when the prompt changes so cached suggestions are regenerated. */
const PROMPT_VERSION = "9";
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
    child.on("error", (error) => {
      if (!options.signal?.aborted) return reject(error);
      // Keep what the CLI said before the timeout, not just "aborted".
      const detail = failureDetail(stderr, stdout);
      reject(new Error(`${command} timed out${detail ? `: ${detail}` : ""}`));
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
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
    .filter((line) => line !== "");
  const real = lines.filter((line) => !line.startsWith("⚠"));
  return (real.pop() ?? lines.pop() ?? "").slice(0, 300);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Keep the end of a long reply: its conclusion and questions sit there.
  const head = Math.floor(max * 0.25);
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head))}`;
}

export function buildPrompt(args: {
  reply: string;
  userMessages: readonly string[];
  title: string | null;
  count: number;
}): string {
  // Approach after Qwen Code's follow-up suggestions (Apache-2.0), which model
  // Claude Code's prompt suggestions: predict what the user would type next,
  // in their own words, instead of what an assistant thinks they should do.
  const parts = [
    `Predict up to ${args.count} messages this user would most naturally type next in their chat with a coding agent${args.title ? ` (conversation: "${args.title}")` : ""}. ${args.count} is a limit, not a target: most replies deserve one or two, many deserve none.`,
    "",
    "First read the END of the agent's latest reply: that is where it offers options, proposes a next step, asks a question or leaves something open. Then read the user's recent messages to see what they are after and how they write.",
    "",
    "Your job is to predict what THEY would type, not what you think they should do. The test: would they think \"I was just about to type that\"? Only include a suggestion that clearly passes it.",
    "",
    "Typical cases:",
    "- The agent offers options → the options they would pick, each as its own suggestion (\"go with option B\", \"do both\").",
    "- The agent proposes a next step or asks whether to continue → \"yes, do it\" or the step itself (\"update the comment\").",
    "- The agent reports a problem or a gap → \"fix that\" with what to fix.",
    "- The agent reports finished work and leaves nothing open (no question, no proposal, no problem) → usually no suggestions at all. Do not invent chores such as checking, verifying or asking about status.",
    "",
    "Rules:",
    "- Write exactly like this user writes: same language, tone, casing and brevity. Mostly 2 to 8 words, one short sentence, never more than 80 characters.",
    "- Be specific where it helps (\"run the tests\" beats \"continue\"), but do not cram details in; the agent has the context.",
    "- Never: praise or thanks (\"looks good\"), AI voice (\"Let me…\", \"I'll…\"), new ideas or tasks the reply did not raise, several sentences, explanations.",
    "- The suggestions must differ in intent. Most likely first.",
    "- When in doubt, leave it out: an empty list is a good answer, and fewer strong suggestions beat more weak ones.",
    "- Language: the language the user's messages are written in (the language of their words, not a language they ask for).",
    "",
    "Also decide `ship`, which shows a Ship button that tells the agent to bring the work live:",
    "- true only when the reply says finished work is ready to go live and just waits for the user's go-ahead: it asks whether to commit and push, merge, deploy, release, publish, tag or roll out, or says it is ready to ship.",
    "- false when the work is unfinished, the reply reports failures or open questions about the change, everything is already live, or nothing in the conversation can go live.",
    "- When ship is true, leave out plain go-ahead suggestions (\"yes, ship it\", \"publish it\"); the Ship button covers them. Keep suggestions that change what goes live or do something else first.",
    "",
    'Reply with only a JSON object: {"language": "<user\'s language>", "ship": true|false, "suggestions": ["…", "…"]}.',
  ];
  if (args.userMessages.length > 0) {
    parts.push("", "<user_recent_messages>");
    for (const message of args.userMessages) {
      parts.push("<message>", message, "</message>");
    }
    parts.push("</user_recent_messages>");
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
    if (text === "" || text.length > MAX_SUGGESTION_CHARS) continue;
    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(text);
    if (result.length >= count) break;
  }
  return result;
}

const evalCasesSchema = z.array(
  z.object({
    name: z.string().min(1),
    reply: z.string().min(1),
    userMessages: z.array(z.string()).default([]),
    title: z.string().optional(),
    expect: z
      .object({
        ship: z.boolean().optional(),
        min: z.number().int().min(0).optional(),
        max: z.number().int().min(0).optional(),
      })
      .default({}),
  }),
);

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Whether the model marked the reply as ready to ship; false when unclear. */
export function parseShip(raw: string): boolean {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return false;
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as { ship?: unknown };
    return value.ship === true;
  } catch {
    return false;
  }
}

interface CacheEntry {
  key: string;
  suggestions: string[];
  ship: boolean;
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
      label: "Maximum suggestions",
      description: `At most how many quick actions to offer (1–${MAX_SUGGESTIONS}); fewer or none when the reply leaves little to answer.`,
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
        "Optional ANTHROPIC_BASE_URL override for the claude command. Empty routes through the Account Pooler automatically when it is on, otherwise uses the machine's own Claude login.",
      default: "",
    },
    authToken: {
      type: "string",
      label: "Auth token",
      description:
        "Optional ANTHROPIC_AUTH_TOKEN sent to the Base URL override. Not needed for the Account Pooler.",
      secret: true,
    },
    ship: {
      type: "boolean",
      label: "Ship button",
      description:
        "Lead the quick actions with a Ship chip when something can go live: the agent says finished work is ready (push, deploy, release, publish …), or the thread's git workspace has changes that are not on origin yet.",
      default: true,
    },
    shipLivePrompt: {
      type: "string",
      label: "Ship prompt",
      description:
        "The message Ship sends when the agent says work is ready to go live. Empty uses the built-in prompt (go live the way the agent proposed, checks first).",
      experimental_multiline: true,
      default: "",
    },
    shipPrompt: {
      type: "string",
      label: "Ship prompt for git changes",
      description:
        "The message Ship sends for uncommitted or unpushed changes the agent did not offer to ship itself. {branch} becomes the default branch. Empty uses the built-in prompt (commit, rebase, test, push).",
      experimental_multiline: true,
      default: "",
    },
  });
  const {
    model,
    claudePath,
    baseUrl,
    authToken,
    count: rawCount,
    ship,
    shipPrompt,
    shipLivePrompt,
  } = await settings.get();
  const count = Math.min(
    MAX_SUGGESTIONS,
    Math.max(1, Math.round(Number(rawCount) || 3)),
  );

  /**
   * A route of this plugin's own through the Account Pooler, asked for over
   * its discoverable RPC and kept for a while; null without a pool.
   */
  let poolRoute: { route: PoolRoute; until: number } | null = null;
  async function accountPoolRoute(): Promise<PoolRoute> {
    if (poolRoute !== null && poolRoute.until > Date.now()) return poolRoute.route;
    const [source] = await bb.sdk.plugins.experimental_discoverRpc({
      method: ACCOUNT_POOL_ROUTE_METHOD,
    });
    const route: PoolRoute =
      source === undefined
        ? null
        : await bb.sdk.plugins
            .callRpc({
              pluginId: source.pluginId,
              method: ACCOUNT_POOL_ROUTE_METHOD,
              input: { api: "anthropic-messages" },
              outputSchema: poolRouteSchema,
              signal: AbortSignal.timeout(10_000),
            })
            .then((result) => (result.kind === "routed" ? result : null));
    poolRoute = { route, until: Date.now() + ACCOUNT_POOL_ROUTE_TTL_MS };
    return route;
  }

  async function environment(): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of INHERITED_SESSION_VARIABLES) delete env[name];
    // Fail fast instead of letting the CLI's ten retries run into the timeout.
    env.CLAUDE_CODE_MAX_RETRIES = "2";
    if (baseUrl) {
      env.ANTHROPIC_BASE_URL = baseUrl;
      if (authToken) env.ANTHROPIC_AUTH_TOKEN = authToken;
      return env;
    }
    const route = await accountPoolRoute().catch((error: unknown) => {
      bb.log.warn(`Account Pooler route unavailable: ${errorMessage(error)}`);
      return null;
    });
    if (route !== null) {
      env.ANTHROPIC_BASE_URL = route.baseUrl;
      env.ANTHROPIC_AUTH_TOKEN = route.token;
    }
    return env;
  }

  async function complete(prompt: string, signal: AbortSignal): Promise<string> {
    const env = await environment();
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
      { env, input: prompt, signal },
    );
    const text = result.stdout.trim();
    if (result.code !== 0 || text === "") {
      // Ask the pool for a fresh route next time, e.g. after a rotated token.
      poolRoute = null;
      const detail = failureDetail(result.stderr, text);
      throw new Error(
        `claude exited with code ${result.code}${detail ? `: ${detail}` : ""}`,
      );
    }
    return text;
  }

  /** One model call for a reply; no thread, no cache. */
  async function predict(input: {
    reply: string;
    userMessages: readonly string[];
    title: string | null;
  }): Promise<{ suggestions: string[]; ship: boolean }> {
    const prompt = buildPrompt({
      reply: clip(input.reply, MAX_REPLY_CHARS),
      userMessages: input.userMessages.map((message) => clip(message, MAX_PROMPT_CHARS)),
      title: input.title,
      count,
    });
    const raw = await complete(prompt, AbortSignal.timeout(45_000));
    return { suggestions: parseSuggestions(raw, count), ship: parseShip(raw) };
  }

  /**
   * Run sample replies through the prompt and check the results, without
   * creating threads. See evals/cases.json for the format.
   */
  async function runEval(file: string): Promise<{ ok: boolean; lines: string[]; results: unknown[] }> {
    const cases = evalCasesSchema.parse(JSON.parse(await readFile(file, "utf8")));
    const results = await mapLimit(cases, 3, async (test) => {
      try {
        const got = await predict({
          reply: test.reply,
          userMessages: test.userMessages,
          title: test.title ?? null,
        });
        const problems: string[] = [];
        const { ship, min, max } = test.expect;
        if (ship !== undefined && got.ship !== ship) problems.push(`ship ${got.ship}, expected ${ship}`);
        if (min !== undefined && got.suggestions.length < min) problems.push(`${got.suggestions.length} suggestions, expected ≥ ${min}`);
        if (max !== undefined && got.suggestions.length > max) problems.push(`${got.suggestions.length} suggestions, expected ≤ ${max}`);
        return { name: test.name, ...got, problems };
      } catch (error) {
        return {
          name: test.name,
          suggestions: [],
          ship: false,
          problems: [`failed: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    });
    const lines = results.map(
      (result) =>
        `${result.problems.length === 0 ? "PASS" : "FAIL"} ${result.name}: ${result.ship ? "[Ship] " : ""}${result.suggestions.length === 0 ? "(none)" : result.suggestions.map((text) => `"${text}"`).join(", ")}${result.problems.length ? `  ← ${result.problems.join("; ")}` : ""}`,
    );
    const failed = results.filter((result) => result.problems.length > 0).length;
    lines.push(`${results.length - failed}/${results.length} passed (prompt v${PROMPT_VERSION}, ${model})`);
    return { ok: failed === 0, lines, results };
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
    if (
      stored &&
      typeof stored.key === "string" &&
      Array.isArray(stored.suggestions) &&
      typeof stored.ship === "boolean"
    ) {
      remember(threadId, stored);
      return stored;
    }
    return null;
  }

  /**
   * The user's last few messages, oldest first, to match their language and
   * style. Read from the thread's turn requests: unlike prompt history, they
   * include the message that started the thread.
   */
  async function recentUserMessages(threadId: string): Promise<string[]> {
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
        messages.push(clip(text, MAX_PROMPT_CHARS));
        if (messages.length >= USER_MESSAGES_FOR_STYLE) break;
      }
      return messages.reverse();
    } catch (error) {
      bb.log.warn(
        `${threadId}: could not read user messages: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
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
    if (reply === "") return { key: null, suggestions: [], ship: false };
    const key = createHash("sha256")
      .update(`${PROMPT_VERSION}\n${count}\n${model}\n${reply}`)
      .digest("hex")
      .slice(0, 24);

    const hit = await cached(threadId);
    if (hit && hit.key === key) return hit;

    const flightKey = `${threadId}:${key}`;
    const pending = inFlight.get(flightKey);
    if (pending) return pending;

    const work = (async (): Promise<SuggestionsResult> => {
      const startedAt = Date.now();
      const [userMessages, title] = await Promise.all([
        recentUserMessages(threadId),
        threadTitle(threadId),
      ]);
      const { suggestions, ship } = await predict({ reply, userMessages, title });
      const entry: CacheEntry = { key, suggestions, ship };
      remember(threadId, entry);
      await bb.storage.kv.set(kvKey(threadId), entry);
      bb.log.info(
        `${threadId}: ${suggestions.length} suggestions${entry.ship ? " + ship" : ""} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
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
    ship_config_get: () => ({ enabled: ship, prompt: shipPrompt, livePrompt: shipLivePrompt }),
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    memory.delete(thread.id);
    void bb.storage.kv.delete(kvKey(thread.id)).catch(() => {});
  });

  bb.cli.register({
    name: "quick-actions",
    summary: "Show the quick-action suggestions for a thread, or test the prompt on sample replies",
    commands: [
      {
        name: "suggest",
        summary:
          "Generate (or read cached) quick actions for a thread's latest agent reply",
        usage: "bb quick-actions suggest [thread-id] [--json]",
      },
      {
        name: "eval",
        summary:
          "Run sample agent replies through the prompt and check the results; creates no threads",
        usage: "bb quick-actions eval <cases.json> [--json]",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const [command, ...rest] = argv.filter((arg) => arg !== "--json");
      const usage =
        "Usage: bb quick-actions suggest [thread-id] [--json]\n       bb quick-actions eval <cases.json> [--json]";
      if (command === undefined || command === "help" || command === "--help") {
        return { exitCode: 0, stdout: usage };
      }
      if (command === "eval") {
        if (rest.length !== 1) return { exitCode: 1, stderr: usage };
        const file = isAbsolute(rest[0]!) ? rest[0]! : resolve(ctx.cwd ?? process.cwd(), rest[0]!);
        try {
          const { ok, lines, results } = await runEval(file);
          return {
            exitCode: ok ? 0 : 1,
            stdout: json ? JSON.stringify({ ok, results }) : lines.join("\n"),
          };
        } catch (error) {
          return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
        }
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
          stdout: [
            ...(result.ship ? ["Ship: ready to go live"] : []),
            ...(result.suggestions.length === 0
              ? ["No suggestions for the latest reply."]
              : result.suggestions.map((text, index) => `${index + 1}. ${text}`)),
          ].join("\n"),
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
