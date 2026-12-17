# Quick Actions

Get one-click replies and context-aware lifecycle and utility chips above the composer — **Fix CI / Fix**, **Ship / Merge PR**, **Verify**, **Implement**, **Monitor**, **Discard**, **Archive**, **Compact**, **Remember**, and **Log Task**. Click to act, hold ⌘ to edit message prompts first.

![Three suggested replies above the bb composer](screenshots/suggestions.png)

When the agent finishes a turn, Quick Actions runs a fast two-stage hybrid pipeline:

1. **Decision model (~150–400 ms)** reads full thread context (up to 20 recent turns with compact tool, command, and file-change summaries, verification/failure signals, git status, GitHub PR status, context-window usage, plan mode, and running tasks/subthreads) in one forward pass to pick **at most 1 primary lifecycle chip + 1 optional utility chip** — and skips the slower reply-suggestion model whenever the reply is already fully covered.
2. **Classic LLM (Claude)** predicts up to three short follow-up replies in the language and tone of your own messages whenever open questions, choices, or ambiguities remain.

Without a decision model API key, Quick Actions falls back seamlessly to the classic single-LLM Ship check plus deterministic `bb--git` status.

## What you get

### Core UX

- **One click sends:** a chip acts right away; whatever you are typing stays in the composer.
- **⌘-click edits first:** hold ⌘ (Ctrl on Linux and Windows) and prompt-sending chips switch to ↓; a click puts the text into the composer instead.
- **Keyboard:** on macOS, `⌃⇧0` runs the primary action chip and `⌃⇧1` … `⌃⇧4` send suggestion 1 … 4.
- **Full text on hover:** long suggestions expand, and wrap when they do not fit on one line.
- **Anti-clutter budget:** at most **1 primary lifecycle chip** and **1 secondary utility chip** appear beside the reply suggestions, and everything hides while the agent runs.
- **Smart LLM short-circuit:** when the decision model confirms the primary chip or open [Inline Decisions](https://github.com/erikmay/bb-plugin-inline-decisions) cards cover the reply, Quick Actions skips the slower Claude Haiku call entirely.

### Primary lifecycle chips (mutually exclusive)

- **Fix CI / Fix:** appears when GitHub PR checks are failing or tests/lint/build failed without a blocking user question. `Fix CI` inspects failing PR logs, fixes root cause, and pushes; `Fix` repairs local failures and re-verifies.
- **Ship / Merge PR:** appears when finished work is ready to go live (push, merge, deploy, release, publish …), an open PR is green and mergeable (**Merge PR**), or verified git changes are ready to push — never nagging during failing tests, pending CI, or unverified edits. Launches with a rainbow rocket animation.
- **Verify:** appears when code or config was edited without running tests, typecheck, lint, or build after the final edit — catching unverified changes before `Ship`.
- **Implement:** appears when the agent presented a concrete plan ready to build with no open questions or decision cards blocking execution.
- **Monitor:** appears when something external from the thread is still running (CI/GitHub Actions checks, PR merge queue, deploy/release rollout, build, or child threads/background jobs).
- **Discard:** appears when an experiment or spike was abandoned while uncommitted changes still dirty the git working tree.
- **Archive:** appears when the thread is completely finished, git is clean, no PR checks are pending/failing, no decision cards are open, and nothing is still running. One click archives the thread directly via the bb SDK.

### Secondary utility chips (at most one alongside the primary chip)

- **Compact:** one-click native `sdk.threads.compact` when context usage is heavy (≥ 60% or compaction offered) **and** the thread reached a clean milestone (not mid-debug).
- **Remember:** appears when the thread surfaced a durable user preference, agent correction, or non-obvious infra/repo gotcha not yet saved via `bb memory` or `AGENTS.md` (pairs cleanly next to `Archive`).
- **Log Task:** appears when the agent pointed out a concrete out-of-scope bug or deferred follow-up not yet tracked in `bb tasks`.

![Clicking Ship: the chip fills with a rainbow, the rocket lifts off and sparks fly](screenshots/ship.gif)

![Holding ⌘ switches the chips to edit-first and shows their shortcuts](screenshots/edit-first.png)

## Requirements

- bb ≥ 0.52.
- The Claude Code CLI (`claude`) on the bb server machine, with a Claude login: bb's Account Pooler when it is on (picked up automatically), or the machine's own.
- **Optional (recommended for all lifecycle & utility chips):** an API key for a decision model provider — **OpenRouter** (`google/gemini-decision-2`), **Google AI Studio** (`gemini-decision-2`, free tier available), or **OpenAI Decisions** (`gpt-6-luna`).

## Install

From the bb marketplace (bb-community):

    bb plugin install quick-actions

Or straight from GitHub:

    bb plugin install git:https://github.com/erikmay/bb-plugin-quick-actions.git

Suggestions work with zero setup while bb's Account Pooler is on (`account-pool.v1.route`). To enable the decision model, set `decisionApiKey` (or provide `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` on the bb server):

    bb plugin config quick-actions set decisionProvider openrouter
    bb plugin config quick-actions set decisionApiKey <your-key>

## Settings

| Setting                    | Default            | Meaning                                                                                                                                         |
| -------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                    | `claude-haiku-5-5` | Claude model that writes the follow-up suggestions                                                                                              |
| `count`                    | `3`                | Maximum number of suggestions (1–4)                                                                                                             |
| `claudePath`               | `claude`           | The Claude Code executable on the bb server                                                                                                     |
| `baseUrl`                  | empty              | Optional `ANTHROPIC_BASE_URL` override. Empty uses the Account Pooler when it is on, else the machine's login                                   |
| `authToken`                | –                  | Optional `ANTHROPIC_AUTH_TOKEN` for the `baseUrl` override (secret)                                                                             |
| `decisionProvider`         | `auto`             | Decision model provider: `auto`, `openrouter`, `gemini`, `openai`, or `off`                                                                     |
| `decisionModel`            | empty              | Optional decision model override. Empty uses `google/gemini-decision-2` (OpenRouter), `gemini-decision-2` (Gemini), or `gpt-6-luna` (OpenAI)    |
| `decisionApiKey`           | –                  | Optional API key for the decision provider (secret). Empty checks `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` in the server env |
| `decisionBaseUrl`          | empty              | Optional endpoint override (for proxies, Azure, or self-hosted decision servers)                                                                |
| `ship`                     | `true`             | Show the Ship / Merge PR chip when finished work can go live                                                                                    |
| `shipLivePrompt`           | empty              | Override prompt when the agent offered to go live or merge an open PR (`{prNumber}`, `{branch}`)                                                |
| `shipPrompt`               | empty              | Override prompt for unshipped git changes (`{branch}` = default branch)                                                                         |
| `fix`                      | `true`             | Show the Fix CI / Fix chip when PR checks or local build/tests fail without open blockers                                                       |
| `fixPrompt`                | empty              | Override prompt for Fix / Fix CI (`{prNumber}` when a PR is failing)                                                                            |
| `verify`                   | `true`             | Show the Verify chip when code was edited without running verification after the last edit                                                      |
| `verifyPrompt`             | empty              | Override prompt for Verify                                                                                                                      |
| `implement`                | `true`             | Show the Implement chip when a concrete plan is ready to build                                                                                  |
| `implementPrompt`          | empty              | Override prompt for Implement                                                                                                                   |
| `monitor`                  | `true`             | Show the Monitor chip when external CI, deploys, PR checks, or jobs are still running                                                           |
| `monitorPrompt`            | empty              | Override prompt for Monitor                                                                                                                     |
| `discard`                  | `true`             | Show the Discard chip when an abandoned experiment leaves uncommitted git changes                                                               |
| `discardPrompt`            | empty              | Override prompt for Discard                                                                                                                     |
| `archive`                  | `true`             | Show a one-click Archive chip when the thread is complete and safe to archive                                                                   |
| `compact`                  | `true`             | Show a one-click Compact chip when context usage is ≥ 60% (or compaction offered) at a clean breakpoint                                         |
| `remember`                 | `true`             | Show the Remember chip when a durable preference, correction, or gotcha should be saved to `bb memory` / `AGENTS.md`                            |
| `rememberPrompt`           | empty              | Override prompt for Remember                                                                                                                    |
| `logTask`                  | `true`             | Show the Log Task chip when an out-of-scope bug or follow-up should be captured in `bb tasks`                                                   |
| `logTaskPrompt`            | empty              | Override prompt for Log Task                                                                                                                    |
| `skipRedundantSuggestions` | `true`             | Skip the slower Claude suggestion call when the decision model confirms no custom reply is needed                                               |

Settings changes apply live via `settings.onChange` (reload if changing `claudePath` or UI config).

## How it works

When a thread's composer is on screen and the thread is idle:

1. **`actions_get` (decision model, ~150–400 ms):** collects up to 20 recent turns from `threads.timeline` (with compact tool, command, and file-change summaries, up to ~40k characters), deterministic workspace signals (`has_code_edits`, `verified_after_last_edit`, `recent_command_failure`, `already_saved_memory`, `already_logged_task`), context-window usage, git status (`bb--git`), GitHub PR status (`bb--github-pr-status`), Inline Decisions card detection, and active background tasks / child threads. A single forward pass scores all 12 predicates as calibrated probabilities, combined with deterministic safety guardrails. Action chips appear almost immediately.
2. **`suggestions_get` (classic LLM):** runs only when `skipSuggestions` is false (or in fallback mode), asking Claude (`claude --print`) to predict short follow-up replies in your own language and tone.

Both results are cached per thread (actions keyed by reply + workspace/git/PR/context/activity fingerprint; suggestions keyed by reply + prompt version). Threads you never open cost nothing.

## CLI

    bb quick-actions actions [thread-id] [--json]
    bb quick-actions suggest [thread-id] [--json]
    bb quick-actions eval <cases.json> [--mode all|decisions|suggestions] [--json]

- `actions` runs the full-context decision model for a thread and prints active chips plus all calibrated probability scores.
- `suggest` prints both action chips and suggested follow-up replies (skipping the LLM when `skipSuggestions` applies).
- `eval` runs sample cases (`evals/cases.json`) through the decision model and/or suggestion prompt without creating any threads.

## Notes

- On Linux and Windows, bb's own "jump to thread" commands use Ctrl+Shift+digit, so the keyboard shortcuts stay unbound there. Bind "Run primary quick action" and "Send quick action N" in Settings → Keyboard.
- The default git ship prompt pushes straight to the default branch; when an open PR is green and mergeable, Quick Actions automatically offers **Merge PR** instead. For custom PR workflows, set `shipPrompt` / `shipLivePrompt`.
- Built on bb's experimental composer APIs, which may change.

## Development

    pnpm install
    pnpm check
    pnpm build
    bb plugin install . --yes

Test changes without creating threads on your real bb:

- **Unit tests & checks:** `pnpm check` covers formatting, type-aware linting, TypeScript 7 typechecking, Vitest tests (provider adapters, wire schemas, workspace signal extraction, timeline formatting, server registration, and deterministic guardrails), and changeset checks.
- **Prompt & decision evals:** `bb quick-actions eval evals/cases.json --mode decisions` or `--mode all`.
- **UI changes:** `scripts/sandbox.sh start` runs an isolated test bb on `http://127.0.0.1:47786` (`~/.bb-sandbox`).

## License

MIT © Erik May
