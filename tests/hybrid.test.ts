import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_ACTIVITY_CONTEXT,
  EMPTY_GIT_CONTEXT,
  EMPTY_PR_CONTEXT,
  buildGitContext,
  buildStateFingerprint,
  extractTurnsFromTimelineRows,
  formatContextForDecision,
} from "../lib/context.ts";
import {
  buildDecisionRequest,
  callDecisionModel,
  parseDecisionScores,
  resolveActions,
  resolveDecisionConfig,
  resolveEndpoint,
} from "../lib/decisions.ts";

// ---------------------------------------------------------------------------
// Provider & config resolution

test("resolveDecisionConfig: off returns null even when env keys exist", () => {
  const cfg = resolveDecisionConfig(
    { provider: "off", model: "" },
    { GEMINI_API_KEY: "AIza-test", OPENROUTER_API_KEY: "sk-or-test", OPENAI_API_KEY: "sk-test" },
  );
  assert.equal(cfg, null);
});

test("resolveDecisionConfig: auto detects provider from explicit key prefix", () => {
  const or = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "sk-or-v1-abc" }, {});
  assert.equal(or?.provider, "openrouter");
  assert.equal(or?.model, "google/gemini-decision-2");
  assert.equal(or?.keySource, "setting");

  const gem = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "AIzaSyTest123" }, {});
  assert.equal(gem?.provider, "gemini");
  assert.equal(gem?.model, "gemini-decision-2");

  const oai = resolveDecisionConfig({ provider: "auto", model: "", apiKey: "sk-proj-123" }, {});
  assert.equal(oai?.provider, "openai");
  assert.equal(oai?.model, "gpt-6-luna");
});

test("resolveDecisionConfig: auto env priority prefers gemini -> openrouter -> openai", () => {
  const g = resolveDecisionConfig(
    { provider: "auto", model: "" },
    { GEMINI_API_KEY: "AIza1", OPENROUTER_API_KEY: "sk-or-1", OPENAI_API_KEY: "sk-1" },
  );
  assert.equal(g?.provider, "gemini");

  const o = resolveDecisionConfig(
    { provider: "auto", model: "" },
    { OPENROUTER_API_KEY: "sk-or-1", OPENAI_API_KEY: "sk-1" },
  );
  assert.equal(o?.provider, "openrouter");
  assert.equal(o?.model, "google/gemini-decision-2");

  const a = resolveDecisionConfig({ provider: "auto", model: "" }, { OPENAI_API_KEY: "sk-1" });
  assert.equal(a?.provider, "openai");
  assert.equal(a?.model, "gpt-6-luna");
});

test("resolveEndpoint handles base URLs with or without version suffixes", () => {
  assert.equal(resolveEndpoint("openrouter", "https://proxy.example.com"), "https://proxy.example.com/api/v1/decisions");
  assert.equal(resolveEndpoint("openrouter", "https://proxy.example.com/api/v1/"), "https://proxy.example.com/api/v1/decisions");
  assert.equal(resolveEndpoint("gemini", "https://custom.google.dev"), "https://custom.google.dev/v1beta/decisions");
  assert.equal(resolveEndpoint("openai", "https://oai.azure.com/openai/v1"), "https://oai.azure.com/openai/v1/decisions");
  assert.equal(resolveEndpoint("openai", "https://oai.azure.com/v1/decisions"), "https://oai.azure.com/v1/decisions");
});

// ---------------------------------------------------------------------------
// Wire format builders & parsers

test("buildDecisionRequest builds provider-specific wire schemas", () => {
  const ctx = "<conversation>\n[ASSISTANT]\nDone!\n</conversation>";

  const orReq = buildDecisionRequest(
    { provider: "openrouter", model: "google/gemini-decision-2", endpoint: "https://openrouter.ai/api/v1/decisions", apiKey: "k-or", keySource: "env" },
    ctx,
  );
  assert.equal(orReq.headers.Authorization, "Bearer k-or");
  assert.equal((orReq.body as { state: string }).state, ctx);
  assert.equal((orReq.body as { questions: Record<string, { type: string }> }).questions.ship_live.type, "noul");

  const gemReq = buildDecisionRequest(
    { provider: "gemini", model: "gemini-decision-2", endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions", apiKey: "k-gem", keySource: "env" },
    ctx,
  );
  assert.equal(gemReq.headers["x-goog-api-key"], "k-gem");
  assert.equal((gemReq.body as { input: string }).input, ctx);
  assert.equal((gemReq.body as { questions: Record<string, { type: string }> }).questions.monitor.type, "noul");

  const oaiReq = buildDecisionRequest(
    { provider: "openai", model: "gpt-6-luna", endpoint: "https://api.openai.com/v1/decisions", apiKey: "k-oai", keySource: "env" },
    ctx,
  );
  assert.equal(oaiReq.headers.Authorization, "Bearer k-oai");
  const oaiQuestions = (oaiReq.body as { questions: { type: string; name: string }[] }).questions;
  assert.equal(Array.isArray(oaiQuestions), true);
  assert.equal(oaiQuestions.find((q) => q.name === "archive")?.type, "predicate");
});

test("parseDecisionScores handles both map (Gemini/OpenRouter) and array (OpenAI) answers", () => {
  const fromMap = parseDecisionScores({
    answers: {
      ship_live: { type: "noul", noul: 0.91, confidence: 0.91 },
      ship_git: { type: "noul", noul: 0.12 },
      monitor: { type: "noul", noul: 0.04 },
      archive: { type: "noul", noul: 0.02 },
    },
  });
  assert.deepEqual(fromMap, { shipLive: 0.91, shipGit: 0.12, monitor: 0.04, archive: 0.02 });

  const fromArray = parseDecisionScores({
    answers: [
      { type: "predicate", name: "ship_live", probability: 0.05 },
      { type: "predicate", name: "ship_git", probability: 0.88 },
      { type: "predicate", name: "monitor", probability: 0.77 },
      { type: "predicate", name: "archive", probability: 0.01 },
    ],
  });
  assert.deepEqual(fromArray, { shipLive: 0.05, shipGit: 0.88, monitor: 0.77, archive: 0.01 });
});

test("callDecisionModel handles HTTP 200 and surfaces structured API errors", async () => {
  const cfg = resolveDecisionConfig({ provider: "openrouter", model: "google/gemini-decision-2", apiKey: "sk-or-test" })!;
  const ok = await callDecisionModel(cfg, "ctx", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          model: "google/gemini-decision-2-20261215",
          answers: {
            ship_live: { type: "noul", noul: 0.98 },
            ship_git: { type: "noul", noul: 0.2 },
            monitor: { type: "noul", noul: 0.1 },
            archive: { type: "noul", noul: 0.01 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  assert.equal(ok.resolvedModel, "google/gemini-decision-2-20261215");
  assert.equal(ok.scores.shipLive, 0.98);

  await assert.rejects(
    () =>
      callDecisionModel(cfg, "ctx", {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 }),
      }),
    /openrouter decisions HTTP 401: Invalid key/,
  );
});

// ---------------------------------------------------------------------------
// Action resolution & deterministic safety guardrails

test("resolveActions: shipLive wins over shipGit and suppresses archive", () => {
  const res = resolveActions({
    scores: { shipLive: 0.92, shipGit: 0.85, monitor: 0.1, archive: 0.9 },
    git: {
      ...EMPTY_GIT_CONTEXT,
      available: true,
      branch: "main",
      defaultBranch: "main",
      uncommittedFiles: 2,
      dirty: true,
      changes: 2,
    },
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.deepEqual(res.ship, { kind: "live" });
  assert.equal(res.monitor, false);
  assert.equal(res.archive, false);
});

test("resolveActions: shipGit requires actual git changes and ignores dirty work when score is low", () => {
  const noGit = resolveActions({
    scores: { shipLive: 0.1, shipGit: 0.95, monitor: 0.05, archive: 0.1 },
    git: EMPTY_GIT_CONTEXT,
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(noGit.ship, null);

  const dirtyFailing = resolveActions({
    scores: { shipLive: 0.05, shipGit: 0.2, monitor: 0.1, archive: 0.1 },
    git: {
      ...EMPTY_GIT_CONTEXT,
      available: true,
      branch: "fix/tests",
      defaultBranch: "main",
      uncommittedFiles: 3,
      dirty: true,
      changes: 3,
    },
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(dirtyFailing.ship, null);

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
      changes: 3,
    },
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.deepEqual(dirtyReady.ship, { kind: "git", branch: "main", changes: 3 });
});

test("resolveActions: archive requires clean git, no running tasks, no pending PR checks, no monitor/ship", () => {
  const baseScores = { shipLive: 0.05, shipGit: 0.05, monitor: 0.05, archive: 0.94 };

  const clean = resolveActions({
    scores: baseScores,
    git: { ...EMPTY_GIT_CONTEXT, available: true, branch: "main", defaultBranch: "main" },
    pr: { ...EMPTY_PR_CONTEXT, available: true, number: 42, state: "merged", checksState: "passing" },
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(clean.archive, true);

  const dirtyBlocked = resolveActions({
    scores: baseScores,
    git: { ...EMPTY_GIT_CONTEXT, available: true, uncommittedFiles: 1, dirty: true, changes: 1 },
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(dirtyBlocked.archive, false);

  const runningChildBlocked = resolveActions({
    scores: baseScores,
    git: EMPTY_GIT_CONTEXT,
    pr: EMPTY_PR_CONTEXT,
    activity: { ...EMPTY_ACTIVITY_CONTEXT, activeDescendants: 1, runningDescendants: 1 },
  });
  assert.equal(runningChildBlocked.archive, false);

  const pendingChecksBlocked = resolveActions({
    scores: baseScores,
    git: EMPTY_GIT_CONTEXT,
    pr: { ...EMPTY_PR_CONTEXT, available: true, number: 7, state: "open", checksState: "pending", pendingChecks: 2 },
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(pendingChecksBlocked.archive, false);

  const monitorBlocksArchive = resolveActions({
    scores: { shipLive: 0.05, shipGit: 0.05, monitor: 0.85, archive: 0.9 },
    git: EMPTY_GIT_CONTEXT,
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.equal(monitorBlocksArchive.monitor, true);
  assert.equal(monitorBlocksArchive.archive, false);
});

// ---------------------------------------------------------------------------
// Timeline extraction & full-context formatting

test("extractTurnsFromTimelineRows flattens nested turns and summarizes work rows", () => {
  const turns = extractTurnsFromTimelineRows([
    {
      kind: "turn",
      children: [
        { kind: "conversation", role: "user", initiator: "user", text: "Fix the build and push" },
        { kind: "work", workKind: "file-change", status: "completed", change: { path: "src/app.ts", diffStats: { added: 5, removed: 2 } } },
        { kind: "work", workKind: "command", status: "completed", command: "npm test", exitCode: 0 },
        { kind: "conversation", role: "assistant", text: "Fixed and tests pass. Ready to push?" },
      ],
    },
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.role, "user");
  assert.equal(turns[1]?.role, "assistant");
  assert.deepEqual(turns[1]?.tools, ["edit: src/app.ts (+5/-2)", "cmd: npm test (exit 0)"]);
});

test("formatContextForDecision includes state, git, PR, and stays within maxChars budget", () => {
  const git = buildGitContext(
    {
      outcome: "available",
      workspace: {
        branch: { name: "feat/hybrid", defaultBranch: "main" },
        workingTree: { hasUncommittedChanges: true, fileCount: 2 },
        mergeBase: { hasCommittedUnmergedChanges: true, aheadCount: 1 },
      },
    },
    null,
  );
  const text = formatContextForDecision(
    {
      title: "Hybrid quick actions",
      turns: [
        { role: "user", text: "x".repeat(5_000) },
        { role: "assistant", text: "All checks pass and ready to ship.", tools: ["cmd: npm test (exit 0)"] },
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
        failedChecks: 0,
      },
      activity: EMPTY_ACTIVITY_CONTEXT,
    },
    6_000,
  );

  assert.ok(text.length <= 6_200);
  assert.match(text, /<git_status>/);
  assert.match(text, /uncommitted_files: 2/);
  assert.match(text, /pr: #18 \(open\)/);
  assert.match(text, /All checks pass and ready to ship\./);
});

test("buildStateFingerprint changes when git or PR status changes even with identical reply", () => {
  const a = buildStateFingerprint({
    latestReply: "Done",
    git: EMPTY_GIT_CONTEXT,
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  const b = buildStateFingerprint({
    latestReply: "Done",
    git: { ...EMPTY_GIT_CONTEXT, available: true, uncommittedFiles: 1, dirty: true, changes: 1 },
    pr: EMPTY_PR_CONTEXT,
    activity: EMPTY_ACTIVITY_CONTEXT,
  });
  assert.notEqual(a, b);
});
