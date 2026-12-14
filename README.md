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

The button works on the session you are looking at, and that session is by
definition open: its data (storage, cache rows, registry ids) deletes
immediately, while the history rewrite defers to the next harness start,
because the harness holds a session's list in memory while it lives and would
rewrite the removal. One restart after deleting, and the rows are gone for
good, even with continued use. Sessions that are not open anywhere are
rewritten immediately. Running subagents are never deleted (stop them first).
The parent session itself is never touched.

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
