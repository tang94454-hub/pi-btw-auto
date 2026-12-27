<div align="center">

# pi-btw-auto

**Side questions in [pi](https://pi.dev) that pick their own mode, so the cheap ones stay cheap.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English · [中文](README.zh-CN.md)

</div>

<!-- TODO: GIF of /btw answering beside a running task, then #N quoting it back -->

Mid-task you want to ask something without derailing the main conversation. `/btw <question>` answers it in a separate, isolated pi process and leaves your main session alone.

What sets it apart from other `/btw` extensions is the mode choice:

| Mode | What it does |
|---|---|
| `auto` (default) | Picks one of the two below from the question itself |
| `knowledge` | Answers with no tools at all: the cheapest path |
| `investigation` | A read-only investigation with tools, for questions about the repo, git status, files or logs |
| `continuous` | Pick a point in the conversation tree, then keep a teaching thread going about it, with citations to the evidence it used |

Force a mode with `/btw mode=knowledge …` (or `investigation`, `continuous`).

## Install

```bash
pi install git:github.com/zzhan111/pi-btw-auto
```

Then `/reload`.

## Commands

| Command | Action |
|---|---|
| `/btw <question>` | Ask a side question |
| `#` in the editor | Pick an earlier `/btw` answer and quote it as `#N`; it is injected into the main conversation as read-only context |
| `/btw-view` | Search past answers and open them in a full viewer (scroll, copy, fork) |
| `/btw-save` | Save the Q&A from the current forked session into the btw library and return to the parent session |
| `/btw-settings` | Models and thinking levels for each mode, tool-turn limit, context budget |

Questions and answers are kept per project in `.pi/btw/`. Uncertain answers are flagged.

## Development

```bash
npm test   # some tests start the real pi CLI from devDependencies, offline
```

## License

MIT
