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
 * Tweak: delete subagent descendants.
 *   GET  /john-tweaks/subagents?sessionId=…   → { entries: [{sessionId, label,
 *                                      running}] } (every reachable descendant,
 *                                      running children included so the panel
 *                                      section can show them as not deletable)
 *   POST /john-tweaks/delete-subagents { sessionId }
 *                                    → deletes every non-running descendant
 *                                      (storage, registry ids, projection cache),
 *                                      skips running children, and empties the
 *                                      parent's subagentCatalog row so the panel
 *                                      lists nothing on its next read.
 *   POST /john-tweaks/delete-subagent { sessionId, childSessionId }
 *                                    → deletes one descendant and its own
 *                                      descendants, and drops its entry from the
 *                                      parent's catalog row. Refuses a running
 *                                      child.
 *                                      The parent itself is never touched.
 *
 * The registry keeps its state hydrated in memory, so the sidebar keeps
 * listing a deleted session until the next harness start; the disk is already
 * clean by then.
 */
import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { zstdDecompressSync, zstdCompressSync } from 'node:zlib'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'

export const name = 'john-tweaks'

export const inject = ['webServer', 'workspaceRegistry', 'sessions']

const SESSION_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const REGISTRY_FILE = () => join(homedir(), '.dsh', 'storages', 'workspace.json')
const PROJCACHE_FILE = () => join(homedir(), '.dsh', 'storages', 'session_projcache.json')
const PROJCACHE_DIR = () => join(homedir(), '.dsh', 'storages', 'session_projcache')
const PROJCACHE_SESSIONS_DIR = () => join(PROJCACHE_DIR(), 'sessions')
const PENDING_FILE = () => join(homedir(), '.dsh', 'storages', 'john-tweaks-pending.json')

/** Remove every reference of one session id from the registry file. The
 *  registry hydrates this file at boot, so the edit becomes visible then. */
const scrubRegistryFile = (sessionId, file = REGISTRY_FILE()) => {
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

/** Both per-session cache file names in use: the current format prefixes the
 *  session id, older records use the bare uuid. */
const projcacheSessionFiles = (sessionId, dir = PROJCACHE_SESSIONS_DIR()) => [
  join(dir, sessionId + '.json'),
  join(dir, sessionId.slice('session-'.length) + '.json'),
]

/** The subagentCatalog entries of one session, verbatim (childId is the bare
 *  uuid; label and name carry what the panel shows). The catalog folds from
 *  the parent's fork events and serves from the cache, so editing the row
 *  changes the panel without touching parent history. */
const catalogEntriesOf = (sessionId, dir = PROJCACHE_SESSIONS_DIR()) => {
  for (const file of projcacheSessionFiles(sessionId, dir)) {
    if (!existsSync(file)) continue
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const values = doc.record?.rows?.subagentCatalog?.val?.head?.values
      if (!Array.isArray(values)) return []
      return values.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.childId === 'string')
    } catch (e) {
      return []
    }
  }
  return []
}

/** Every subagent descendant of one parent, breadth-first through each
 *  child's own catalog. Running children are excluded (a running agent must
 *  not lose its storage) and reported separately. */
const collectSubagents = (parentSessionId, isRunning, dir = PROJCACHE_SESSIONS_DIR()) => {
  const seen = new Set([parentSessionId])
  const deletable = []
  const running = []
  let frontier = catalogEntriesOf(parentSessionId, dir)
    .map((entry) => ({ ...entry, sessionId: 'session-' + entry.childId }))
  for (let depth = 0; frontier.length > 0 && depth < 8; depth++) {
    const next = []
    for (const entry of frontier) {
      const childSessionId = entry.sessionId
      if (seen.has(childSessionId)) continue
      seen.add(childSessionId)
      if (isRunning(childSessionId)) {
        running.push(entry)
        continue
      }
      deletable.push(entry)
      next.push(...catalogEntriesOf(childSessionId, dir)
        .map((e) => ({ ...e, sessionId: 'session-' + e.childId })))
    }
    frontier = next
  }
  return { deletable, running }
}

/** Remove one child's entry from a parent's subagentCatalog row in both
 *  projection stores, so the panel drops the row on its next read. */
const removeCatalogEntry = (parentSessionId, childSessionId, { file = PROJCACHE_FILE(), dir = PROJCACHE_SESSIONS_DIR() } = {}) => {
  const childUuid = childSessionId.slice('session-'.length)
  let touched = false
  const edit = (doc) => {
    const values = doc.record?.rows?.subagentCatalog?.val?.head?.values
    if (!Array.isArray(values)) return false
    const next = values.filter((entry) => entry?.childId !== childUuid)
    if (next.length === values.length) return false
    values.splice(0, values.length, ...next)
    return true
  }
  for (const perSession of projcacheSessionFiles(parentSessionId, dir)) {
    if (!existsSync(perSession)) continue
    try {
      const doc = JSON.parse(readFileSync(perSession, 'utf8'))
      if (edit(doc)) {
        writeFileSync(perSession, JSON.stringify(doc, null, 2) + '\n')
        touched = true
      }
    } catch (e) { /* unreadable cache row: leave it for the fold */ }
  }
  if (existsSync(file)) {
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const sessions = doc.tables?.sessions
      if (sessions !== null && typeof sessions === 'object' && parentSessionId in sessions) {
        const row = sessions[parentSessionId]
        if (edit(row?.record ?? row ?? {})) {
          writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
          touched = true
        }
      }
    } catch (e) { /* unreadable flat table: leave it for the fold */ }
  }
  return touched
}

/** Empty one parent's subagentCatalog row in both projection stores: the
 *  per-session file (current format) and the flat table (legacy rows). The
 *  values go; the row and its seq stay, so the cached projection serves an
 *  empty catalog and the panel lists nothing on the next read. A live parent
 *  rewrites the row from its in-memory state at the next checkpoint, so its
 *  panel clears on the next harness start instead. */
const clearCatalogRow = (sessionId, { file = PROJCACHE_FILE(), dir = PROJCACHE_SESSIONS_DIR() } = {}) => {
  let touched = false
  for (const perSession of projcacheSessionFiles(sessionId, dir)) {
    if (!existsSync(perSession)) continue
    try {
      const doc = JSON.parse(readFileSync(perSession, 'utf8'))
      const val = doc.record?.rows?.subagentCatalog?.val
      if (val?.head?.values !== undefined && val.head.values.length > 0) {
        val.head.values = []
        writeFileSync(perSession, JSON.stringify(doc, null, 2) + '\n')
        touched = true
      }
    } catch (e) { /* unreadable cache row: leave it for the fold */ }
  }
  if (existsSync(file)) {
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const sessions = doc.tables?.sessions
      if (sessions !== null && typeof sessions === 'object' && sessionId in sessions) {
        const row = sessions[sessionId]
        const val = row?.record?.rows?.subagentCatalog?.val ?? row?.rows?.subagentCatalog?.val
        if (val?.head?.values !== undefined && val.head.values.length > 0) {
          val.head.values = []
          writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
          touched = true
        }
      }
    } catch (e) { /* unreadable flat table: leave it for the fold */ }
  }
  return touched
}

/** Remove every per-session cache file of one session, under either naming. */
const removeProjcacheSessionFile = (sessionId, dir = PROJCACHE_SESSIONS_DIR()) => {
  let removed = false
  for (const file of projcacheSessionFiles(sessionId, dir)) {
    if (!existsSync(file)) continue
    rmSync(file, { force: true })
    removed = true
  }
  return removed
}

/** Drop every subagent/catalog event from one session's stored generations.
 *  The catalog projection folds from these events, so removing them at the
 *  source makes the removal permanent: every later fold — restart, reopen,
 *  continued use — re-derives an empty catalog. Seq gaps are inherent to the
 *  format (compaction produces them). The original file is kept as .bak. */
const stripCatalogEvents = (sessionId, dirs) => {
  let dropped = 0
  const strippedDirs = []
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl.zstd')) continue
      const file = join(dir, name)
      const raw = zstdDecompressSync(readFileSync(file))
      const kept = []
      let removedHere = 0
      for (const line of raw.toString('utf8').split('\n')) {
        if (line === '') continue
        let isCatalogEvent = false
        try {
          isCatalogEvent = JSON.parse(line).type === 'subagent/catalog'
        } catch (e) { /* not JSON: keep the line as-is */ }
        if (isCatalogEvent) removedHere++
        else kept.push(line)
      }
      if (removedHere === 0) continue
      writeFileSync(join(dir, name + '.bak'), readFileSync(file))
      writeFileSync(file, zstdCompressSync(Buffer.from(kept.join('\n') + '\n')))
      dropped += removedHere
      strippedDirs.push(dir)
    }
  }
  return { dropped, strippedDirs }
}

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
  const registryFile = paths.registryFile ?? REGISTRY_FILE()
  const projcacheFile = paths.projcacheFile ?? PROJCACHE_FILE()
  const projcacheDir = paths.projcacheDir ?? PROJCACHE_DIR()
  const projcacheSessionsDir = paths.projcacheSessionsDir ?? PROJCACHE_SESSIONS_DIR()
  const pendingFile = paths.pendingFile ?? PENDING_FILE()
  const scrubRegistry = (sessionId) => scrubRegistryFile(sessionId, registryFile)
  const scrubProjections = (sessionId) => scrubProjcache(sessionId, { file: projcacheFile, dir: projcacheDir })
  const webServer = ctx.webServer
  const registry = ctx.workspaceRegistry
  const sessions = ctx.sessions

  const findStorageDirs = (sessionId) => storageDirsOf(sessionId, root)
  const runningSessionIds = () => {
    try {
      return new Set(sessions.list().filter((session) => session.running === true).map((session) => session.id))
    } catch (e) {
      return new Set()
    }
  }
  const deleteOneSession = (sessionId) => {
    const dirs = findStorageDirs(sessionId)
    for (const dir of dirs) {
      if (basename(dir) !== 'session-' + sessionId.slice('session-'.length)) continue
      rmSync(dir, { recursive: true, force: true })
    }
    scrubRegistry(sessionId)
    scrubProjections(sessionId)
    removeProjcacheSessionFile(sessionId, projcacheSessionsDir)
    return dirs.length
  }
  const registered = (sessionId) => {
    try {
      return sessions.list().some((session) => session.id === sessionId)
    } catch (e) {
      return false
    }
  }

  const disposers = []

  // Boot-time sweep: sessions marked while they were open get their history
  // rewritten here, before anything is folded — the only moment the rewrite
  // is authoritative for a session the harness holds in memory.
  if (existsSync(pendingFile)) {
    try {
      const pending = JSON.parse(readFileSync(pendingFile, 'utf8'))
      if (Array.isArray(pending) && pending.length > 0) {
        for (const sessionId of pending) {
          if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) continue
          const { deletable } = collectSubagents(sessionId, () => false, projcacheSessionsDir)
          for (const entry of deletable) deleteOneSession(entry.sessionId)
          const { dropped } = stripCatalogEvents(sessionId, findStorageDirs(sessionId))
          clearCatalogRow(sessionId, { file: projcacheFile, dir: projcacheSessionsDir })
          if (dropped > 0) ctx.logger?.warn?.('john-tweaks: cleared ' + dropped + ' subagent catalog events from ' + sessionId)
        }
        writeFileSync(pendingFile, JSON.stringify([]) + '\n')
      }
    } catch (e) { /* a broken marker file must not block the boot */ }
  }
  const markPending = (sessionId) => {
    let list = []
    try {
      const doc = JSON.parse(readFileSync(pendingFile, 'utf8'))
      if (Array.isArray(doc)) list = doc
    } catch (e) { /* unreadable marker: start over */ }
    if (!list.includes(sessionId)) list.push(sessionId)
    writeFileSync(pendingFile, JSON.stringify(list) + '\n')
  }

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

      // The registry keeps its list hydrated in memory and has no
      // forget-session API, so the durable cleanup is file-level: the session
      // leaves every stored list, and the sidebar row drops on the next
      // page load. The row keeps its archived look until then.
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
      })
    },
  }))

  // Every subagent descendant of one session, with its catalog label and
  // running flag. The panel section lists them; running children are the
  // ones the live Subagents section already shows and are not deletable.
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/subagents',
    handler: (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId')
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
        return sendJson(res, 400, { error: 'sessionId query parameter must be a session-<uuid> string' })
      }
      const running = runningSessionIds()
      const { deletable } = collectSubagents(sessionId, (id) => running.has(id), projcacheSessionsDir)
      sendJson(res, 200, {
        entries: deletable.map((entry) => ({
          sessionId: entry.sessionId,
          label: entry.label ?? entry.name ?? 'subagent',
          running: false,
        })),
      })
    },
  }))

  // Delete every non-running subagent descendant of one session: storage
  // dirs, registry ids, projection cache rows and files, and the parent's
  // catalog row, so the panel lists nothing on its next read. Running
  // children are skipped and reported; the parent itself is never touched.
  // A live parent's panel clears on the next harness start (its in-memory
  // catalog survives until then); a finished parent's clears on the next
  // page load.
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/delete-subagents',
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
      const running = runningSessionIds()
      const { deletable, running: skippedRunning } = collectSubagents(
        sessionId,
        (id) => running.has(id),
        projcacheSessionsDir,
      )
      for (const entry of deletable) deleteOneSession(entry.sessionId)
      const clearedCatalog = clearCatalogRow(sessionId, { file: projcacheFile, dir: projcacheSessionsDir })
      // A registered session's fold re-lands its catalog rows at the next
      // checkpoint, so the history rewrite cannot stick right now: defer it
      // to the boot sweep. A cold session is rewritten immediately.
      const deferred = registered(sessionId)
      let droppedCatalogEvents = 0
      if (deferred) markPending(sessionId)
      else droppedCatalogEvents = stripCatalogEvents(sessionId, findStorageDirs(sessionId)).dropped
      sendJson(res, 200, {
        ok: true,
        deleted: deletable.length,
        skippedRunning: skippedRunning.length,
        clearedCatalog,
        deferred,
        droppedCatalogEvents,
      })
    },
  }))

  // Delete one subagent descendant and its own descendants, and drop its
  // entry from the parent's catalog row, so the panel drops the row on its
  // next read. A running child is refused (stop it first).
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/john-tweaks/delete-subagent',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch (e) {
        return sendJson(res, 400, { error: 'JSON body with sessionId and childSessionId required' })
      }
      const sessionId = body?.sessionId
      const childSessionId = body?.childSessionId
      for (const id of [sessionId, childSessionId]) {
        if (typeof id !== 'string' || !SESSION_ID.test(id)) {
          return sendJson(res, 400, { error: 'sessionId and childSessionId must be session-<uuid> strings' })
        }
      }
      const running = runningSessionIds()
      if (running.has(childSessionId)) {
        return sendJson(res, 409, { error: 'child is running; stop it first' })
      }
      if (registered(childSessionId)) {
        return sendJson(res, 409, { error: 'this subagent is open somewhere; close it everywhere (or restart the harness) and run this again' })
      }
      const { deletable } = collectSubagents(childSessionId, (id) => running.has(id), projcacheSessionsDir)
      for (const entry of deletable) deleteOneSession(entry.sessionId)
      const removedChild = deleteOneSession(childSessionId)
      const removedEntry = removeCatalogEntry(sessionId, childSessionId, { file: projcacheFile, dir: projcacheSessionsDir })
      const deferred = registered(childSessionId)
      let droppedCatalogEvents = 0
      if (deferred) markPending(childSessionId)
      else droppedCatalogEvents = stripCatalogEvents(childSessionId, findStorageDirs(childSessionId)).dropped
      sendJson(res, 200, {
        ok: true,
        deleted: deletable.length + 1,
        removedChildStorageDirs: removedChild,
        removedEntry,
        deferred,
        droppedCatalogEvents,
      })
    },
  }))

  disposers.push(() => { /* routes unregister through webServer disposer above */ })
  return () => { for (const dispose of disposers) try { dispose() } catch (e) { } }
}
