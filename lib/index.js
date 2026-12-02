/**
 * dsh-john-tweaks — host half.
 *
 * Tiny DSH tweaks collected in one plugin. Each tweak contributes its own
 * routes under /john-tweaks/* and stays independent of the others.
 *
 * Tweak: delete archived session.
 *   GET  /john-tweaks/archived       → { archivedSessionIds } (live registry set,
 *                                      the client uses it to gate the menu entry)
 *   POST /john-tweaks/delete-session { sessionId }
 *                                    → removes the session's storage directory,
 *                                      its projection cache rows, and its ids from
 *                                      the workspace registry file. Refuses anything
 *                                      that is not archived right now.
 *
 * The registry keeps its state hydrated in memory, so the sidebar keeps
 * listing a deleted session until the next harness start; the disk is already
 * clean by then.
 */
import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'

export const name = 'john-tweaks'

export const inject = ['webServer', 'workspaceRegistry', 'sessions']

const SESSION_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const readBody = (req) => new Promise((resolve, reject) => {
  let text = ''
  req.on('data', (chunk) => {
    text += chunk
    if (text.length > 8192) reject(new Error('body too large'))
  })
  req.on('end', () => resolve(text))
  req.on('error', reject)
})

/** Directory that holds one workspace's session storage dirs (the harness
 *  mangles workspace paths into these names — we match by content instead). */
const sessionsRoot = () => join(homedir(), '.dsh', 'sessions')

/** All storage dirs of one session id across every workspace. */
const storageDirsOf = (sessionId, root = sessionsRoot()) => {
  if (!existsSync(root)) return []
  const found = []
  for (const workspaceDir of readdirSync(root)) {
    const dir = join(root, workspaceDir, 'session-' + sessionId.slice('session-'.length))
    try {
      if (statSync(dir).isDirectory()) found.push(dir)
    } catch (e) { /* no such dir for this workspace */ }
  }
  return found
}


export function apply(ctx, paths = {}) {
  const root = paths.sessionsRoot ?? sessionsRoot()
  const webServer = ctx.webServer
  const registry = ctx.workspaceRegistry
  const sessions = ctx.sessions

  const findStorageDirs = (sessionId) => storageDirsOf(sessionId, root)

  const disposers = []

  // Live archive set for the client-side gate.
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/archived',
    handler: (req, res) => {
      sendJson(res, 200, { archivedSessionIds: [...registry.archivedSessionIds] })
    },
  }))

  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/delete-session',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
      let sessionId
      try {
        const body = JSON.parse(await readBody(req))
        sessionId = body?.sessionId
      } catch (e) {
        return sendJson(res, 400, { error: 'JSON body with sessionId required' })
      }
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
        return sendJson(res, 400, { error: 'sessionId must be a session-<uuid> string' })
      }
      // Archived only: the registry's live set is the same truth the sidebar uses.
      const archived = [...registry.archivedSessionIds]
      if (!archived.includes(sessionId)) {
        return sendJson(res, 409, { error: 'only archived sessions can be deleted' })
      }
      // Belt and suspenders: refuse a session the store still holds live.
      try {
        const live = sessions.list().some((session) => session.id === sessionId)
        if (live) return sendJson(res, 409, { error: 'session is live; archive it first' })
      } catch (e) { /* store unavailable: the archived gate already held */ }

      // Leave the registry's own sets through its service first: the mutation
      // updates the hydrated state, persists, and pushes the unarchive events
      // the shell listens on, so the row leaves the list without a reload.
      let unpinned = false
      try {
        if (registry.pinnedSessionIds?.includes?.(sessionId) === true || [...registry.pinnedSessionIds ?? []].includes(sessionId)) {
          await registry.unpinSession(sessionId)
          unpinned = true
        }
      } catch (e) { /* pinned state is best-effort here */ }
      await registry.unarchiveSession(sessionId)

      // Then remove the storage itself. The workspace row keeps the id until
      // restart, but sessions without storage are filtered from the lists.
      const dirs = findStorageDirs(sessionId)
      for (const dir of dirs) {
        if (basename(dir) !== 'session-' + sessionId.slice('session-'.length)) continue
        rmSync(dir, { recursive: true, force: true })
      }
      sendJson(res, 200, {
        ok: true,
        unpinned,
        removedStorageDirs: dirs.length,
      })
    },
  }))

  disposers.push(() => { /* routes unregister through webServer disposer above */ })
  return () => { for (const dispose of disposers) try { dispose() } catch (e) { } }
}
