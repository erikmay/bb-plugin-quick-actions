After each agent turn, Quick Actions runs a fast two-stage hybrid above the
composer: a decision model (~150–400 ms) evaluates full thread context in one
pass to surface the right lifecycle chip (**Fix CI / Fix**, **Ship / Merge PR**,
**Verify**, **Implement**, **Monitor**, **Discard**, or **Archive**) plus at
most one optional utility chip (**Compact**, **Remember**, or **Log Task**),
while Claude writes short follow-up replies in your own language and tone
whenever open questions or choices remain.

## What you get

- Click any chip to act right away. Whatever you are typing stays in the
  composer.
- Hold ⌘ (Ctrl on Linux and Windows) and click any prompt chip to put its text
  into the composer first so you can edit it.
- On macOS, ⌃⇧0 runs the primary action chip and ⌃⇧1 … ⌃⇧4 send reply
  suggestions from the keyboard.
- **Fix CI / Fix** repairs failing PR checks or local test/build errors when no
  user decision blocks the fix.
- **Ship / Merge PR** brings finished, verified work live (or merges a green,
  mergeable PR) with a rainbow launch animation.
- **Verify** catches edited code that hasn't been tested or built since the
  final edit — before Ship.
- **Implement** kicks off a concrete plan once no open questions remain.
- **Monitor** watches pending CI, PR checks, deploys, or background work.
- **Discard** cleans up dirty changes left by an abandoned experiment.
- **Archive** and **Compact** execute immediately via the bb SDK (no extra agent
  turn) when the thread is finished or hits a clean breakpoint at high context
  usage.
- **Remember** and **Log Task** capture durable preferences/gotchas in
  `bb memory` / `AGENTS.md` and deferred bugs in `bb tasks`.
- **Smart short-circuit:** skips the slower Claude reply call when the primary
  chip or open Inline Decisions cards already cover the turn.

## Requirements

- The Claude Code CLI (`claude`) on the bb server machine with bb's Account
  Pooler or the machine's own Claude login.
- Optional (recommended for all decision chips): an API key for OpenRouter
  (`google/gemini-decision-2`), Google AI Studio (`gemini-decision-2`), or
  OpenAI Decisions (`gpt-6-luna`).
