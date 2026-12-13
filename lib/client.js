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

  // Subagent count cache: same discipline as the archive set. The count only
  // labels the entry, so it needs to be roughly current, not exact.
  let subagentCache = { counts: new Map(), at: 0 }
  const SUBAGENT_TTL = 30000
  const fetchSubagentCount = (sessionId) => fetch('/john-tweaks/subagents?sessionId=' + encodeURIComponent(sessionId), { method: 'GET' })
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => {
      if (body !== null && Number.isFinite(body.count)) {
        subagentCache.counts.set(sessionId, body.count)
        subagentCache.at = Date.now()
      }
      return subagentCache.counts.get(sessionId)
    })
    .catch(() => subagentCache.counts.get(sessionId))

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

  // Same shape as the archived delete: count-gated, two-click confirm, and a
  // done state that states the reload expectation (a live parent's panel
  // clears on the next harness start, not on reload).
  const DeleteSubagentsItem = ({ sessionId, useMenuOpenState }) => {
    const [open, setOpen] = useMenuOpenState()
    const [count, setCount] = React.useState(() => {
      const cached = subagentCache.counts.get(sessionId)
      return Date.now() - subagentCache.at < SUBAGENT_TTL && Number.isFinite(cached) ? cached : null
    })
    const [armed, setArmed] = React.useState(false)
    const [done, setDone] = React.useState(null)
    const [error, setError] = React.useState(null)

    React.useEffect(() => {
      if (open !== true) return
      setArmed(false)
      setDone(null)
      setError(null)
      if (subagentCache.counts.has(sessionId) && Date.now() - subagentCache.at < SUBAGENT_TTL) {
        setCount(subagentCache.counts.get(sessionId))
        return
      }
      let live = true
      fetchSubagentCount(sessionId).then((n) => {
        if (live) setCount(Number.isFinite(n) ? n : 0)
      })
      return () => { live = false }
    }, [open, sessionId])

    if (open !== true || !(count > 0)) return null
    if (done !== null) {
      return React.createElement('button', { type: 'button', role: 'menuitem', disabled: true },
        'Deleted ' + done + ' \u2014 reload to refresh')
    }

    const remove = () => {
      fetch('/john-tweaks/delete-subagents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        subagentCache.counts.set(sessionId, 0)   // next open refetches
        setArmed(false)
        setDone(body.deleted)   // keep the menu open: the panel clears on reload
      }).catch((e) => {
        setError(e instanceof Error ? e.message : String(e))
      })
    }

    return React.createElement('button', {
      type: 'button',
      role: 'menuitem',
      title: error !== null ? error : 'Delete this session\u2019s subagent conversations and their storage',
      style: { color: armed === true ? '#f85149' : undefined },
      onClick: () => {
        if (done !== null || armed !== true) { setArmed(true); return }
        remove()
      },
    }, armed === true ? 'Really delete ' + count + '?' : 'Delete ' + count + ' subagents')
  }

  module.exports = {
    name: 'john-tweaks-client',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'john-delete-archived-session', order: 600 },
        DeleteArchivedSessionItem,
      ))
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'john-delete-subagents', order: 550 },
        DeleteSubagentsItem,
      ))
    },
  }
  return module.exports
} })
