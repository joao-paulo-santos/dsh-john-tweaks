/**
 * dsh-john-tweaks — tests against faithful fakes.
 *
 * Host: the delete route's guards (archived-only, live-session refusal) and
 * the registry/projcache scrubbing, all against temp directories.
 * Client: the menu entry's visibility gate (archived rows only), the
 * two-click confirm, and the delete call.
 *
 * Run: node --test test/
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ID = 'session-1b2f0a44-0000-4000-8000-000000000001'
const OTHER = 'session-9c8d7e66-1111-4222-8333-444444444444'

// ---- host half ----------------------------------------------------------

const loadHost = () => import('../lib/index.js')

const fakeCtx = ({ archived = [], live = [], pinned = [] }) => {
  const routes = new Map()
  return {
    ctx: {
      webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
      workspaceRegistry: { archivedSessionIds: archived, pinnedSessionIds: pinned },
      sessions: { list: () => live },
    },
    routes,
  }
}

const fakeReq = (method, json, url = '/john-tweaks/delete-session') => {
  const body = typeof json === 'string' ? json : JSON.stringify(json)
  return {
    method,
    url,
    on: (event, fn) => {
      if (event === 'data') fn(body)
      if (event === 'end') fn()
    },
  }
}

const fakeRes = () => {
  const out = { statusCode: undefined, body: undefined }
  out.writeHead = (code) => { out.statusCode = code }
  out.end = (text) => { out.body = JSON.parse(text) }
  return out
}

const fixtureRegistry = () => ({
  unit: { name: 'workspace', version: 2 },
  global: {
    initialized: true,
    workspaceIds: ['ws-1'],
    archivedSessionIds: [ID, OTHER],
    pinnedSessionIds: [ID],
  },
  tables: {
    workspaces: {
      'ws-row-1': { path: '/tmp/ws', title: 'ws', sessionIds: [ID, OTHER] },
    },
  },
})

const setup = async ({ archived = [], live = [], pinned = [] } = {}) => {
  const host = await loadHost()
  const dir = mkdtempSync(join(tmpdir(), 'jt-'))
  const paths = {
    sessionsRoot: join(dir, 'sessions'),
    registryFile: join(dir, 'registry.json'),
    projcacheFile: join(dir, 'projcache.json'),
    projcacheDir: join(dir, 'projcache'),
    projcacheSessionsDir: join(dir, 'projcache', 'sessions'),
    pendingFile: join(dir, 'pending.json'),
  }
  const { ctx, routes } = fakeCtx({ archived, live, pinned })
  host.apply(ctx, paths)
  const call = (path, req) => {
    const res = fakeRes()
    return Promise.resolve(routes.get(path)(req, res)).then(() => res)
  }
  return { dir, paths, call, host, ctx }
}

test('delete route refuses non-archived, malformed ids, and wrong methods', async () => {
  const { call, dir } = await setup({ archived: [] })

  const bad = await call('/john-tweaks/delete-session', fakeReq('POST', { sessionId: 'not-a-session-id' }))
  assert.equal(bad.statusCode, 400)

  const unarchived = await call('/john-tweaks/delete-session', fakeReq('POST', { sessionId: ID }))
  assert.equal(unarchived.statusCode, 409)
  assert.match(unarchived.body.error, /archived/)

  const wrongMethod = await call('/john-tweaks/delete-session', fakeReq('GET'))
  assert.equal(wrongMethod.statusCode, 405)

  const archivedList = await call('/john-tweaks/archived', fakeReq('GET'))
  assert.equal(archivedList.statusCode, 200)

  rmSync(dir, { recursive: true, force: true })
})

test('delete route refuses a session the store still holds live', async () => {
  const { call, dir } = await setup({ archived: [ID], live: [{ id: ID }] })
  const res = await call('/john-tweaks/delete-session', fakeReq('POST', { sessionId: ID }))
  assert.equal(res.statusCode, 409)
  assert.match(res.body.error, /live/)
  rmSync(dir, { recursive: true, force: true })
})

test('delete scrubs the registry file and removes storage', async () => {
  const { dir, paths, call } = await setup({ archived: [ID, OTHER], pinned: [ID] })
  const wsDir = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + ID.slice('session-'.length))
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(join(wsDir, 'session.v4.jsonl.zstd'), 'x')
  writeFileSync(paths.registryFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [ID, OTHER], pinnedSessionIds: [ID] },
    tables: { workspaces: { 'ws-row-1': { path: '/tmp/ws', title: 'ws', sessionIds: [ID, OTHER] } } },
  }))
  writeFileSync(paths.projcacheFile, JSON.stringify({
    unit: { name: 'session_projcache', version: 3 }, global: null,
    tables: { sessions: { [ID]: { identity: {} }, [OTHER]: { identity: {} } } },
  }))

  const res = await call('/john-tweaks/delete-session', fakeReq('POST', { sessionId: ID }))

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.removedStorageDirs, 1)
  assert.equal(existsSync(wsDir), false, 'storage dir removed')
  const registry = JSON.parse(readFileSync(paths.registryFile, 'utf8'))
  assert.deepEqual(registry.global.archivedSessionIds, [OTHER])
  assert.deepEqual(registry.global.pinnedSessionIds, [])
  assert.deepEqual(registry.tables.workspaces['ws-row-1'].sessionIds, [OTHER])

  rmSync(dir, { recursive: true, force: true })
})

// ---- subagent deletion --------------------------------------------------

const CHILD = 'session-2c3d4e5f-0000-4000-8000-000000000002'
const CHILD_LIVE = 'session-3d4e5f6a-0000-4000-8000-000000000003'
const GRANDCHILD = 'session-4e5f6a7b-0000-4000-8000-000000000004'
const strip = (id) => id.slice('session-'.length)

/** One per-session projection file with a subagentCatalog row listing the
 *  given child uuids, in the shape the running cache serves. */
const fixtureCatalog = (dir, uuid, childUuids) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, uuid + '.json'), JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        subagentCatalog: {
          ver: 6, seq: 10,
          val: { inheritedEventCount: 0, head: { values: childUuids.map((c) => ({ version: 3, childId: c, mode: 'continuable', label: 'x', name: 'n' })) } },
        },
      },
    },
  }))
}

test('subagent list route reports every reachable descendant', async () => {
  const { call, paths, dir } = await setup()
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD)])
  fixtureCatalog(paths.projcacheSessionsDir, strip(CHILD), [strip(GRANDCHILD)])

  const res = await call('/john-tweaks/subagents', fakeReq('GET', undefined, '/john-tweaks/subagents?sessionId=' + ID))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.entries.map((e) => e.sessionId), [CHILD, GRANDCHILD])
  assert.equal(res.body.entries.every((e) => e.running === false), true)

  const bad = await call('/john-tweaks/subagents', fakeReq('GET', undefined, '/john-tweaks/subagents?sessionId=nope'))
  assert.equal(bad.statusCode, 400)
  rmSync(dir, { recursive: true, force: true })
})

test('delete-subagents removes descendants, skips running ones, clears the catalog', async () => {
  const { call, paths, dir } = await setup({ live: [{ id: CHILD_LIVE, running: true }] })
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD), strip(CHILD_LIVE)])
  fixtureCatalog(paths.projcacheSessionsDir, strip(CHILD), [strip(GRANDCHILD)])
  fixtureCatalog(paths.projcacheSessionsDir, strip(CHILD_LIVE), [])

  const storage = (id) => {
    const d = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + strip(id))
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'session.v4.jsonl.zstd'), 'x')
    return d
  }
  const childDir = storage(CHILD)
  const grandDir = storage(GRANDCHILD)
  const liveDir = storage(CHILD_LIVE)
  writeFileSync(paths.registryFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { 'ws-row-1': { path: '/tmp/ws', title: 'ws', sessionIds: [ID, CHILD, CHILD_LIVE, GRANDCHILD] } } },
  }))
  writeFileSync(paths.projcacheFile, JSON.stringify({
    unit: { name: 'session_projcache', version: 3 }, global: null,
    tables: { sessions: { [ID]: { identity: {} }, [CHILD]: { identity: {} } } },
  }))

  const res = await call('/john-tweaks/delete-subagents', fakeReq('POST', { sessionId: ID }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deleted, 2)
  assert.equal(res.body.skippedRunning, 1)
  assert.equal(res.body.clearedCatalog, true)

  assert.equal(existsSync(childDir), false, 'live-skipped child stays, deleted child storage removed')
  assert.equal(existsSync(grandDir), false, 'grandchild storage removed')
  assert.equal(existsSync(liveDir), true, 'live child storage untouched')
  assert.equal(existsSync(join(paths.projcacheSessionsDir, strip(CHILD) + '.json')), false, 'child cache file removed')
  assert.equal(existsSync(join(paths.projcacheSessionsDir, strip(CHILD_LIVE) + '.json')), true, 'live child cache file untouched')
  const registry = JSON.parse(readFileSync(paths.registryFile, 'utf8'))
  assert.deepEqual(registry.tables.workspaces['ws-row-1'].sessionIds, [ID, CHILD_LIVE])
  const flat = JSON.parse(readFileSync(paths.projcacheFile, 'utf8'))
  assert.ok(!(CHILD in flat.tables.sessions), 'flat projcache row removed')
  const parent = JSON.parse(readFileSync(join(paths.projcacheSessionsDir, strip(ID) + '.json'), 'utf8'))
  assert.deepEqual(parent.record.rows.subagentCatalog.val.head.values, [], 'parent catalog emptied')
  rmSync(dir, { recursive: true, force: true })
})

test('delete-subagent removes one entry, the child and its descendants', async () => {
  const { call, paths, dir } = await setup({ live: [{ id: CHILD_LIVE, running: true }] })
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD), strip(CHILD_LIVE)])
  fixtureCatalog(paths.projcacheSessionsDir, strip(CHILD), [strip(GRANDCHILD)])
  fixtureCatalog(paths.projcacheSessionsDir, strip(CHILD_LIVE), [])

  const refused = await call('/john-tweaks/delete-subagent', fakeReq('POST', {
    sessionId: ID, childSessionId: CHILD_LIVE,
  }))
  assert.equal(refused.statusCode, 409)
  assert.match(refused.body.error, /running/)

  const res = await call('/john-tweaks/delete-subagent', fakeReq('POST', {
    sessionId: ID, childSessionId: CHILD,
  }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deleted, 2, 'the child and its grandchild')
  assert.equal(res.body.removedEntry, true)

  const parent = JSON.parse(readFileSync(join(paths.projcacheSessionsDir, strip(ID) + '.json'), 'utf8'))
  const values = parent.record.rows.subagentCatalog.val.head.values
  assert.deepEqual(values.map((e) => e.childId), [strip(CHILD_LIVE)], 'the entry leaves the parent catalog')
  assert.equal(existsSync(join(paths.projcacheSessionsDir, strip(CHILD) + '.json')), false)
  assert.equal(existsSync(join(paths.projcacheSessionsDir, strip(CHILD_LIVE) + '.json')), true, 'refused child untouched')
  rmSync(dir, { recursive: true, force: true })
})

test('bulk delete rewrites a cold session history without catalog events', async () => {
  const { call, paths, dir } = await setup()
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD)])
  const parentDir = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + strip(ID))
  mkdirSync(parentDir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: ID }),
    JSON.stringify({ type: 'subagent/catalog', seq: 5, data: { childId: strip(CHILD) } }),
    JSON.stringify({ type: 'user/message', seq: 6, data: {} }),
    JSON.stringify({ type: 'subagent/catalog', seq: 7, data: { childId: strip(GRANDCHILD) } }),
  ]
  writeFileSync(join(parentDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))

  const res = await call('/john-tweaks/delete-subagents', fakeReq('POST', { sessionId: ID }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.droppedCatalogEvents, 2)

  const rewritten = zstdDecompressSync(readFileSync(join(parentDir, 'session.v4.jsonl.zstd'))).toString('utf8').trim().split('\n')
  assert.equal(rewritten.some((line) => line.includes('subagent/catalog')), false, 'catalog events gone')
  assert.equal(rewritten.some((line) => line.includes('user/message')), true, 'other events kept')
  assert.equal(existsSync(join(parentDir, 'session.v4.jsonl.zstd.bak')), true, 'original kept as .bak')
  rmSync(dir, { recursive: true, force: true })
})

test('bulk delete on an open session defers the history rewrite', async () => {
  const { call, paths, dir } = await setup({ live: [{ id: ID, running: false }] })
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD)])
  const parentDir = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + strip(ID))
  mkdirSync(parentDir, { recursive: true })
  writeFileSync(join(parentDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'subagent/catalog', seq: 5, data: { childId: strip(CHILD) } }) + '\n')))

  const res = await call('/john-tweaks/delete-subagents', fakeReq('POST', { sessionId: ID }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.deferred, true)
  assert.equal(res.body.deleted, 1, 'the child data goes immediately')
  assert.equal(existsSync(join(parentDir, 'session.v4.jsonl.zstd.bak')), false, 'history untouched while the fold is resident')
  const marker = JSON.parse(readFileSync(paths.pendingFile, 'utf8'))
  assert.deepEqual(marker, [ID], 'the session is marked for the boot sweep')
  rmSync(dir, { recursive: true, force: true })
})

test('the boot sweep rewrites marked sessions and clears the markers', async () => {
  const { call, paths, dir, host, ctx } = await setup({ live: [{ id: ID, running: false }] })
  fixtureCatalog(paths.projcacheSessionsDir, strip(ID), [strip(CHILD)])
  const parentDir = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + strip(ID))
  mkdirSync(parentDir, { recursive: true })
  writeFileSync(join(parentDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'subagent/catalog', seq: 5, data: { childId: strip(CHILD) } }) + '\n')))
  writeFileSync(paths.pendingFile, JSON.stringify([ID]))

  host.apply(ctx, paths)   // the next harness boot: the sweep runs before anything folds

  const rewritten = zstdDecompressSync(readFileSync(join(parentDir, 'session.v4.jsonl.zstd'))).toString('utf8')
  assert.equal(rewritten.includes('subagent/catalog'), false, 'history rewritten at boot')
  assert.deepEqual(JSON.parse(readFileSync(paths.pendingFile, 'utf8')), [], 'markers cleared')
  assert.equal(existsSync(join(paths.projcacheSessionsDir, strip(CHILD) + '.json')), false)

  const res = await call('/john-tweaks/delete-subagents', fakeReq('POST', { sessionId: ID }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.deferred, true, 'a later click on the still-open session defers again')
  rmSync(dir, { recursive: true, force: true })
})

// ---- client half --------------------------------------------------------

/** Evaluate the client bundle against a fake ModuleLoader + React, capture
 *  the slot component, and expose a render(fresh) harness for it. */
const buildClient = () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const hookSlots = {}
  const cleanups = []
  let hookIdx = 0
  let fetchCalls = []
  let currentArchived = []
  let currentSubagents = []
  let lastOpenState = true
  const setOpenSpy = (value) => { hookSlots.openState = value; lastOpenState = value }

  const React = {
    useState: (v) => {
      const i = hookIdx++
      if (!(i in hookSlots)) hookSlots[i] = typeof v === 'function' ? v() : v
      return [hookSlots[i], (fn) => { hookSlots[i] = typeof fn === 'function' ? fn(hookSlots[i]) : fn }]
    },
    useEffect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k.flat(Infinity).filter((x) => x !== null && x !== undefined) }),
  }
  const fetchFake = (url, init) => {
    fetchCalls.push({ url, init: init ?? null })
    if (url === '/john-tweaks/archived') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ archivedSessionIds: currentArchived }) })
    }
    if (url.startsWith('/john-tweaks/subagents')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ entries: currentSubagents }) })
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) })
  }

  let module_ = undefined
  const savedWindow = globalThis.window
  const savedFetch = globalThis.fetch
  globalThis.window = {
    __ModuleLoader__: {
      load: ({ factory }) => { module_ = factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name) }) },
    },
  }
  globalThis.fetch = fetchFake
  // The real loader passes only require — the bundle must shim module itself.
  try {
    new Function('window', source)(globalThis.window)
  } finally {
    globalThis.window = savedWindow
    // The fetch fake stays installed until restore(): the entry's effect
    // calls fetch after this function has returned.
  }
  assert.ok(module_ !== undefined, 'client factory produced module.exports')

  const registrations = []
  module_.apply({
    slots: {
      inject: (_name, register) => register(),
      register: (def, entry) => registrations.push({ def, entry }),
    },
  })
  const gated = registrations.find((r) => r.def.id === 'john-delete-archived-session')
  assert.ok(gated !== undefined, 'the gated entry is registered')
  const component = gated.entry
  assert.ok(typeof component === 'function', 'slot registration captured the entry component')

  const render = () => {
    hookIdx = 0
    return component({
      sessionId: ID,
      displayTitle: 'some archived chat',
      useMenuOpenState: () => [hookSlots.openState !== false, setOpenSpy],
    })
  }
  const settle = async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)) }

  const restore = () => { globalThis.fetch = savedFetch }
  return {
    render,
    settle,
    restore,
    fetchCalls,
    setArchived: (ids) => { currentArchived = ids },
    setSubagents: (entries) => { currentSubagents = entries },
    setOpen: (value) => { hookSlots.openState = value },
    openLastValue: () => lastOpenState,
  }
}

const textOf = (node) => (typeof node === 'string' ? node
  : node && typeof node === 'object' ? (node.kids || []).map(textOf).join('') : '')

const findButton = (node) => {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (node.type === 'button') return node
  for (const kid of node.kids || []) {
    const hit = findButton(kid)
    if (hit !== undefined) return hit
  }
  return undefined
}

test('menu closed renders nothing', async (t) => {
  const client = buildClient()
  t.after(() => client.restore())
  client.setArchived([ID])
  client.setOpen(false)
  const tree = client.render()
  await client.settle()
  assert.equal(tree, null)
})

test('unarchived session renders no entry', async (t) => {
  const client = buildClient()
  t.after(() => client.restore())
  client.setArchived([OTHER])
  const tree = client.render()
  await client.settle()
  const after = client.render()
  assert.equal(findButton(after), undefined)
})

test('archived session renders Delete, confirms on the second click, then closes', async (t) => {
  const client = buildClient()
  t.after(() => client.restore())
  client.setArchived([ID])
  let tree = client.render()
  await client.settle()
  tree = client.render()
  const first = findButton(tree)
  assert.ok(first !== undefined, 'archived row shows the entry')
  assert.equal(textOf(first), 'Delete session')

  first.props.onClick()
  const confirm = findButton(client.render())
  assert.equal(textOf(confirm), 'Really delete?')

  confirm.props.onClick()
  const post = client.fetchCalls.find((c) => c.url === '/john-tweaks/delete-session')
  assert.ok(post !== undefined, 'delete POST issued')
  assert.deepEqual(JSON.parse(post.init.body), { sessionId: ID })
  await client.settle()
  const done = findButton(client.render())
  assert.match(textOf(done), /Deleted/, 'entry reports the done state')
})
