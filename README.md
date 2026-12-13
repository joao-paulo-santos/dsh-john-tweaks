# dsh-john-tweaks

A [DeepSeek Harness](https://github.com/deepseek-harness/deepseek-harness) (DSH)
plugin: install it into a profile alongside your own plugins.

**Small tweaks to DSH, gathered in one place.** Every change here is too small
to deserve its own plugin but still worth having: one host half, one client
half, and each tweak behind its own switch so nothing fires unexpectedly.

## Tweaks

### Delete archived session

The three-dots menu of an **archived** session in the sidebar gains a Delete
entry (two-click confirm: the first press asks "Really delete?", the second
one deletes). Deleting removes exactly that session: its storage directory
under `~/.dsh/sessions/`, its projection cache rows, and its ids from the
workspace registry (session list, archive set, pin set). Unarchived sessions
never see the entry.

The running registry keeps its list in memory, so the row keeps its
archived look until the next page load, which picks up the cleaned state.

### Delete subagents

The Session panel gains an "Old subagents" section (right under the Subagents
list) whenever the viewed session has reachable subagent descendants that are
not running: children, grandchildren, and so on. Each row carries a two-click
Delete, and the section title carries a "Delete all" that takes them all at
once. Deleting removes the subagent conversation's storage directories,
projection cache rows and files, and registry ids, and drops its entry from
the parent's catalog row, so the panel drops the row on its next read.
Running subagents never see the entry (stop them first). The parent session
itself is never touched. A live parent's in-memory catalog outlives the file
edit, so the current session's own rows can linger until the next harness
start; a finished parent's rows drop on the next page load.

## Install

```
pnpm dsh plugin --profile web add /path/to/dsh-john-tweaks
```

The client half hot-reloads once installed.

## Dependencies

*(none — talks to the workspace registry and session store through their
plain service keys)*

## Plugins dependent on this

*(none yet)*
