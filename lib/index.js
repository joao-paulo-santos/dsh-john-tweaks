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

const REGISTRY_FILE = () => join(homedir(), '.dsh', 'storages', 'workspace.json')
const PROJCACHE_FILE = () => join(homedir(), '.dsh', 'storages', 'session_projcache.json')
const PROJCACHE_DIR = () => join(homedir(), '.dsh', 'storages', 'session_projcache')

/** Remove every reference of one session id from the registry file. The
 *  registry hydrates this file at boot, so the edit becomes visible then. */
const scrubRegistryFile = (sessionId, file = REGISTRY_FILE()) => {
  if (file === undefined) return false
  if (!existsSync(file)) return false
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  let touched = false
  const drop = (list) => {
    if (!Array.isArray(list)) return list
    const next = list.filter((id) => id !== sessionId)
    if (next.length !== list.length) touched = true
    return next
  }
  if (doc.global !== null && typeof doc.global === 'object') {
    if (Array.isArray(doc.global.archivedSessionIds)) doc.global.archivedSessionIds = drop(doc.global.archivedSessionIds)
    if (Array.isArray(doc.global.pinnedSessionIds)) doc.global.pinnedSessionIds = drop(doc.global.pinnedSessionIds)
  }
  const rows = doc.tables?.workspaces
  if (rows !== null && typeof rows === 'object') {
    for (const key of Object.keys(rows)) {
      const row = rows[key]
      if (row !== null && typeof row === 'object' && Array.isArray(row.sessionIds)) {
        row.sessionIds = drop(row.sessionIds)
      }
    }
  }
  if (!touched) return false
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
  return true
}

/** Drop the session's projection cache table row and storage files. */
const scrubProjcache = (sessionId, { file = PROJCACHE_FILE(), dir: cacheDir = PROJCACHE_DIR() } = {}) => {
  let touched = false
  if (existsSync(file)) {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const sessions = doc.tables?.sessions
    if (sessions !== null && typeof sessions === 'object' && sessionId in sessions) {
      delete sessions[sessionId]
      writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
      touched = true
    }
  }
  const dir = join(cacheDir, 'sessions')
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (name.includes(sessionId)) {
        rmSync(join(dir, name), { recursive: true, force: true })
        touched = true
      }
    }
  }
  return touched
}

export function apply(ctx, paths = {}) {
  const root = paths.sessionsRoot ?? sessionsRoot()
  const registryFile = paths.registryFile ?? REGISTRY_FILE()
  const projcacheFile = paths.projcacheFile ?? PROJCACHE_FILE()
  const projcacheDir = paths.projcacheDir ?? PROJCACHE_DIR()
  const webServer = ctx.webServer
  const registry = ctx.workspaceRegistry
  const sessions = ctx.sessions

  const findStorageDirs = (sessionId) => storageDirsOf(sessionId, root)
  const scrubRegistry = (sessionId) => scrubRegistryFile(sessionId, registryFile)
  const scrubProjections = (sessionId) => scrubProjcache(sessionId, { file: projcacheFile, dir: projcacheDir })

  const disposers = []

  // Live archive set for the client-side gate.
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/archived',
    handler: (req, res) => {
      sendJson(res, 200, { archivedSessionIds: [...registry.archivedSessionIds] })
    },
  }))

  // TEMPORARY diagnostic (0.1.3): did the client half apply on the page?
  const appliedPings = { factory: 0, apply: 0 }
  let appliedLast = 0
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/applied',
    handler: (req, res) => {
      if (req.method === 'POST') {
        const kind = new URL(req.url, 'http://localhost').searchParams.get('kind') ?? 'apply'
        appliedPings[kind] = (appliedPings[kind] ?? 0) + 1
        appliedLast = Date.now()
        return sendJson(res, 200, { ok: true })
      }
      sendJson(res, 200, { appliedPings, appliedLast })
    },
  }))

  // TEMPORARY diagnostic (0.1.2): the boot graph's client entries, so the
  // presence of our client bundle in the page is observable server-side.
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/boot-entries',
    handler: (req, res) => {
      const modules = ctx.get('clientModules')
      if (modules === undefined || typeof modules.graph !== 'function') {
        return sendJson(res, 503, { error: 'clientModules service unavailable' })
      }
      const graph = modules.graph()
      const entries = (graph.entries ?? []).map((entry) => ({ id: entry.id, rev: entry.rev, url: entry.url }))
      sendJson(res, 200, {
        release: graph.release ?? null,
        rev: graph.rev,
        entries,
        johnTweaksInGraph: entries.some((entry) => entry.id === 'dsh-john-tweaks'),
        johnTweaksEntry: entries.find((entry) => entry.id === 'dsh-john-tweaks') ?? null,
      })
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

      const dirs = findStorageDirs(sessionId)
      for (const dir of dirs) {
        if (basename(dir) !== 'session-' + sessionId.slice('session-'.length)) continue
        rmSync(dir, { recursive: true, force: true })
      }
      const scrubbedRegistry = scrubRegistry(sessionId)
      const scrubbedProjcache = scrubProjections(sessionId)
      sendJson(res, 200, {
        ok: true,
        removedStorageDirs: dirs.length,
        scrubbedRegistry,
        scrubbedProjcache,
        note: 'the sidebar row stays listed until the next harness start',
      })
    },
  }))

  disposers.push(() => { /* routes unregister through webServer disposer above */ })
  return () => { for (const dispose of disposers) try { dispose() } catch (e) { } }
}
