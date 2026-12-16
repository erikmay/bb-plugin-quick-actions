// Decision model client & action resolver for Quick Actions.
//
// Evaluates fixed thread actions (Ship, Monitor, Archive) in one fast forward
// pass (~120–200 ms) using a dedicated decision model over native fetch:
// - OpenRouter Decisions API (`POST /api/v1/decisions`, default `google/gemini-decision-2`)
// - Google Gemini Decisions API (`POST /v1beta/decisions`, default `gemini-decision-2`)
// - OpenAI Decisions API (`POST /v1/decisions`, default `gpt-6-luna`)
import type { ThreadActivityContext, ThreadGitContext, ThreadPrContext } from "./context"

export type DecisionProviderSetting = "auto" | "openrouter" | "gemini" | "openai" | "off"
export type ActiveDecisionProvider = "openrouter" | "gemini" | "openai"

export function isDecisionProviderSetting(value: string): value is DecisionProviderSetting {
  return value === "auto" || value === "openrouter" || value === "gemini" || value === "openai" || value === "off"
}

export const DECISION_VERSION = "1"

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
  monitor: number
  archive: number
}

export const DEFAULT_THRESHOLDS: DecisionThresholds = {
  shipLive: 0.65,
  shipGit: 0.65,
  monitor: 0.7,
  archive: 0.75
}

export interface ActionScores {
  shipLive: number
  shipGit: number
  monitor: number
  archive: number
}

export type ShipDecision = { kind: "live" } | { kind: "git"; branch: string; changes: number }

export interface ResolvedActions {
  ship: ShipDecision | null
  monitor: boolean
  archive: boolean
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
    "Based on the full conversation and git status, does the workspace have uncommitted or unpushed git changes representing completed work that is ready to commit and push now (not half-finished, not blocked by failing tests or errors, and not waiting on an open user decision before implementation is finished)?",
  monitor:
    "Based on the conversation, git status, and PR status, is something external or asynchronous from this thread currently running, newly triggered, or awaiting an outcome that is worth monitoring until completion — such as CI/GitHub Actions checks, a PR in review/checks/merge queue, a deployment or release rolling out, a build/crawl, or a long-running background job/process — where the final result is not yet confirmed?",
  archive:
    "Based on the full conversation, git status, PR status, and thread state, is the user's goal in this thread completely finished and resolved (work already shipped/pushed/deployed/merged or question fully answered) with no open questions, no pending proposals, no failing checks, no running tasks, and nothing further left to do so the thread can be archived now?"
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
    monitor: byName.get("monitor") ?? 0,
    archive: byName.get("archive") ?? 0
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
 * workspace guardrails (git cleanliness, PR checks, active subthreads/tasks).
 */
export function resolveActions(input: {
  scores: ActionScores
  git: ThreadGitContext
  pr: ThreadPrContext
  activity: ThreadActivityContext
  thresholds?: Partial<DecisionThresholds>
}): ResolvedActions {
  const thresholds: DecisionThresholds = {
    ...DEFAULT_THRESHOLDS,
    ...input.thresholds
  }
  const { scores, git, pr, activity } = input

  // Ship: agent's explicit offer to bring finished work live wins; otherwise
  // git changes qualify only when git actually has unshipped changes AND the
  // decision model agrees the work is ready to ship (not broken / WIP).
  const hasGitChanges = git.available && (git.dirty || git.unpushed)
  let ship: ShipDecision | null = null
  if (!activity.archived) {
    if (scores.shipLive >= thresholds.shipLive) {
      ship = { kind: "live" }
    } else if (hasGitChanges && scores.shipGit >= thresholds.shipGit) {
      ship = {
        kind: "git",
        branch: git.defaultBranch || "main",
        changes: Math.max(1, git.changes)
      }
    }
  }

  // Monitor: external CI/deploy/PR checks/background job still worth watching.
  const monitor = !activity.archived && scores.monitor >= thresholds.monitor

  // Archive: only when the model is confident the thread is done AND hard
  // safety guardrails confirm nothing is dirty, running, pending, or ready to
  // ship/monitor.
  const hasRunningWork =
    activity.runningBackgroundCommands > 0 ||
    activity.runningBackgroundAgents > 0 ||
    activity.runningWorkflows > 0 ||
    activity.runningDescendants > 0
  const hasPendingPrWork = pr.available && (pr.checksState === "pending" || pr.checksState === "failing" || pr.inMergeQueue === true)

  const archive =
    !activity.archived &&
    ship === null &&
    !monitor &&
    !hasGitChanges &&
    !hasRunningWork &&
    !hasPendingPrWork &&
    scores.archive >= thresholds.archive

  return { ship, monitor, archive, scores }
}
