---
name: quick-actions
description: Show or debug the Quick Actions plugin's suggested follow-up messages for a thread (bb quick-actions).
---

# Quick Actions

The Quick Actions plugin shows up to four suggested next messages above a
thread's composer, generated from the thread's latest agent reply.

- `bb quick-actions suggest [thread-id] [--json]` prints the suggestions for a
  thread (defaults to the current thread). It generates them when the cached
  ones belong to an older reply. `--json` prints `{ key, suggestions, ship }`;
  `key` is null when the thread has no agent reply.
- Generation runs `claude --print` on the bb server with the plugin's settings
  (`bb plugin config quick-actions`). With `baseUrl` empty it routes through
  the Account Pooler (`account-pool.v1.route`) when the pool is on, else the
  machine's own login. "Not logged in" means neither works, or a `baseUrl`
  override has a wrong `authToken`; reload the plugin after changing settings.
- Errors are in `bb plugin logs quick-actions`.
- To test a prompt change, run `bb quick-actions eval <cases.json> [--json]`
  (the repo has `evals/cases.json`). It runs the prompt on sample replies and
  checks `ship` and the number of suggestions. Do not create test threads on
  the user's bb for this.

- The Ship chip (first in the row) appears when the suggestion result has
  `ship: true` (the reply offers to push, deploy, release …; `--json` shows
  it), or when the thread environment's git status
  (`bb git status <environment-id> --merge-base-branch origin/<default>`)
  shows uncommitted or unpushed changes. Settings `ship`, `shipLivePrompt`,
  `shipPrompt` (`{branch}` = default branch; empty = built-in prompts).

Do not send a suggestion on the user's behalf; they choose in the UI.
