# Quick Actions

Get one-click replies and a Ship button above the composer. Click to send, hold ⌘ to edit first.

![Three suggested replies above the bb composer](screenshots/suggestions.png)

When the agent finishes a turn, up to three short replies appear above the
composer: the messages you were most likely about to type next, such as "yes, add both
tests" or "add the zod validation first". They follow the language and tone of
your own messages. Whenever something can go live, a rainbow **Ship** chip
leads the row.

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
- **Ship:** appears when the agent says finished work only waits for your
  go-ahead (push, merge, deploy, release, publish …), or when the thread's git
  workspace has changes that are not on origin yet. One click sends it with a
  short launch animation; ⌘-click puts the prompt into the composer.

![Clicking Ship: the chip fills with a rainbow, the rocket lifts off and sparks fly](screenshots/ship.gif)

![Holding ⌘ switches the chips to edit-first and shows their shortcuts](screenshots/edit-first.png)

## Requirements

- bb ≥ 0.52.
- The Claude Code CLI (`claude`) on the bb server machine, with a Claude
  login: bb's Account Pooler when it is on (picked up automatically), or
  the machine's own. Each new agent reply you open uses one small request.
- Ship needs nothing extra: the "ready to go live" check is part of the
  same request, and git changes come from bb's built-in git plugin.

## Install

From the bb marketplace (bb-community):

    bb plugin install quick-actions

Or straight from GitHub:

    bb plugin install git:https://github.com/erikmay/bb-plugin-quick-actions.git

No setup needed: while bb's Account Pooler is on, the plugin asks it for a
route of its own (the `account-pool.v1.route` RPC) and its requests use the
pooled Claude accounts. Without the pool it uses the server's own `claude`
login. To send the requests somewhere else, set `baseUrl` (and `authToken`)
and reload the plugin.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `model` | `claude-haiku-5-5` | Claude model that writes the suggestions |
| `count` | `3` | Maximum number of suggestions (1–4) |
| `claudePath` | `claude` | The Claude Code executable on the bb server |
| `baseUrl` | empty | Optional `ANTHROPIC_BASE_URL` override. Empty uses the Account Pooler when it is on, else the machine's login |
| `authToken` | – | Optional `ANTHROPIC_AUTH_TOKEN` for the `baseUrl` override (secret) |
| `ship` | `true` | Show the Ship chip when something can go live |
| `shipLivePrompt` | empty | Message Ship sends when the agent offered to go live. Empty uses the built-in prompt |
| `shipPrompt` | empty | Message Ship sends for git changes; `{branch}` becomes the default branch. Empty uses the built-in prompt |

Settings are read when the plugin loads; reload it after a change.

## How it works

When a thread's composer is on screen and the thread is idle, the frontend asks
the plugin backend for suggestions. The backend reads the agent's latest reply
and your last three messages, and asks a Claude model through `claude --print`
to predict what you would type next, in your own language and tone. The
count is a limit: a reply that only reports finished work and leaves nothing
open gets no suggestions.

The prompt follows the approach of
[Qwen Code's follow-up suggestions](https://github.com/QwenLM/qwen-code),
itself modelled on Claude Code's prompt suggestions: read the end of the
reply, where options, next steps and questions sit, and predict the user's
words rather than what an assistant thinks they should do.

Results are cached per thread, keyed by the reply and the prompt version.
Threads you never open cost nothing.

### Ship

Ship appears in two cases, the first one winning:

1. **The agent offers to go live.** Along with the suggestions, the model
   decides whether the reply says finished work only waits for a go-ahead
   (it asks whether to push, merge, deploy, release, publish or tag). Ship
   then sends:

       Ship it: bring the work from this thread live now, the way you proposed
       (for example push, merge, release, publish or deploy). Run the checks
       that belong to it first and stop if one fails. Then tell me in one or
       two sentences what went live and where.

2. **Git changes.** The thread environment's git status (from bb's built-in
   git plugin, `bb--git`) shows uncommitted changes or commits that are not
   on `origin/<default branch>` yet. Ship then sends:

       Ship this thread's work to origin/{branch}:

       1. Commit any uncommitted changes with a clear message.
       2. Fetch origin and rebase onto the latest origin/{branch}. Resolve
          trivial conflicts yourself; if a conflict is substantive, stop and
          ask me first.
       3. Run the project's tests and checks. Push only when they pass, or
          when a failing check fails the same way on origin/{branch} without
          these changes.
       4. Push to origin/{branch}, then tell me in one or two sentences what
          shipped.

With "reduce motion" turned on, Ship sends without the animation.

## CLI

    bb quick-actions suggest [thread-id] [--json]
    bb quick-actions eval <cases.json> [--json]

`suggest` generates (or reads the cached) suggestions for a thread; inside a
thread the id defaults to the current one. `eval` runs the prompt on sample
replies and checks the result, without creating any threads. Failures are in
`bb plugin logs quick-actions`.

## Notes

- On Linux and Windows, bb's own "jump to thread" commands use
  Ctrl+Shift+digit, so the keyboard shortcuts stay unbound there. Bind
  "Send quick action N" in Settings → Keyboard.
- The default ship prompt pushes straight to the default branch. For a pull
  request workflow, set `shipPrompt` to your own prompt.
- Built on bb's experimental composer APIs, which may change.

## Development

    npm install
    npm run typecheck
    bb plugin build

Test changes without creating threads on your real bb:

- **Prompt changes:** install the plugin, then run
  `bb quick-actions eval evals/cases.json`. Each case is a sample agent reply
  with the expected result (`ship`, `min`/`max` number of suggestions). It
  prints PASS or FAIL per case.
- **UI changes:** `scripts/sandbox.sh start` runs a separate test bb on
  `http://127.0.0.1:47786` with its own data directory (`~/.bb-sandbox`) and
  installs this plugin into it. `scripts/sandbox.sh install` reinstalls after
  a change, `scripts/sandbox.sh bb <command>` runs bb commands against it, and
  `scripts/sandbox.sh stop` stops it. Started from inside a bb thread, the
  test bb uses your real bb's Account Pooler: its agents answer with your
  real accounts, and the script points the plugin's own `claude` call at the
  same pool.

Install into your real bb only for the release:

    bb plugin install . --yes

## License

MIT © Erik May
