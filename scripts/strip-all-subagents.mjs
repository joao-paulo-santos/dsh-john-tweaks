/**
 * strip-all-subagents.mjs — one-shot cleanup for every session in a DSH home.
 *
 * Run while the harness is STOPPED (it holds session folds in memory and
 * would rewrite what this removes):
 *
 *   node scripts/strip-all-subagents.mjs [dshHome]
 *
 * dshHome defaults to ~/.dsh. For every session directory it rewrites the
 * stored history without its subagent/catalog events (original kept as .bak),
 * deletes every subagent conversation's own storage directory, and removes
 * their ids and cache rows. Afterwards every session opens with an empty
 * Subagents panel, and the removal survives continued use, because the
 * catalog events are gone from the source the panel folds.
 */

import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync, zstdCompressSync } from 'node:zlib'

const home = process.argv[2] ?? homedir() + '/.dsh'
const sessionsRoot = join(home, 'sessions')
const registryFile = join(home, 'storages', 'workspace.json')
const projcacheFile = join(home, 'storages', 'session_projcache.json')
const projcacheSessionsDir = join(home, 'storages', 'session_projcache', 'sessions')

let catalogsStripped = 0
let childrenRemoved = 0

const stripCatalogEvents = (dir) => {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl.zstd')) continue
    const file = join(dir, name)
    const raw = zstdDecompressSync(readFileSync(file))
    const kept = []
    let dropped = 0
    for (const line of raw.toString('utf8').split('\n')) {
      if (line === '') continue
      let isCatalogEvent = false
      try {
        isCatalogEvent = JSON.parse(line).type === 'subagent/catalog'
      } catch (e) { /* not JSON: keep the line as-is */ }
      if (isCatalogEvent) dropped++
      else kept.push(line)
    }
    if (dropped === 0) continue
    writeFileSync(join(dir, name + '.bak'), readFileSync(file))
    writeFileSync(file, zstdCompressSync(Buffer.from(kept.join('\n') + '\n')))
    catalogsStripped += dropped
    console.log('  stripped ' + dropped + ' catalog events from ' + basename(dir))
  }
}

const storageDirs = () => {
  if (!existsSync(sessionsRoot)) return []
  return readdirSync(sessionsRoot)
    .map((workspaceDir) => join(sessionsRoot, workspaceDir))
    .filter((dir) => statSync(dir).isDirectory())
}

const childUuidsFromCatalog = (file) => {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const values = doc.record?.rows?.subagentCatalog?.val?.head?.values
    if (!Array.isArray(values)) return []
    return values.map((entry) => entry?.childId).filter((id) => typeof id === 'string')
  } catch (e) {
    return []
  }
}

const sessionFileCandidates = (uuid) => [
  join(projcacheSessionsDir, 'session-' + uuid + '.json'),
  join(projcacheSessionsDir, uuid + '.json'),
]

// Collect every child uuid any catalog mentions, then remove their storage
// dirs, cache files and cache rows. The catalog events themselves are
// stripped here first, so nothing re-derives them afterwards.
const seen = new Set()
for (const workspaceDir of storageDirs()) {
  for (const name of readdirSync(workspaceDir)) {
    if (!name.startsWith('session-')) continue
    const uuid = name.slice('session-'.length)
    const sessionDir = join(workspaceDir, name)
    stripCatalogEvents(sessionDir)
    for (const candidate of sessionFileCandidates(uuid)) {
      if (!existsSync(candidate)) continue
      for (const childUuid of childUuidsFromCatalog(candidate)) {
        if (seen.has(childUuid)) continue
        seen.add(childUuid)
      }
    }
  }
}
for (const workspaceDir of storageDirs()) {
  for (const name of readdirSync(workspaceDir)) {
    if (!name.startsWith('session-')) continue
    const uuid = name.slice('session-'.length)
    if (!seen.has(uuid)) continue
    const dir = join(workspaceDir, name)
    rmSync(dir, { recursive: true, force: true })
    childrenRemoved++
    console.log('  removed subagent storage ' + name)
    for (const candidate of sessionFileCandidates(uuid)) {
      if (existsSync(candidate)) rmSync(candidate, { force: true })
    }
  }
}

// Registry: drop every collected child id from every stored list.
const childSessionIds = [...seen].map((uuid) => 'session-' + uuid)
if (existsSync(registryFile) && childSessionIds.length > 0) {
  const doc = JSON.parse(readFileSync(registryFile, 'utf8'))
  let touched = false
  const drop = (list) => {
    if (!Array.isArray(list)) return list
    const next = list.filter((id) => !childSessionIds.includes(id))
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
  if (touched) writeFileSync(registryFile, JSON.stringify(doc, null, 2) + '\n')
}

// Flat projcache table: drop the collected rows.
if (existsSync(projcacheFile) && childSessionIds.length > 0) {
  const doc = JSON.parse(readFileSync(projcacheFile, 'utf8'))
  const sessions = doc.tables?.sessions
  if (sessions !== null && typeof sessions === 'object') {
    for (const id of childSessionIds) delete sessions[id]
    writeFileSync(projcacheFile, JSON.stringify(doc, null, 2) + '\n')
  }
}

console.log('done: ' + catalogsStripped + ' catalog events stripped, ' + childrenRemoved + ' subagent storages removed')
