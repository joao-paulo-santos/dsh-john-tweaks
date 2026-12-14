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

  // The panel section: one two-click Delete-all for every non-running
  // subagent descendant of the viewed session. No list, no per-row controls:
  // the section exists to empty the panel's Subagents list in one press.
  // Renders nothing when the session has none, which hides the section title
  // with it. A live parent's in-memory catalog survives the file edit until
  // the next harness start, so the current session's own rows can linger
  // there until then.
  const SubagentCleanupSection = ({ sessionId }) => {
    const [entries, setEntries] = React.useState(() => {
      const cached = subagentCache.entries.get(sessionId)
      return Date.now() - subagentCache.at < SUBAGENT_TTL && Array.isArray(cached) ? cached : null
    })
    const [armedId, setArmedId] = React.useState(null)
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
    const visible = Array.isArray(entries) ? entries : []
    if (visible.length === 0) return null
    const count = visible.length

    const errorLine = error !== null
      ? React.createElement('div', { style: { color: '#f85149', fontSize: '12px' } }, error)
      : null

    const removeAll = () => {
      fetch('/john-tweaks/delete-subagents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        setError(null)
        setArmedId('done')
        setDone(body.deferred === true
          ? 'Deleted ' + body.deleted + ' \u2014 the rows above come from this session\u2019s history; run the sweep script while the harness is stopped to remove them'
          : 'Deleted ' + body.deleted)
      }).catch((e) => {
      setArmedId(null)
      setError(e instanceof Error ? e.message : String(e))
    })
  }

    return React.createElement('div', { style: { display: 'grid', gap: '4px' } },
      errorLine,
      armedId === 'done'
        ? React.createElement('span', { style: { fontSize: '12px' } }, done)
        : React.createElement('button', {
            type: 'button',
            style: { color: armedId !== null ? '#f85149' : undefined },
            onClick: () => {
              if (armedId !== null) { removeAll(); return }
              setArmedId(count)
            },
          }, armedId !== null ? 'Really delete ' + count + '?' : 'Delete all ' + count + ' subagents'),
    )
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
    },
  }
  return module.exports
} })
