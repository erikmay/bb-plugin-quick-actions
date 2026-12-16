# Quick Actions

Get one-click replies and context-aware **Ship**, **Monitor**, and **Archive** chips above the composer. Click to act, hold ⌘ to edit message prompts first.

![Three suggested replies above the bb composer](screenshots/suggestions.png)

When the agent finishes a turn, Quick Actions runs a hybrid of two models:

1. **Decision model (~150 ms)** reads the full thread context (up to 20 recent turns with compact tool/command summaries, git status, GitHub PR status, and running tasks/subthreads) and decides which fixed action chips apply: **Ship**, **Monitor**, or **Archive**.
2. **Classic LLM (Claude)** predicts up to three short follow-up replies in the language and tone of your own messages, such as "yes, add both tests" or "add the zod validation first".

Without a decision model API key, Quick Actions falls back seamlessly to the classic single-LLM Ship check plus deterministic `bb--git` status.

## What you get

- **One click sends:** a suggestion goes out right away; whatever you are typing stays in the composer.
- **⌘-click edits first:** hold ⌘ (Ctrl on Linux and Windows) and message chips (including Ship and Monitor) switch to ↓; a click puts the text into the composer instead.
- **Keyboard:** ⌃⇧1 … ⌃⇧4 send suggestion 1 … 4 on macOS.
- **Full text on hover:** long suggestions expand, and wrap when they do not fit on one line.
- **Out of the way:** chips hide while the agent works and after you send anything, and come back for the next reply.
- **Ship:** appears when finished work is ready to go live (push, merge, deploy, release, publish …) or when the git workspace has completed unshipped changes — without nagging during failing tests or unfinished work when a decision model is active. One click sends it with a launch animation; ⌘-click puts the prompt into the composer.
- **Monitor:** appears when something external from the thread is still running or awaiting an outcome (CI/GitHub Actions checks, PR checks/merge queue, deployment/release rollout, build, or background job). Click sends a configurable monitor prompt; ⌘-click edits first.
- **Archive:** appears when the thread is completely finished, git is clean, no PR checks are pending/failing, and no background tasks or child threads are running. One click archives the thread directly via the bb SDK.
- **Works with [Inline Decisions](https://github.com/erikmay/bb-plugin-inline-decisions):** when the agent asks its questions as inline decision cards, no chip repeats a card's choices, and Archive stays hidden until you answer. With Inline Decisions off, nothing changes.

![Clicking Ship: the chip fills with a rainbow, the rocket lifts off and sparks fly](screenshots/ship.gif)

![Holding ⌘ switches the chips to edit-first and shows their shortcuts](screenshots/edit-first.png)

## Requirements

- bb ≥ 0.52.
- The Claude Code CLI (`claude`) on the bb server machine, with a Claude login: bb's Account Pooler when it is on (picked up automatically), or the machine's own.
- **Optional (recommended for Monitor, Archive & full-context Ship):** an API key for a decision model provider — **OpenRouter** (`google/gemini-decision-2`), **Google AI Studio** (`gemini-decision-2`, free tier available), or **OpenAI Decisions** (`gpt-6-luna`).

## Install

From the bb marketplace (bb-community):

    bb plugin install quick-actions

Or straight from GitHub:

    bb plugin install git:https://github.com/erikmay/bb-plugin-quick-actions.git

Suggestions work with zero setup while bb's Account Pooler is on (`account-pool.v1.route`). To enable the decision model for full-context **Ship**, **Monitor**, and **Archive**, set `decisionApiKey` (or provide `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` on the bb server):

    bb plugin config quick-actions set decisionProvider openrouter
    bb plugin config quick-actions set decisionApiKey <your-key>

## Settings

| Setting            | Default            | Meaning                                                                                                                                         |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`            | `claude-haiku-5-5` | Claude model that writes the follow-up suggestions                                                                                              |
| `count`            | `3`                | Maximum number of suggestions (1–4)                                                                                                             |
| `claudePath`       | `claude`           | The Claude Code executable on the bb server                                                                                                     |
| `baseUrl`          | empty              | Optional `ANTHROPIC_BASE_URL` override. Empty uses the Account Pooler when it is on, else the machine's login                                   |
| `authToken`        | –                  | Optional `ANTHROPIC_AUTH_TOKEN` for the `baseUrl` override (secret)                                                                             |
| `decisionProvider` | `auto`             | Decision model provider: `auto`, `openrouter`, `gemini`, `openai`, or `off`                                                                     |
| `decisionModel`    | empty              | Optional decision model override. Empty uses `google/gemini-decision-2` (OpenRouter), `gemini-decision-2` (Gemini), or `gpt-6-luna` (OpenAI)    |
| `decisionApiKey`   | –                  | Optional API key for the decision provider (secret). Empty checks `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` in the server env |
| `decisionBaseUrl`  | empty              | Optional endpoint override (for proxies, Azure, or self-hosted decision servers)                                                                |
| `ship`             | `true`             | Show the Ship chip when finished work can go live                                                                                               |
| `shipLivePrompt`   | empty              | Message Ship sends when the agent offered to go live. Empty uses the built-in prompt                                                            |
| `shipPrompt`       | empty              | Message Ship sends for git changes; `{branch}` becomes the default branch. Empty uses the built-in prompt                                       |
| `monitor`          | `true`             | Show the Monitor chip when external CI, deploys, PR checks, or jobs are still running                                                           |
| `monitorPrompt`    | empty              | Message Monitor sends. Empty uses the built-in prompt                                                                                           |
| `archive`          | `true`             | Show a one-click Archive chip when the thread is complete and safe to archive                                                                   |

Settings changes apply live via `settings.onChange` (reload if changing `claudePath` or UI config).

## How it works

When a thread's composer is on screen and the thread is idle, the frontend fires two RPCs in parallel:

1. **`actions_get` (decision model, ~150 ms):** collects up to 20 recent turns from `threads.timeline` (with compact tool, command, and file-change summaries, up to ~40k characters), git status from `bb--git`, pull request status from `bb--github-pr-status`, and active background tasks / child threads. A single decision-model pass scores `ship_live`, `ship_git`, `monitor`, and `archive` as calibrated probabilities, combined with deterministic safety guardrails (for example, Archive never appears if git is dirty/unpushed, PR checks are pending/failing, or child threads/background commands are still running). Action chips appear almost immediately.
2. **`suggestions_get` (classic LLM):** reads the agent's latest reply and your last three messages, and asks a Claude model through `claude --print` to predict what you would type next, in your own language and tone.

Both results are cached per thread (actions keyed by reply + git/PR/activity fingerprint; suggestions keyed by reply + prompt version). Threads you never open cost nothing.

## CLI

    bb quick-actions actions [thread-id] [--json]
    bb quick-actions suggest [thread-id] [--json]
    bb quick-actions eval <cases.json> [--mode all|decisions|suggestions] [--json]

- `actions` runs the full-context decision model for a thread and prints active chips plus raw probability scores.
- `suggest` prints both action chips and suggested follow-up replies.
- `eval` runs sample cases (`evals/cases.json`) through the decision model and/or suggestion prompt without creating any threads.

## Notes

- On Linux and Windows, bb's own "jump to thread" commands use Ctrl+Shift+digit, so the keyboard shortcuts stay unbound there. Bind "Send quick action N" in Settings → Keyboard.
- The default ship prompt pushes straight to the default branch. For a pull request workflow, set `shipPrompt` to your own prompt.
- Built on bb's experimental composer APIs, which may change.

## Development

    pnpm install
    pnpm check
    pnpm build
    bb plugin install . --yes

Test changes without creating threads on your real bb:

- **Unit tests & checks:** `pnpm check` covers formatting, type-aware linting, TypeScript 7 typechecking, provider adapters, request/response parsing, timeline context formatting, server registration, and deterministic Archive/Ship/Monitor guardrails.
- **Prompt & decision evals:** `bb quick-actions eval evals/cases.json --mode decisions` or `--mode all`.
- **UI changes:** `scripts/sandbox.sh start` runs an isolated test bb on `http://127.0.0.1:47786` (`~/.bb-sandbox`).

## License

MIT © Erik May
