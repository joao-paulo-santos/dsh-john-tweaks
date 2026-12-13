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

The three-dots menu of a session **with subagent conversations** gains a
"Delete N subagents" entry (two-click confirm, same as above). It walks the
session's subagent catalog (children, grandchildren, and so on) and deletes
every descendant: storage directories, projection cache rows and files, and
registry ids. Children that are live right now are skipped and stay; a live
parent's own panel list clears on the next harness start (its in-memory
catalog outlives the file edit), a finished parent's clears on the next page
load. The parent session itself is never touched.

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
