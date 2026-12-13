/**
 * dsh-john-tweaks — browser half.
 *
 * Tweak: delete archived session. Contributes one entry to the sidebar
 * session row menu (the same slot the docs name for external entries). The
 * entry renders only for sessions in the registry's live archived set —
 * unarchived rows never see it — and confirms with a second click before it
 * calls the host route.
 *
 * Tweak: delete subagents. A second menu entry, rendered when the session has
 * reachable subagent descendants. It labels the count, confirms with a second
 * click, and asks the host route to delete every descendant's storage and
 * cache plus the parent's catalog row, so the Session panel's Subagents
 * section lists nothing on its next read.
 */
window.__ModuleLoader__.load({ id: 'dsh-john-tweaks', factory: (require) => {
  var module = { exports: {} }; var exports = module.exports;
  const React = require('react')

  // Archive set cache: one fetch per open, at most every 30s. The set is
  // small and changes rarely; correctness matters more than freshness.
  let cache = { ids: null, at: 0 }
  const ARCHIVED_TTL = 30000
  const fetchArchived = () => fetch('/john-tweaks/archived', { method: 'GET' })
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => {
      if (body !== null && Array.isArray(body.archivedSessionIds)) {
        cache = { ids: new Set(body.archivedSessionIds), at: Date.now() }
      }
      return cache.ids
    })
    .catch(() => cache.ids)

  // Subagent entries cache for the panel section: same discipline as the
  // archive set. The list only needs to be roughly current.
  let subagentCache = { entries: new Map(), at: 0 }
  const SUBAGENT_TTL = 30000
  const fetchSubagents = (sessionId) => fetch('/john-tweaks/subagents?sessionId=' + encodeURIComponent(sessionId), { method: 'GET' })
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => {
      if (body !== null && Array.isArray(body.entries)) {
        subagentCache.entries.set(sessionId, body.entries)
        subagentCache.at = Date.now()
      }
      return subagentCache.entries.get(sessionId)
    })
    .catch(() => subagentCache.entries.get(sessionId))

  const DeleteArchivedSessionItem = ({ sessionId, useMenuOpenState }) => {
    const [open, setOpen] = useMenuOpenState()
    const [known, setKnown] = React.useState(cache.ids instanceof Set && cache.ids.has(sessionId))
    const [armed, setArmed] = React.useState(false)
    const [done, setDone] = React.useState(false)
    const [error, setError] = React.useState(null)

    React.useEffect(() => {
      if (open !== true) return
      setArmed(false)
      setDone(false)
      setError(null)
      if (cache.ids instanceof Set && Date.now() - cache.at < ARCHIVED_TTL) {
        setKnown(cache.ids.has(sessionId))
        return
      }
      let live = true
      fetchArchived().then((ids) => {
        if (live) setKnown(ids !== null && ids.has(sessionId))
      })
      return () => { live = false }
    }, [open, sessionId])

    if (open !== true || known !== true) return null
    if (done === true) {
      return React.createElement('button', { type: 'button', role: 'menuitem', disabled: true },
        'Deleted \u2014 reload to refresh')
    }

    const remove = () => {
      fetch('/john-tweaks/delete-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        cache = { ids: null, at: 0 }   // next open refetches without the deleted id
        setArmed(false)
        setDone(true)   // keep the menu open: the row only clears on the next page load
      }).catch((e) => {
        setError(e instanceof Error ? e.message : String(e))
      })
    }

    return React.createElement('button', {
      type: 'button',
      role: 'menuitem',
      title: error !== null ? error : 'Delete this archived session and its storage',
      style: { color: armed === true ? '#f85149' : undefined },
      onClick: () => {
        if (done === true || armed !== true) { setArmed(true); return }
        remove()
      },
    }, armed === true ? 'Really delete?' : 'Delete session')
  }

  // The panel section: every non-running subagent descendant of the viewed
  // session, one two-click delete per row. Renders nothing when the session
  // has none, which hides the section title with it. A live parent's in-
  // memory catalog survives the file edit until the next harness start, so
  // the current session's rows may linger until then.
  const SubagentCleanupSection = ({ sessionId }) => {
    const [entries, setEntries] = React.useState(() => {
      const cached = subagentCache.entries.get(sessionId)
      return Date.now() - subagentCache.at < SUBAGENT_TTL && Array.isArray(cached) ? cached : null
    })
    const [armedId, setArmedId] = React.useState(null)
    const [gone, setGone] = React.useState(() => new Set())
    const [error, setError] = React.useState(null)

    React.useEffect(() => {
      if (typeof sessionId !== 'string') return
      let live = true
      fetchSubagents(sessionId).then((list) => {
        if (live && Array.isArray(list)) setEntries(list)
      })
      return () => { live = false }
    }, [sessionId])

    if (typeof sessionId !== 'string') return null
    const visible = (Array.isArray(entries) ? entries : []).filter((entry) => !gone.has(entry.sessionId))
    if (visible.length === 0) return null

    const errorLine = error !== null
      ? React.createElement('div', { style: { color: '#f85149', fontSize: '12px' } }, error)
      : null

    const remove = (entry) => {
      fetch('/john-tweaks/delete-subagent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, childSessionId: entry.sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        setGone((prev) => new Set(prev).add(entry.sessionId))
        setArmedId(null)
      }).catch((e) => {
      setArmedId(null)
      setError(e instanceof Error ? e.message : String(e))
    })
  }

    const rows = visible.map((entry) => React.createElement('div', {
      key: entry.sessionId,
      style: { display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' },
    },
      React.createElement('span', {
        title: entry.sessionId,
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, entry.label),
      armedId === entry.sessionId
        ? React.createElement('button', {
            type: 'button',
            style: { color: '#f85149', flex: 'none' },
            onClick: () => remove(entry),
          }, 'Really delete?')
        : React.createElement('button', {
            type: 'button',
            style: { flex: 'none' },
            onClick: () => setArmedId(entry.sessionId),
          }, 'Delete'),
    ))

    return React.createElement('div', { style: { display: 'grid', gap: '4px' } },
      errorLine,
      rows,
    )
  }

  // The section's title-row action: one press deletes everything the section
  // lists (running children stay).
  const SubagentCleanupAction = ({ sessionId }) => {
    const [armed, setArmed] = React.useState(false)
    const [done, setDone] = React.useState(null)

    if (typeof sessionId !== 'string') return null
    if (done !== null) {
      return React.createElement('span', { style: { fontSize: '12px' } },
        'Deleted ' + done)
    }

    const removeAll = () => {
      fetch('/john-tweaks/delete-subagents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        setDone(body.deleted)
      }).catch(() => {
        setArmed(false)
      })
    }

    return React.createElement('button', {
      type: 'button',
      style: { color: armed === true ? '#f85149' : undefined },
      onClick: () => {
        if (armed !== true) { setArmed(true); return }
        removeAll()
      },
    }, armed === true ? 'Really delete all?' : 'Delete all')
  }

  module.exports = {
    name: 'john-tweaks-client',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'john-delete-archived-session', order: 600 },
        DeleteArchivedSessionItem,
      ))
      ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register(
        { name: 'conversation.session.panel.section', id: 'john-subagent-cleanup', order: 215, label: 'Old subagents' },
        SubagentCleanupSection,
      ))
      ctx.slots.inject('conversation.session.panel.section.actions', () => ctx.slots.register(
        { name: 'conversation.session.panel.section.actions', key: 'john-subagent-cleanup' },
        SubagentCleanupAction,
      ))
    },
  }
  return module.exports
} })
