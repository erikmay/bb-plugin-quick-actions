import { describe, expect, it } from "vitest"
import {
  EMPTY_ACTIVITY_CONTEXT,
  EMPTY_GIT_CONTEXT,
  EMPTY_PR_CONTEXT,
  buildGitContext,
  buildStateFingerprint,
  extractTurnsFromTimelineRows,
  formatContextForDecision
} from "../lib/context.ts"
import {
  buildDecisionRequest,
  callDecisionModel,
  parseDecisionScores,
  resolveActions,
  resolveDecisionConfig,
  resolveEndpoint
} from "../lib/decisions.ts"

describe("provider & config resolution", () => {
  it("off returns null even when env keys exist", () => {
    const cfg = resolveDecisionConfig(
      { provider: "off", model: "" },
      { GEMINI_API_KEY: "AIza-test", OPENROUTER_API_KEY: "sk-or-test", OPENAI_API_KEY: "sk-test" }
    )
    expect(cfg).toBeNull()
  })

  it("auto detects provider from explicit key prefix", () => {
    const or = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "sk-or-v1-abc" }, {})
    expect(or?.provider).toBe("openrouter")
    expect(or?.model).toBe("google/gemini-decision-2")
    expect(or?.keySource).toBe("setting")

    const gem = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "AIzaSyTest123" }, {})
    expect(gem?.provider).toBe("gemini")
    expect(gem?.model).toBe("gemini-decision-2")

    const oai = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "sk-proj-123" }, {})
    expect(oai?.provider).toBe("openai")
    expect(oai?.model).toBe("gpt-6-luna")
  })

  it("auto env priority prefers gemini -> openrouter -> openai", () => {
    const g = resolveDecisionConfig(
      { provider: "auto", model: "" },
      { GEMINI_API_KEY: "AIza1", OPENROUTER_API_KEY: "sk-or-1", OPENAI_API_KEY: "sk-1" }
    )
    expect(g?.provider).toBe("gemini")

    const o = resolveDecisionConfig({ provider: "auto", model: "" }, { OPENROUTER_API_KEY: "sk-or-1", OPENAI_API_KEY: "sk-1" })
    expect(o?.provider).toBe("openrouter")
    expect(o?.model).toBe("google/gemini-decision-2")

    const a = resolveDecisionConfig({ provider: "auto", model: "" }, { OPENAI_API_KEY: "sk-1" })
    expect(a?.provider).toBe("openai")
    expect(a?.model).toBe("gpt-6-luna")
  })

  it("resolveEndpoint handles base URLs with or without version suffixes", () => {
    expect(resolveEndpoint("openrouter", "https://proxy.example.com")).toBe("https://proxy.example.com/api/v1/decisions")
    expect(resolveEndpoint("openrouter", "https://proxy.example.com/api/v1/")).toBe("https://proxy.example.com/api/v1/decisions")
    expect(resolveEndpoint("gemini", "https://custom.google.dev")).toBe("https://custom.google.dev/v1beta/decisions")
    expect(resolveEndpoint("openai", "https://oai.azure.com/openai/v1")).toBe("https://oai.azure.com/openai/v1/decisions")
    expect(resolveEndpoint("openai", "https://oai.azure.com/v1/decisions")).toBe("https://oai.azure.com/v1/decisions")
  })
})

describe("wire format builders & parsers", () => {
  it("buildDecisionRequest builds provider-specific wire schemas", () => {
    const ctx = "<conversation>\n[ASSISTANT]\nDone!\n</conversation>"

    const orReq = buildDecisionRequest(
      {
        provider: "openrouter",
        model: "google/gemini-decision-2",
        endpoint: "https://openrouter.ai/api/v1/decisions",
        apiKey: "k-or",
        keySource: "env"
      },
      ctx
    )
    expect(orReq.headers.Authorization).toBe("Bearer k-or")
    expect("state" in orReq.body).toBe(true)
    if ("state" in orReq.body) {
      expect(orReq.body.state).toBe(ctx)
      expect(orReq.body.questions.ship_live?.type).toBe("noul")
    }

    const gemReq = buildDecisionRequest(
      {
        provider: "gemini",
        model: "gemini-decision-2",
        endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
        apiKey: "k-gem",
        keySource: "env"
      },
      ctx
    )
    expect(gemReq.headers["x-goog-api-key"]).toBe("k-gem")
    expect("input" in gemReq.body && !Array.isArray(gemReq.body.questions)).toBe(true)
    if ("input" in gemReq.body && !Array.isArray(gemReq.body.questions)) {
      expect(gemReq.body.input).toBe(ctx)
      expect(gemReq.body.questions.monitor?.type).toBe("noul")
    }

    const oaiReq = buildDecisionRequest(
      {
        provider: "openai",
        model: "gpt-6-luna",
        endpoint: "https://api.openai.com/v1/decisions",
        apiKey: "k-oai",
        keySource: "env"
      },
      ctx
    )
    expect(oaiReq.headers.Authorization).toBe("Bearer k-oai")
    expect(Array.isArray(oaiReq.body.questions)).toBe(true)
    if (Array.isArray(oaiReq.body.questions)) {
      expect(oaiReq.body.questions.find((q) => q.name === "archive")?.type).toBe("predicate")
    }
  })

  it("parseDecisionScores handles both map (Gemini/OpenRouter) and array (OpenAI) answers", () => {
    const fromMap = parseDecisionScores({
      answers: {
        ship_live: { type: "noul", noul: 0.91, confidence: 0.91 },
        ship_git: { type: "noul", noul: 0.12 },
        monitor: { type: "noul", noul: 0.04 },
        archive: { type: "noul", noul: 0.02 }
      }
    })
    expect(fromMap).toEqual({ shipLive: 0.91, shipGit: 0.12, monitor: 0.04, archive: 0.02 })

    const fromArray = parseDecisionScores({
      answers: [
        { type: "predicate", name: "ship_live", probability: 0.05 },
        { type: "predicate", name: "ship_git", probability: 0.88 },
        { type: "predicate", name: "monitor", probability: 0.77 },
        { type: "predicate", name: "archive", probability: 0.01 }
      ]
    })
    expect(fromArray).toEqual({ shipLive: 0.05, shipGit: 0.88, monitor: 0.77, archive: 0.01 })
  })

  it("callDecisionModel handles HTTP 200 and surfaces structured API errors", async () => {
    const cfg = resolveDecisionConfig({ provider: "openrouter", model: "google/gemini-decision-2", apiKey: "sk-or-test" })
    expect(cfg).not.toBeNull()
    if (!cfg) return

    const ok = await callDecisionModel(cfg, "ctx", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: "google/gemini-decision-2-20261215",
            answers: {
              ship_live: { type: "noul", noul: 0.98 },
              ship_git: { type: "noul", noul: 0.2 },
              monitor: { type: "noul", noul: 0.1 },
              archive: { type: "noul", noul: 0.01 }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    })
    expect(ok.resolvedModel).toBe("google/gemini-decision-2-20261215")
    expect(ok.scores.shipLive).toBe(0.98)

    await expect(
      callDecisionModel(cfg, "ctx", {
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 })
      })
    ).rejects.toThrow(/openrouter decisions HTTP 401: Invalid key/)
  })
})

describe("action resolution & deterministic safety guardrails", () => {
  it("shipLive wins over shipGit and suppresses archive", () => {
    const res = resolveActions({
      scores: { shipLive: 0.92, shipGit: 0.85, monitor: 0.1, archive: 0.9 },
      git: {
        ...EMPTY_GIT_CONTEXT,
        available: true,
        branch: "main",
        defaultBranch: "main",
        uncommittedFiles: 2,
        dirty: true,
        changes: 2
      },
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(res.ship).toEqual({ kind: "live" })
    expect(res.monitor).toBe(false)
    expect(res.archive).toBe(false)
  })

  it("shipGit requires actual git changes and ignores dirty work when score is low", () => {
    const noGit = resolveActions({
      scores: { shipLive: 0.1, shipGit: 0.95, monitor: 0.05, archive: 0.1 },
      git: EMPTY_GIT_CONTEXT,
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(noGit.ship).toBeNull()

    const dirtyFailing = resolveActions({
      scores: { shipLive: 0.05, shipGit: 0.2, monitor: 0.1, archive: 0.1 },
      git: {
        ...EMPTY_GIT_CONTEXT,
        available: true,
        branch: "fix/tests",
        defaultBranch: "main",
        uncommittedFiles: 3,
        dirty: true,
        changes: 3
      },
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(dirtyFailing.ship).toBeNull()

    const dirtyReady = resolveActions({
      scores: { shipLive: 0.15, shipGit: 0.82, monitor: 0.05, archive: 0.1 },
      git: {
        ...EMPTY_GIT_CONTEXT,
        available: true,
        branch: "fix/tests",
        defaultBranch: "main",
        uncommittedFiles: 1,
        aheadOfOriginDefault: 2,
        dirty: true,
        unpushed: true,
        changes: 3
      },
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(dirtyReady.ship).toEqual({ kind: "git", branch: "main", changes: 3 })
  })

  it("archive requires clean git, no running tasks, no pending PR checks, no monitor/ship", () => {
    const baseScores = { shipLive: 0.05, shipGit: 0.05, monitor: 0.05, archive: 0.94 }

    const clean = resolveActions({
      scores: baseScores,
      git: { ...EMPTY_GIT_CONTEXT, available: true, branch: "main", defaultBranch: "main" },
      pr: { ...EMPTY_PR_CONTEXT, available: true, number: 42, state: "merged", checksState: "passing" },
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(clean.archive).toBe(true)

    const dirtyBlocked = resolveActions({
      scores: baseScores,
      git: { ...EMPTY_GIT_CONTEXT, available: true, uncommittedFiles: 1, dirty: true, changes: 1 },
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(dirtyBlocked.archive).toBe(false)

    const runningChildBlocked = resolveActions({
      scores: baseScores,
      git: EMPTY_GIT_CONTEXT,
      pr: EMPTY_PR_CONTEXT,
      activity: { ...EMPTY_ACTIVITY_CONTEXT, activeDescendants: 1, runningDescendants: 1 }
    })
    expect(runningChildBlocked.archive).toBe(false)

    const pendingChecksBlocked = resolveActions({
      scores: baseScores,
      git: EMPTY_GIT_CONTEXT,
      pr: { ...EMPTY_PR_CONTEXT, available: true, number: 7, state: "open", checksState: "pending", pendingChecks: 2 },
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(pendingChecksBlocked.archive).toBe(false)

    const monitorBlocksArchive = resolveActions({
      scores: { shipLive: 0.05, shipGit: 0.05, monitor: 0.85, archive: 0.9 },
      git: EMPTY_GIT_CONTEXT,
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(monitorBlocksArchive.monitor).toBe(true)
    expect(monitorBlocksArchive.archive).toBe(false)
  })
})

describe("timeline extraction & full-context formatting", () => {
  it("extractTurnsFromTimelineRows flattens nested turns and summarizes work rows", () => {
    const turns = extractTurnsFromTimelineRows([
      {
        kind: "turn",
        children: [
          { kind: "conversation", role: "user", initiator: "user", text: "Fix the build and push" },
          {
            kind: "work",
            workKind: "file-change",
            status: "completed",
            change: { path: "src/app.ts", diffStats: { added: 5, removed: 2 } }
          },
          { kind: "work", workKind: "command", status: "completed", command: "npm test", exitCode: 0 },
          { kind: "conversation", role: "assistant", text: "Fixed and tests pass. Ready to push?" }
        ]
      }
    ])

    expect(turns).toHaveLength(2)
    expect(turns[0]?.role).toBe("user")
    expect(turns[1]?.role).toBe("assistant")
    expect(turns[1]?.tools).toEqual(["edit: src/app.ts (+5/-2)", "cmd: npm test (exit 0)"])
  })

  it("formatContextForDecision includes state, git, PR, and stays within maxChars budget", () => {
    const git = buildGitContext(
      {
        outcome: "available",
        workspace: {
          branch: { name: "feat/hybrid", defaultBranch: "main" },
          workingTree: { hasUncommittedChanges: true, fileCount: 2 },
          mergeBase: { hasCommittedUnmergedChanges: true, aheadCount: 1 }
        }
      },
      null
    )
    const text = formatContextForDecision(
      {
        title: "Hybrid quick actions",
        turns: [
          { role: "user", text: "x".repeat(5_000) },
          { role: "assistant", text: "All checks pass and ready to ship.", tools: ["cmd: npm test (exit 0)"] }
        ],
        git,
        pr: {
          available: true,
          number: 18,
          title: "Add hybrid decision model",
          state: "open",
          checksState: "pending",
          pendingChecks: 1,
          totalChecks: 3,
          passedChecks: 2,
          failedChecks: 0
        },
        activity: EMPTY_ACTIVITY_CONTEXT
      },
      6_000
    )

    expect(text.length).toBeLessThanOrEqual(6_200)
    expect(text).toMatch(/<git_status>/)
    expect(text).toMatch(/uncommitted_files: 2/)
    expect(text).toMatch(/pr: #18 \(open\)/)
    expect(text).toMatch(/All checks pass and ready to ship\./)
  })

  it("buildStateFingerprint changes when git or PR status changes even with identical reply", () => {
    const a = buildStateFingerprint({
      latestReply: "Done",
      git: EMPTY_GIT_CONTEXT,
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    const b = buildStateFingerprint({
      latestReply: "Done",
      git: { ...EMPTY_GIT_CONTEXT, available: true, uncommittedFiles: 1, dirty: true, changes: 1 },
      pr: EMPTY_PR_CONTEXT,
      activity: EMPTY_ACTIVITY_CONTEXT
    })
    expect(a).not.toBe(b)
  })
})
