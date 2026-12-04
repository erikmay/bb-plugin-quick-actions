---
name: quick-actions
description: Show or debug the Quick Actions plugin's suggested follow-up messages for a thread (bb quick-actions).
---

# Quick Actions

The Quick Actions plugin shows up to four suggested next messages above a
thread's composer, generated from the thread's latest agent reply.

- `bb quick-actions suggest [thread-id] [--json]` prints the suggestions for a
  thread (defaults to the current thread). It generates them when the cached
  ones belong to an older reply. `--json` prints `{ key, suggestions }`;
  `key` is null when the thread has no agent reply.
- Generation runs `claude --print` on the bb server with the plugin's settings
  (`bb plugin config quick-actions`). "Not logged in" means `baseUrl`/`authToken`
  are missing or wrong; reload the plugin after changing settings.
- Errors are in `bb plugin logs quick-actions`.

Do not send a suggestion on the user's behalf; they choose in the UI.
