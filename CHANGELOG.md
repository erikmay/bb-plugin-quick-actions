# Changelog

## 0.6.1 - 2026-12-17

### Patch Changes

- Keep the Ship rocket icon and other action chip icons steady on hover (keeping the Ship launch animation on click).

## 0.6.0 - 2026-12-17

### Minor Changes

- Expand the single-pass decision model to cover the full thread lifecycle and high-signal utility actions: add **Fix CI / Fix**, PR-aware **Merge PR**, **Verify** (untested code edits), **Implement** (ready plans), **Discard** (abandoned dirty spikes), one-click **Compact** (high context at a clean breakpoint), **Remember** (`bb memory` / `AGENTS.md`), and **Log Task** (`bb tasks`), enforce an anti-clutter budget (at most 1 primary + 1 utility chip), add `⌃⇧0` primary-action shortcut on macOS, and skip redundant Claude suggestion calls when the decision model confirms no custom reply is needed.

## 0.5.0 - 2026-12-16

### Minor Changes

- Work with Inline Decisions: when the agent asks its questions as inline decision cards, suggestion chips no longer repeat a card's choices, and Archive stays hidden until the cards are answered. With Inline Decisions off, nothing changes.

## 0.4.0 - 2026-12-16

- Hybrid decision-model layer (`actions_get`): evaluates **Ship**, **Monitor**,
  and **Archive** in ~150 ms using full thread context (up to 20 recent turns
  with compact tool/command/file-change summaries, `bb--git` status,
  `bb--github-pr-status`, running background tasks, and child threads).
- Native zero-dependency adapters for OpenRouter (`google/gemini-decision-2`),
  Google AI Studio (`gemini-decision-2`), and OpenAI Decisions (`gpt-6-luna`),
  selectable via `decisionProvider` (`auto` / `openrouter` / `gemini` /
  `openai` / `off`). Without a decision API key, the plugin falls back
  seamlessly to the classic single-LLM Ship + `bb--git` check.
- **Monitor chip:** appears when external CI, PR checks, deployments, releases,
  builds, or background jobs from the thread are still running; click sends a
  configurable `monitorPrompt` (⌘-click edits first).
- **Archive chip:** appears when the thread is complete and deterministic
  guardrails confirm git is clean, no PR checks are pending/failing, and no
  background tasks or subthreads are running; one click archives immediately
  via `sdk.threads.archive`.
- Smoothed full-context **Ship** evaluation suppresses premature Ship chips
  when tests are failing or work is still in progress.
- Added `bb quick-actions actions`, `--mode all|decisions|suggestions` for
  `bb quick-actions eval`, and unit tests (`npm test`).

## 0.3.1 - 2026-12-15

- A failing `claude` call now reports the real reason, such as an
  exhausted Account Pooler (429), instead of the CLI's claude.ai connectors
  notice that hid it.

## 0.3.0 - 2026-12-14

- Account Pooler without setup: with `baseUrl` empty the plugin asks the
  pool for a route of its own (`account-pool.v1.route`, bb ≥ 0.52) instead
  of a hand-copied machine token, which broke when the token was rotated.
  `baseUrl`/`authToken` remain as an override.
- A failing login now errors within seconds (`CLAUDE_CODE_MAX_RETRIES=2`)
  instead of running into the 45 s timeout, and a timeout keeps the CLI's
  last error message.
- Requires bb ≥ 0.52; built against plugin SDK 0.6.321.

## 0.2.1 - 2026-12-04

- Fewer, stronger suggestions: the count is a maximum, and a reply that only
  reports finished work gets none instead of invented chores.
- `bb quick-actions eval <cases.json>` tests the prompt on sample replies
  without creating threads; `evals/cases.json` holds the cases.
- `scripts/sandbox.sh` runs a separate test bb for UI changes.

## 0.2.0 - 2026-12-04

- Ship chip: whenever something can go live, a rainbow Ship chip leads the
  quick actions. It appears when the agent says finished work only waits for
  a go-ahead (push, merge, deploy, release, publish), decided in the same
  request as the suggestions, or when the thread's git workspace has changes
  that are not on origin yet. A click sends the go-ahead with a launch
  animation; ⌘-click puts the prompt into the composer. New settings `ship`,
  `shipLivePrompt` and `shipPrompt`.

## 0.1.1 - 2026-12-04

- README in the shared plugin schema; edit-first screenshot in light mode.

## 0.1.0 - 2026-12-04

- First version: three suggested replies above the thread composer, predicted
  from the agent's latest reply and the user's recent messages with a Claude
  model through the Claude Code CLI.
- Click sends; ⌘/Ctrl-click puts the text into the composer; ⌃⇧1–4 send from
  the keyboard on macOS. Hover shows the full text, wrapping when needed.
- `bb quick-actions suggest` CLI command.
