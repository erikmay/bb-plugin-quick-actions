When the agent finishes a turn, three short replies appear above the composer:
the messages you were most likely about to type. They come from the end of the
agent's reply, where it offers options, proposes a next step or asks a
question, so they read like "yes, add both tests" or "add the zod validation
first". Whenever something can go live, a Ship chip leads the row.

## What you get

- Click a suggestion to send it right away. Whatever you are typing stays in
  the composer.
- Hold ⌘ (Ctrl on Linux and Windows) and click to put the text into the
  composer instead, so you can edit it first.
- On macOS, ⌃⇧1, ⌃⇧2 and ⌃⇧3 send a suggestion from the keyboard.
- Hover a suggestion to read all of it.
- Suggestions follow the language and tone of your own messages, and hide
  while the agent works and after you send something.
- Ship appears when the agent says finished work is ready to go live, or when
  the git workspace has unpushed changes. A click sends the go-ahead with a
  short rainbow launch animation; ⌘-click puts it into the composer.

## How it works

The plugin reads the agent's latest reply and your last three messages, and
asks a Claude model (Claude Haiku 5.5 by default) for the next messages
through the Claude Code CLI on your bb server. It only runs for threads you
open and remembers the answer for each reply, so reopening a thread costs
nothing. The same request decides whether the reply is ready to ship; git
changes come from bb's built-in git plugin. Both prompts are settings.

## Requirements

- The Claude Code CLI (`claude`) on the bb server machine.
- A Claude login for it: the machine's own login, or a route such as bb's
  Account Pooler, set in the plugin settings. Each new agent reply uses one
  small request from that account.
