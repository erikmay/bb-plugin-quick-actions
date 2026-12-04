# bb-plugin-quick-actions

Quick Actions puts three suggested replies above the bb composer once the agent
finishes a turn: the messages you were most likely about to type next, such as
"yes, add both tests" or "add the zod validation first".

- **Click** a suggestion to send it right away.
- **Hold ⌘** (Ctrl on Linux and Windows) and click to put the text into the
  composer instead, so you can edit it first. The chips switch from ↑ to ↓
  while the key is held.
- **⌃⇧1 … ⌃⇧4** on macOS send suggestion 1 … 4. On Linux and Windows bb's own
  "jump to thread" commands use Ctrl+Shift+digit, so these stay unbound there;
  bind them in Settings → Keyboard ("Send quick action N").
- Hover a chip to read the full text.

Suggestions disappear while the agent works and after you send anything, and
come back for the next reply.

## How it works

When a thread's composer is on screen and the thread is idle, the frontend asks
the plugin backend for suggestions. The backend reads the thread's latest agent
reply and the user's last three messages, and asks a Claude model through the
`claude` CLI to predict what the user would type next, in their own language
and tone. The prompt follows the approach of
[Qwen Code's follow-up suggestions](https://github.com/QwenLM/qwen-code)
(itself modelled on Claude Code's prompt suggestions). Results are cached per
thread, keyed by the reply and the prompt version. Threads you never open cost
nothing.

![Suggestions above the composer](screenshots/suggestions.png)

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `model` | `claude-haiku-5-5` | Claude model that writes the suggestions |
| `count` | `3` | Number of suggestions (1–4) |
| `claudePath` | `claude` | The Claude Code executable on the bb server |
| `baseUrl` | empty | Optional `ANTHROPIC_BASE_URL`, e.g. the Account Pooler route |
| `authToken` | – | Optional `ANTHROPIC_AUTH_TOKEN` for that base URL (secret) |

```sh
bb plugin config quick-actions set baseUrl http://127.0.0.1:38886/api/v1/plugins/account-pool/http
bb plugin config quick-actions set authToken <account-pooler-machine-token>
bb plugin reload quick-actions
```

Empty `baseUrl` uses the bb server machine's own Claude Code login.

## CLI

```sh
bb quick-actions suggest [thread-id] [--json]
```

Generates (or reads the cached) suggestions for a thread; inside a thread the id
defaults to the current one. Failures are in `bb plugin logs quick-actions`.

## Development

```sh
npm install
npm run typecheck
bb plugin build
bb plugin install . --yes
```
