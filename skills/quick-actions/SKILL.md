---
name: quick-actions
description: Show or debug the Quick Actions plugin's fixed action chips (Ship, Monitor, Archive) and suggested follow-up messages for a thread (bb quick-actions).
---

# Quick Actions

The Quick Actions plugin combines two layers above a thread's composer:

1. **Fast decision model (`actions_get`, ~150 ms):** evaluates full thread
   context (up to ~20 recent turns with compact tool/command summaries,
   `bb--git` status, `bb--github-pr-status`, and active background tasks /
   child threads) to decide fixed action chips: **Ship**, **Monitor**, and
   **Archive**.
2. **Classic generative LLM (`suggestions_get`):** runs `claude --print` on the
   bb server to write up to four short follow-up replies in the user's own
   language and tone.

## Commands

- `bb quick-actions actions [thread-id] [--json]` evaluates **Ship**,
  **Monitor**, and **Archive** with the decision model and prints the active
  chips and calibrated probabilities (`shipLive`, `shipGit`, `monitor`,
  `archive`).
- `bb quick-actions suggest [thread-id] [--json]` prints both the action chips
  and the suggested follow-up replies for a thread (defaults to the current
  thread). `--json` prints `{ key, suggestions, ship, actions }`.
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
- Action toggles & prompts: `ship`, `shipLivePrompt`, `shipPrompt`
  (`{branch}` = default branch), `monitor`, `monitorPrompt`, `archive`.
- Errors and per-turn decision scores are in `bb plugin logs quick-actions`.

Do not send a suggestion or archive a thread on the user's behalf; they choose
in the UI.
