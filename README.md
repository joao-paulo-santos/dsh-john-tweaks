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
not running. Its body is one two-click "Delete all N subagents" button.

Deleting removes every listed subagent conversation (storage directories,
projection cache rows and files, registry ids) **and rewrites the viewed
session's stored history without its subagent/catalog events**, which is the
source the Subagents list folds from, so the rows are gone permanently, even
if the session keeps being used. The original history file is kept next to the
rewrite as .bak.

The button deletes the subagent conversations' data (storage directories,
cache rows, registry ids) immediately. The Subagents rows themselves are
folded from the session's own event history and held in memory while the
session is open, so for the session you are looking at the rows can only be
removed by the sweep script while the harness is stopped; sessions that are
not open anywhere are rewritten on the spot and the rows drop on reload.
Running subagents are never deleted (stop them first). The parent session
itself is never touched.

## Install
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
