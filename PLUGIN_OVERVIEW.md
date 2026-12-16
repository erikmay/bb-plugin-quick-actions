After each agent turn, Quick Actions runs a hybrid of two models above the
composer: a fast decision model (~150 ms) evaluates full thread context to
offer **Ship**, **Monitor**, and **Archive** chips, while a Claude model writes
up to three short follow-up replies in the language and tone of your own
messages.

## What you get

- Click a suggestion to send it right away. Whatever you are typing stays in
  the composer.
- Hold ⌘ (Ctrl on Linux and Windows) and click any message chip (including Ship
  and Monitor) to put the text into the composer instead, so you can edit it
  first.
- On macOS, ⌃⇧1, ⌃⇧2 and ⌃⇧3 send a suggestion from the keyboard.
- Hover a suggestion to read all of it.
- **Ship** appears when finished work is ready to go live or has completed
  unshipped git changes, without nagging during failing tests or work in
  progress. A click sends the go-ahead with a rainbow launch animation.
- **Monitor** appears when external CI, PR checks, a deployment, release, build
  or background job from the thread is still running. A click sends a
  configurable monitor prompt.
- **Archive** appears when the thread is finished, git is clean, no PR checks
  are pending or failing, and nothing is still running. One click archives the
  thread immediately.

## How it works

The fast decision layer (`openrouter`, `gemini`, or `openai`) inspects up to 20
recent turns with compact tool summaries, git status (`bb--git`), GitHub PR
status (`bb--github-pr-status`), and active background tasks or child threads
to score Ship, Monitor, and Archive with deterministic safety guardrails. In
parallel, Claude (Haiku 5.5 by default, via `claude --print` and bb's Account
Pooler) predicts short follow-up replies. Without a decision API key, the
plugin falls back seamlessly to the classic single-LLM Ship + git check.

## Requirements

- The Claude Code CLI (`claude`) on the bb server machine with bb's Account
  Pooler or the machine's own Claude login.
- Optional (for Monitor, Archive, and full-context Ship): an API key for
  OpenRouter (`google/gemini-decision-2`), Google AI Studio
  (`gemini-decision-2`), or OpenAI Decisions (`gpt-6-luna`).
