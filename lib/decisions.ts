// Decision model client & action resolver for Quick Actions.
//
// Evaluates thread lifecycle and utility actions in one fast forward pass
// (~150–450 ms) using a dedicated decision model over native fetch:
// - OpenRouter Decisions API (`POST /api/v1/decisions`, default `google/gemini-decision-2`)
// - Google Gemini Decisions API (`POST /v1beta/decisions`, default `gemini-decision-2`)
// - OpenAI Decisions API (`POST /v1/decisions`, default `gpt-6-luna`)
import {
  EMPTY_WORKSPACE_SIGNALS,
  type ThreadActivityContext,
  type ThreadGitContext,
  type ThreadPrContext,
  type ThreadWorkspaceSignals
} from "./context"

export type DecisionProviderSetting = "auto" | "openrouter" | "gemini" | "openai" | "off"
export type ActiveDecisionProvider = "openrouter" | "gemini" | "openai"

export function isDecisionProviderSetting(value: string): value is DecisionProviderSetting {
  return value === "auto" || value === "openrouter" || value === "gemini" || value === "openai" || value === "off"
}

export const DECISION_VERSION = "2"

/** Minimum context-window utilization (60%) before Compact can appear unless bb already offered compaction. */
export const COMPACT_MIN_CONTEXT_RATIO = 0.6

export const DEFAULT_DECISION_MODELS: Record<ActiveDecisionProvider, string> = {
  openrouter: "google/gemini-decision-2",
  gemini: "gemini-decision-2",
  openai: "gpt-6-luna"
}

export const DEFAULT_DECISION_ENDPOINTS: Record<ActiveDecisionProvider, string> = {
  openrouter: "https://openrouter.ai/api/v1/decisions",
  gemini: "https://generativelanguage.googleapis.com/v1beta/decisions",
  openai: "https://api.openai.com/v1/decisions"
}

export interface DecisionThresholds {
  shipLive: number
  shipGit: number
  fixErrors: number
  verify: number
  implement: number
  monitor: number
  discard: number
  archive: number
  remember: number
  logTask: number
  compact: number
  needsSuggestions: number
}

export const DEFAULT_THRESHOLDS: DecisionThresholds = {
  shipLive: 0.65,
  shipGit: 0.65,
  fixErrors: 0.7,
  verify: 0.72,
  implement: 0.72,
  monitor: 0.7,
  discard: 0.8,
  archive: 0.75,
  remember: 0.82,
  logTask: 0.78,
  compact: 0.7,
  needsSuggestions: 0.3
}

export interface ActionScores {
  shipLive: number
  shipGit: number
  fixErrors: number
  verify: number
  implement: number
  monitor: number
  discard: number
  archive: number
  remember: number
  logTask: number
  compact: number
  needsSuggestions: number
}

export const EMPTY_ACTION_SCORES: ActionScores = {
  shipLive: 0,
  shipGit: 0,
  fixErrors: 0,
  verify: 0,
  implement: 0,
  monitor: 0,
  discard: 0,
  archive: 0,
  remember: 0,
  logTask: 0,
  compact: 0,
  needsSuggestions: 0
}

export type ShipDecision =
  | { kind: "live" }
  | { kind: "pr"; prNumber: number; branch: string; title?: string }
  | { kind: "git"; branch: string; changes: number }

export type FixDecision = { kind: "ci"; prNumber?: number; failedChecks?: number } | { kind: "local" }

export interface CompactDecision {
  usedPercent: number
}

export interface ResolvedActions {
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
  /** True when the primary chip or open decision cards already cover the turn and Haiku suggestions can be skipped. */
  skipSuggestions: boolean
  scores: ActionScores
}

export interface ResolvedDecisionConfig {
  provider: ActiveDecisionProvider
  model: string
  endpoint: string
  apiKey: string
  keySource: "setting" | "env"
}

export interface DecisionSettingsInput {
  provider: DecisionProviderSetting
  model: string
  apiKey?: string
  baseUrl?: string
}

const QUESTION_INSTRUCTIONS = {
  ship_live:
    "Based on the thread conversation, git status, and PR status, is finished work ready to go live right now where the agent explicitly offers or asks for the user's go-ahead to commit, push, merge, deploy, release, publish, or tag it (and it is not already live, has no failing checks, and has no unresolved blockers)?",
  ship_git:
    "Based on the full conversation, workspace signals, git status, and PR status, is the implementation complete and verified with unshipped git changes or a merge-ready open PR that is ready to commit, push, or merge now (not half-finished, not unverified code edits, not blocked by failing tests/CI or errors, and not waiting on an open user decision)?",
  fix_errors:
    "Based on the conversation, workspace signals, and PR status, are CI/PR checks failing OR did the agent report failing tests, typecheck, lint, build, or runtime errors that should be investigated and fixed autonomously right now — WITHOUT being blocked by an open design or product question waiting on the user's choice?",
  verify:
    "Based on the conversation, workspace signals, and git status, did the agent edit code or config files and finish its turn WITHOUT running tests, typecheck, build, or end-to-end verification after the latest edits (so verifying the changes is the clear next step before shipping, with no currently failing errors and no open user question blocking verification)?",
  implement:
    "Based on the conversation and thread state, did the agent just present a concrete, actionable implementation plan, spec, or design (not yet implemented in code) waiting for the user's go-ahead to start building, with no unresolved questions, no open decision cards, and no ambiguity blocking execution?",
  monitor:
    "Based on the conversation, git status, and PR status, is something external or asynchronous from this thread currently running, newly triggered, or awaiting an outcome that is worth monitoring until completion — such as CI/GitHub Actions checks, a PR in review/checks/merge queue, a deployment or release rolling out, a build/crawl, or a long-running background job/process — where the final result is not yet confirmed?",
  discard:
    "Based on the conversation and git status, did the user or agent clearly conclude that an experiment, spike, or attempted change did not pan out and should be abandoned, while dirty uncommitted changes still remain in the workspace that should be reverted or cleaned up?",
  archive:
    "Based on the full conversation, git status, PR status, and thread state, is the user's goal in this thread completely finished and resolved (work already shipped/pushed/deployed/merged or question fully answered) with no open questions, no pending proposals, no failing checks, no running tasks, and nothing further left to do so the thread can be archived now?",
  remember:
    "Based on the full conversation and workspace signals, did this thread uncover a genuinely durable, reusable user preference, an explicit correction of the agent's behavior, a standing repo rule, or a non-obvious environment/infra gotcha worth saving to long-term memory or AGENTS.md (and NOT already saved in this thread)? Answer false for routine bug fixes, ordinary feature work, or plain Q&A.",
  log_task:
    "Based on the conversation and workspace signals, did the agent explicitly point out a concrete out-of-scope bug, technical debt, or deferred follow-up task that was intentionally left untouched in this thread and has NOT already been logged as a task?",
  compact:
    "Based on the conversation and thread state, has the thread just finished a self-contained phase, subtask, or milestone (with no active error loop, no unresolved failure, and no unanswered question) so compacting conversation context now is a clean breakpoint?",
  needs_suggestions:
    "Based on the latest assistant reply and thread state, does the reply leave an open question, concrete choices/options, an unaddressed offer, or ambiguity that the user would naturally answer with a short custom message (beyond one-click actions like Ship, Fix, Verify, Implement, Monitor, Discard, Archive, or open inline decision cards)?"
} as const

export type DecisionQuestionKey = keyof typeof QUESTION_INSTRUCTIONS

/**
 * Resolve which decision provider + key to use, or null when disabled / no key
 * is available (triggering seamless fallback to the classic LLM path).
 */
export function resolveDecisionConfig(
  settings: DecisionSettingsInput,
  env: NodeJS.ProcessEnv = process.env
): ResolvedDecisionConfig | null {
  if (settings.provider === "off") return null

  const explicitKey = settings.apiKey?.trim() || ""
  const explicitModel = settings.model.trim()
  const explicitBaseUrl = settings.baseUrl?.trim() || ""

  const detectProviderFromKey = (key: string): ActiveDecisionProvider | null => {
    if (key.startsWith("sk-or-")) return "openrouter"
    if (key.startsWith("AIza")) return "gemini"
    if (key.startsWith("sk-")) return "openai"
    return null
  }

  const detectProviderFromModel = (model: string): ActiveDecisionProvider | null => {
    if (model.includes("/")) return "openrouter"
    if (model.startsWith("gemini")) return "gemini"
    if (model.startsWith("gpt-")) return "openai"
    return null
  }

  let provider: ActiveDecisionProvider | null = null
  let apiKey = ""
  let keySource: "setting" | "env" = "setting"

  if (settings.provider === "auto") {
    if (explicitKey) {
      provider = detectProviderFromKey(explicitKey) ?? detectProviderFromModel(explicitModel) ?? "openrouter"
      apiKey = explicitKey
      keySource = "setting"
    } else if (env.GEMINI_API_KEY?.trim()) {
      provider = "gemini"
      apiKey = env.GEMINI_API_KEY.trim()
      keySource = "env"
    } else if (env.OPENROUTER_API_KEY?.trim()) {
      provider = "openrouter"
      apiKey = env.OPENROUTER_API_KEY.trim()
      keySource = "env"
    } else if (env.OPENAI_API_KEY?.trim()) {
      provider = "openai"
      apiKey = env.OPENAI_API_KEY.trim()
      keySource = "env"
    } else {
      return null
    }
  } else {
    provider = settings.provider
    if (explicitKey) {
      apiKey = explicitKey
      keySource = "setting"
    } else {
      const envVar = provider === "openrouter" ? env.OPENROUTER_API_KEY : provider === "gemini" ? env.GEMINI_API_KEY : env.OPENAI_API_KEY
      if (envVar?.trim()) {
        apiKey = envVar.trim()
        keySource = "env"
      } else {
        return null
      }
    }
  }

  const model = explicitModel || DEFAULT_DECISION_MODELS[provider]
  const endpoint = resolveEndpoint(provider, explicitBaseUrl)

  return { provider, model, endpoint, apiKey, keySource }
}

export function resolveEndpoint(provider: ActiveDecisionProvider, baseUrl: string): string {
  if (!baseUrl) return DEFAULT_DECISION_ENDPOINTS[provider]
  const trimmed = baseUrl.replace(/\/+$/, "")
  if (trimmed.endsWith("/decisions")) return trimmed
  if (provider === "openrouter") {
    return trimmed.endsWith("/api/v1") ? `${trimmed}/decisions` : `${trimmed}/api/v1/decisions`
  }
  if (provider === "gemini") {
    return trimmed.endsWith("/v1beta") || trimmed.endsWith("/v1") ? `${trimmed}/decisions` : `${trimmed}/v1beta/decisions`
  }
  return trimmed.endsWith("/v1") ? `${trimmed}/decisions` : `${trimmed}/v1/decisions`
}

// ---------------------------------------------------------------------------
// Wire builders & parsers

export interface NoulDecisionQuestion {
  type: "noul"
  instructions: string
}

export interface PredicateDecisionQuestion {
  type: "predicate"
  name: string
  instructions: string
}

export type DecisionRequestBody =
  | { model: string; input: string; questions: Record<string, NoulDecisionQuestion> }
  | { model: string; state: string; questions: Record<string, NoulDecisionQuestion> }
  | { model: string; input: string; questions: PredicateDecisionQuestion[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

export function buildDecisionRequest(
  config: ResolvedDecisionConfig,
  contextText: string
): { url: string; headers: Record<string, string>; body: DecisionRequestBody } {
  if (config.provider === "gemini") {
    const questions: Record<string, NoulDecisionQuestion> = {}
    for (const [key, instructions] of Object.entries(QUESTION_INSTRUCTIONS)) {
      questions[key] = { type: "noul", instructions }
    }
    return {
      url: config.endpoint,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.apiKey
      },
      body: {
        model: config.model,
        input: contextText,
        questions
      }
    }
  }

  if (config.provider === "openrouter") {
    const questions: Record<string, NoulDecisionQuestion> = {}
    for (const [key, instructions] of Object.entries(QUESTION_INSTRUCTIONS)) {
      questions[key] = { type: "noul", instructions }
    }
    return {
      url: config.endpoint,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
        "X-Title": "bb Quick Actions"
      },
      body: {
        model: config.model,
        state: contextText,
        questions
      }
    }
  }

  // OpenAI Decisions API
  return {
    url: config.endpoint,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`
    },
    body: {
      model: config.model,
      input: contextText,
      questions: Object.entries(QUESTION_INSTRUCTIONS).map(([name, instructions]) => ({
        type: "predicate",
        name,
        instructions
      }))
    }
  }
}

function clampProbability(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function extractAnswerProbability(answer: unknown): number | null {
  if (typeof answer === "number") return clampProbability(answer)
  if (!isRecord(answer)) return null
  if (typeof answer.noul === "number") return clampProbability(answer.noul)
  if (typeof answer.probability === "number") return clampProbability(answer.probability)
  if (typeof answer.value === "number") return clampProbability(answer.value)
  if (typeof answer.score === "number") return clampProbability(answer.score)
  return null
}

/** Parse decision API responses from OpenRouter, Gemini, or OpenAI into normalized scores. */
export function parseDecisionScores(payload: unknown): ActionScores {
  if (!isRecord(payload)) {
    throw new Error("Decision model returned an empty or non-object payload")
  }
  const answers = payload.answers
  const byName = new Map<string, number>()

  if (isUnknownArray(answers)) {
    for (const entry of answers) {
      if (!isRecord(entry)) continue
      const name = typeof entry.name === "string" ? entry.name : typeof entry.id === "string" ? entry.id : null
      const prob = extractAnswerProbability(entry)
      if (name !== null && prob !== null) byName.set(name, prob)
    }
  } else if (isRecord(answers)) {
    for (const [name, entry] of Object.entries(answers)) {
      const prob = extractAnswerProbability(entry)
      if (prob !== null) byName.set(name, prob)
    }
  } else {
    throw new Error("Decision model response is missing 'answers'")
  }

  if (byName.size === 0) {
    throw new Error("Decision model returned no parseable probability answers")
  }

  return {
    shipLive: byName.get("ship_live") ?? 0,
    shipGit: byName.get("ship_git") ?? 0,
    fixErrors: byName.get("fix_errors") ?? 0,
    verify: byName.get("verify") ?? 0,
    implement: byName.get("implement") ?? 0,
    monitor: byName.get("monitor") ?? 0,
    discard: byName.get("discard") ?? 0,
    archive: byName.get("archive") ?? 0,
    remember: byName.get("remember") ?? 0,
    logTask: byName.get("log_task") ?? 0,
    compact: byName.get("compact") ?? 0,
    needsSuggestions: byName.get("needs_suggestions") ?? 0
  }
}

export async function callDecisionModel(
  config: ResolvedDecisionConfig,
  contextText: string,
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch }
): Promise<{ scores: ActionScores; resolvedModel: string; latencyMs: number }> {
  const fetchFn = options?.fetchImpl ?? fetch
  const req = buildDecisionRequest(config, contextText)
  const startedAt = Date.now()
  const response = await fetchFn(req.url, {
    method: "POST",
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: options?.signal
  })

  const text = await response.text()
  if (!response.ok) {
    let detail = text.slice(0, 260)
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) {
        if (typeof parsed.error === "string") detail = parsed.error
        else if (isRecord(parsed.error) && typeof parsed.error.message === "string") detail = parsed.error.message
        else if (typeof parsed.message === "string") detail = parsed.message
      }
    } catch {
      // keep raw snippet
    }
    throw new Error(`${config.provider} decisions HTTP ${response.status}: ${detail}`)
  }

  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`${config.provider} decisions returned invalid JSON`)
  }

  const scores = parseDecisionScores(json)
  const resolvedModel = isRecord(json) && typeof json.model === "string" && json.model ? json.model : config.model

  return { scores, resolvedModel, latencyMs: Date.now() - startedAt }
}

// ---------------------------------------------------------------------------
// Deterministic guardrails & final action resolution

/**
 * Combine calibrated probabilities from the decision model with deterministic
 * workspace guardrails (git cleanliness, PR checks, command verification,
 * context usage, and active subthreads/tasks).
 *
 * Primary lifecycle actions are mutually exclusive by priority:
 *   fix > ship(live) > verify > ship(pr/git) > implement > monitor > discard > archive
 * Secondary utility actions (compact, remember, logTask) are independently
 * scored with strict guardrails so the UI can surface at most one alongside
 * the primary chip.
 */
export function resolveActions(input: {
  scores: Partial<ActionScores>
  git: ThreadGitContext
  pr: ThreadPrContext
  activity: ThreadActivityContext
  signals?: ThreadWorkspaceSignals
  openCards?: boolean
  thresholds?: Partial<DecisionThresholds>
}): ResolvedActions {
  const thresholds: DecisionThresholds = {
    ...DEFAULT_THRESHOLDS,
    ...input.thresholds
  }
  const scores: ActionScores = {
    ...EMPTY_ACTION_SCORES,
    ...input.scores
  }
  const { git, pr, activity } = input
  const signals = input.signals ?? EMPTY_WORKSPACE_SIGNALS
  const openCards = input.openCards === true

  const hasGitChanges = git.available && (git.dirty || git.unpushed)
  const hasRunningWork =
    activity.runningBackgroundCommands > 0 ||
    activity.runningBackgroundAgents > 0 ||
    activity.runningWorkflows > 0 ||
    activity.runningDescendants > 0
  const prFailing = pr.available && pr.checksState === "failing"
  const hasPendingPrWork = pr.available && (pr.checksState === "pending" || pr.checksState === "failing" || pr.inMergeQueue === true)
  const prMergeReady =
    pr.available &&
    pr.state === "open" &&
    pr.checksState === "passing" &&
    pr.mergeability === "mergeable" &&
    !git.dirty &&
    pr.number !== undefined

  // 1. Fix CI / Fix local errors: failing PR checks or recent command failure
  //    that isn't blocked by an open design question or decision card.
  let fix: FixDecision | null = null
  if (!activity.archived && !openCards && scores.fixErrors >= thresholds.fixErrors) {
    if (prFailing) {
      fix = {
        kind: "ci",
        ...(pr.number !== undefined ? { prNumber: pr.number } : {}),
        ...(pr.failedChecks !== undefined ? { failedChecks: pr.failedChecks } : {})
      }
    } else if (signals.hasRecentCommandFailure || scores.fixErrors >= 0.85) {
      fix = { kind: "local" }
    }
  }

  // 2. Verify: code edits exist without passing verification after the final
  //    edit. Beats ship(git) so untested code gets verified before shipping.
  const canVerify =
    !activity.archived &&
    !openCards &&
    fix === null &&
    !prFailing &&
    !hasRunningWork &&
    !signals.verifiedAfterLastEdit &&
    ((signals.hasCodeEdits && scores.verify >= thresholds.verify) || (hasGitChanges && scores.verify >= 0.82))

  // 3. Ship: explicit live go-ahead > merge-ready open PR > verified git changes.
  //    Never offers git/PR ship while PR checks are pending/failing or queued.
  let ship: ShipDecision | null = null
  if (!activity.archived && !openCards && fix === null && !prFailing) {
    if (scores.shipLive >= thresholds.shipLive && !(canVerify && scores.shipLive < 0.85)) {
      ship = { kind: "live" }
    } else if (!canVerify && !hasPendingPrWork) {
      if (prMergeReady && pr.number !== undefined && scores.shipGit >= thresholds.shipGit) {
        ship = {
          kind: "pr",
          prNumber: pr.number,
          branch: git.defaultBranch || "main",
          ...(pr.title ? { title: pr.title } : {})
        }
      } else if (hasGitChanges && scores.shipGit >= thresholds.shipGit) {
        ship = {
          kind: "git",
          branch: git.defaultBranch || "main",
          changes: Math.max(1, git.changes)
        }
      }
    }
  }

  const verify = canVerify && ship === null

  // 4. Implement: concrete plan ready to execute with no open blockers.
  const implement =
    !activity.archived &&
    !openCards &&
    fix === null &&
    ship === null &&
    !verify &&
    !hasRunningWork &&
    !prFailing &&
    scores.implement >= thresholds.implement

  // 5. Monitor: external CI, deploy, PR checks, or background job still running.
  const monitor = !activity.archived && fix === null && ship === null && !verify && !implement && scores.monitor >= thresholds.monitor

  // 6. Discard: abandoned spike with dirty uncommitted workspace files.
  const discard =
    !activity.archived &&
    !openCards &&
    git.available &&
    git.dirty &&
    fix === null &&
    ship === null &&
    !verify &&
    !implement &&
    !monitor &&
    scores.discard >= thresholds.discard

  // 7. Archive: completely done, clean git, no running/pending work, no open cards.
  const archive =
    !activity.archived &&
    !openCards &&
    fix === null &&
    ship === null &&
    !verify &&
    !implement &&
    !monitor &&
    !discard &&
    !hasGitChanges &&
    !hasRunningWork &&
    !hasPendingPrWork &&
    scores.archive >= thresholds.archive

  // Secondary utility actions (strictly gated; UI surfaces at most one).
  const contextRatio = activity.contextUsageRatio
  const contextHeavy = activity.compactionSuggested || (contextRatio !== null && contextRatio >= COMPACT_MIN_CONTEXT_RATIO)
  const compact: CompactDecision | null =
    !activity.archived && !openCards && !archive && !hasRunningWork && fix === null && contextHeavy && scores.compact >= thresholds.compact
      ? { usedPercent: contextRatio !== null ? Math.round(contextRatio * 100) : 75 }
      : null

  const remember = !activity.archived && !openCards && !signals.alreadySavedMemory && scores.remember >= thresholds.remember
  const logTask = !activity.archived && !openCards && !signals.alreadyLoggedTask && scores.logTask >= thresholds.logTask

  // Short-circuit the slower generative Haiku call when a primary action or
  // open Inline Decisions cards already fully cover the turn.
  const hasPrimaryAction = fix !== null || ship !== null || verify || implement || monitor || discard || archive
  const skipSuggestions = (openCards || hasPrimaryAction) && scores.needsSuggestions < thresholds.needsSuggestions

  return {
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
    scores
  }
}
