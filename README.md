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

The sidebar row itself stays listed until the next harness start, because the
workspace registry keeps its in-memory list; after a restart the session is
gone everywhere.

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
