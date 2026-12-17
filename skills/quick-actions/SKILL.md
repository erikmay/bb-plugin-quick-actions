---
name: quick-actions
description: Show or debug the Quick Actions plugin's decision-driven chips (Fix CI, Ship/Merge PR, Verify, Implement, Monitor, Discard, Archive, Compact, Remember, Log Task) and suggested follow-up messages for a thread (bb quick-actions).
---

# Quick Actions

The Quick Actions plugin combines two stages above a thread's composer:

1. **Fast decision model (`actions_get`, ~150–400 ms):** evaluates full thread
   context (up to ~20 recent turns with compact tool/command/edit summaries,
   deterministic verification/failure/memory/task signals, `bb--git` status,
   `bb--github-pr-status`, context-window usage, plan mode, Inline Decisions
   cards, and active background tasks / child threads) in a single pass to
   decide:
   - **Primary lifecycle chip (mutually exclusive):** `Fix CI` / `Fix`,
     `Ship` / `Merge PR`, `Verify`, `Implement`, `Monitor`, `Discard`, or
     `Archive`.
   - **Utility chip (at most one alongside primary):** `Compact` (instant SDK
     compaction when context ≥ 60% at a clean breakpoint), `Remember`
     (`bb memory` / `AGENTS.md`), or `Log Task` (`bb tasks`).
   - **Smart short-circuit (`skipSuggestions`):** skips the slower Claude
     suggestion call when the primary chip or open Inline Decisions cards cover
     the turn.
2. **Classic generative LLM (`suggestions_get`):** runs `claude --print` on the
   bb server to write up to four short follow-up replies in the user's own
   language and tone when open questions or choices remain.

## Commands

- `bb quick-actions actions [thread-id] [--json]` evaluates all lifecycle and
  utility chips with the decision model and prints active chips plus all 12
  calibrated probabilities.
- `bb quick-actions suggest [thread-id] [--json]` prints both the action chips
  and the suggested follow-up replies for a thread (defaults to the current
  thread; skips Claude when `skipSuggestions` is true).
- `bb quick-actions eval <cases.json> [--mode all|decisions|suggestions] [--json]`
  runs sample cases (see `evals/cases.json`) through the decision model and/or
  suggestion prompt without creating any threads. Do not create test threads on
  the user's bb for this.

## Configuration & Debugging

- Settings live in `bb plugin config quick-actions`.
- Decision provider (`decisionProvider`): `auto` (default), `openrouter`
  (default `google/gemini-decision-2`), `gemini` (`gemini-decision-2`),
  `openai` (`gpt-6-luna`), or `off`. Leave `decisionApiKey` empty to use
  `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` from the bb
  server environment; without any key the plugin falls back seamlessly to the
  classic single-LLM Ship + `bb--git` check.
- Suggestion generation routes through the Account Pooler
  (`account-pool.v1.route`) when `baseUrl` is empty and the pool is on, else
  uses the machine's own `claude` login.
- Action toggles & prompts: `ship`, `shipLivePrompt`, `shipPrompt`, `fix`,
  `fixPrompt`, `verify`, `verifyPrompt`, `implement`, `implementPrompt`,
  `monitor`, `monitorPrompt`, `discard`, `discardPrompt`, `archive`, `compact`,
  `remember`, `rememberPrompt`, `logTask`, `logTaskPrompt`, and
  `skipRedundantSuggestions`.
- Errors and per-turn decision scores are in `bb plugin logs quick-actions`.

Do not send a suggestion, compact, or archive a thread on the user's behalf;
the user chooses in the UI.
