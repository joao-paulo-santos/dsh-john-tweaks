/**
 * dsh-john-tweaks — browser half.
 *
 * Tweak: delete archived session. Contributes one entry to the sidebar
 * session row menu (the same slot the docs name for external entries). The
 * entry renders only for sessions in the registry's live archived set —
 * unarchived rows never see it — and confirms with a second click before it
 * calls the host route.
 */
window.__ModuleLoader__.load({ id: 'dsh-john-tweaks', factory: (require) => {
  void fetch('/john-tweaks/applied?kind=factory', { method: 'POST' }).catch(() => {})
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

  const DeleteArchivedSessionItem = ({ sessionId, useMenuOpenState }) => {
    const [open, setOpen] = useMenuOpenState()
    const [known, setKnown] = React.useState(cache.ids instanceof Set && cache.ids.has(sessionId))
    const [armed, setArmed] = React.useState(false)
    const [error, setError] = React.useState(null)

    React.useEffect(() => {
      if (open !== true) return
      setArmed(false)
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

    if (open !== true) return null
    if (known === 'error') {
      return React.createElement('button', { type: 'button', role: 'menuitem', disabled: true },
        'archived check failed')
    }
    if (known !== true) return null

    const remove = () => {
      fetch('/john-tweaks/delete-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then((r) => r.json().then((body) => ({ ok: r.ok, body }))).then(({ ok, body }) => {
        if (!ok) throw new Error(body?.error || 'HTTP ' + String(r.status))
        cache = { ids: null, at: 0 }   // next open refetches without the deleted id
        setOpen(false)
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
        if (armed !== true) { setArmed(true); return }
        remove()
      },
    }, armed === true ? 'Really delete?' : 'Delete session')
  }

  module.exports = {
    name: 'john-tweaks-client',
    inject: ['slots'],
    apply(ctx) {
      void fetch('/john-tweaks/applied?kind=apply', { method: 'POST' }).catch(() => {})
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'john-delete-archived-session', order: 600 },
        DeleteArchivedSessionItem,
      ))
      // TEMPORARY diagnostic (0.1.1): proves the client half registered into
      // the row menu. Remove once the archived gate is confirmed live.
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'john-debug-presence', order: 700 },
        () => React.createElement('button', {
          type: 'button',
          role: 'menuitem',
          onClick: () => { },
        }, 'john-tweaks loaded'),
      ))
    },
  }
  return module.exports
} })
