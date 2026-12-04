# Quick Actions

Get one-click replies to the agent's last message above the composer. Click to send, hold ⌘ to edit first.

![Three suggested replies above the bb composer](screenshots/suggestions.png)

When the agent finishes a turn, three short replies appear above the composer:
the messages you were most likely about to type next, such as "yes, add both
tests" or "add the zod validation first". They follow the language and tone of
your own messages.

## What you get

- **One click sends:** a suggestion goes out right away; whatever you are
  typing stays in the composer.
- **⌘-click edits first:** hold ⌘ (Ctrl on Linux and Windows) and the chips
  switch to ↓; a click puts the text into the composer instead.
- **Keyboard:** ⌃⇧1 … ⌃⇧4 send suggestion 1 … 4 on macOS.
- **Full text on hover:** long suggestions expand, and wrap when they do not
  fit on one line.
- **Out of the way:** suggestions hide while the agent works and after you
  send anything, and come back for the next reply.

![Holding ⌘ switches the chips to edit-first and shows their shortcuts](screenshots/edit-first.png)

## Requirements

- bb ≥ 0.51.
- The Claude Code CLI (`claude`) on the bb server machine, with a Claude
  login: the machine's own, or a route such as bb's Account Pooler (see
  Settings). Each new agent reply you open uses one small request.

## Install

From the bb marketplace (bb-community):

    bb plugin install quick-actions

Or straight from GitHub:

    bb plugin install git:https://github.com/erikmay/bb-plugin-quick-actions.git

Without further setup the plugin uses the server's own `claude` login. To go
through the Account Pooler instead, set `baseUrl` and `authToken`:

    bb plugin config quick-actions set baseUrl http://127.0.0.1:38886/api/v1/plugins/account-pool/http
    bb plugin config quick-actions set authToken <account-pooler-machine-token>
    bb plugin reload quick-actions

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `model` | `claude-haiku-5-5` | Claude model that writes the suggestions |
| `count` | `3` | Number of suggestions (1–4) |
| `claudePath` | `claude` | The Claude Code executable on the bb server |
| `baseUrl` | empty | Optional `ANTHROPIC_BASE_URL`, e.g. the Account Pooler route |
| `authToken` | – | Optional `ANTHROPIC_AUTH_TOKEN` for that base URL (secret) |

Settings are read when the plugin loads; reload it after a change.

## How it works

When a thread's composer is on screen and the thread is idle, the frontend asks
the plugin backend for suggestions. The backend reads the agent's latest reply
and your last three messages, and asks a Claude model through `claude --print`
to predict what you would type next, in your own language and tone.

The prompt follows the approach of
[Qwen Code's follow-up suggestions](https://github.com/QwenLM/qwen-code),
itself modelled on Claude Code's prompt suggestions: read the end of the
reply, where options, next steps and questions sit, and predict the user's
words rather than what an assistant thinks they should do.

Results are cached per thread, keyed by the reply and the prompt version.
Threads you never open cost nothing.

## CLI

    bb quick-actions suggest [thread-id] [--json]

Generates (or reads the cached) suggestions for a thread; inside a thread the
id defaults to the current one. Failures are in `bb plugin logs quick-actions`.

## Notes

- On Linux and Windows, bb's own "jump to thread" commands use
  Ctrl+Shift+digit, so the keyboard shortcuts stay unbound there. Bind
  "Send quick action N" in Settings → Keyboard.
- Built on bb's experimental composer APIs, which may change.

## Development

    npm install
    npm run typecheck
    bb plugin build
    bb plugin install . --yes

## License

MIT © Erik May
