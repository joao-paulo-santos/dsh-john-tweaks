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

const ID = 'session-1b2f0a44-0000-4000-8000-000000000001'
const OTHER = 'session-9c8d7e66-1111-4222-8333-444444444444'

// ---- host half ----------------------------------------------------------

const loadHost = () => import('../lib/index.js')

const fakeCtx = ({ archived = [], live = [] }) => {
  const routes = new Map()
  return {
    ctx: {
      webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
      workspaceRegistry: { archivedSessionIds: archived },
      sessions: { list: () => live },
    },
    routes,
  }
}

const fakeReq = (method, json) => {
  const body = typeof json === 'string' ? json : JSON.stringify(json)
  return {
    method,
    url: '/john-tweaks/delete-session',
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

const setup = async ({ archived = [], live = [] } = {}) => {
  const host = await loadHost()
  const dir = mkdtempSync(join(tmpdir(), 'jt-'))
  const paths = {
    sessionsRoot: join(dir, 'sessions'),
    registryFile: join(dir, 'registry.json'),
    projcacheFile: join(dir, 'projcache.json'),
    projcacheDir: join(dir, 'projcache'),
  }
  const { ctx, routes } = fakeCtx({ archived, live })
  host.apply(ctx, paths)
  const call = (path, req) => {
    const res = fakeRes()
    return Promise.resolve(routes.get(path)(req, res)).then(() => res)
  }
  return { dir, paths, call }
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

test('delete removes the storage dir and scrubs registry and projcache', async () => {
  const { dir, paths, call } = await setup({ archived: [ID, OTHER] })
  const wsDir = join(paths.sessionsRoot, '--tmp-ws--', 'session-' + ID.slice('session-'.length))
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(join(wsDir, 'session.v4.jsonl.zstd'), 'x')

  writeFileSync(paths.registryFile, JSON.stringify(fixtureRegistry()))
  writeFileSync(paths.projcacheFile, JSON.stringify({
    unit: { name: 'session_projcache', version: 3 },
    global: null,
    tables: { sessions: { [ID]: { identity: { cwd: '/tmp/ws' } }, [OTHER]: { identity: {} } } },
  }))
  const cacheDir = join(paths.projcacheDir, 'sessions')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, ID + '-stats.json'), '{}')

  const res = await call('/john-tweaks/delete-session', fakeReq('POST', { sessionId: ID }))

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.removedStorageDirs, 1)
  assert.equal(existsSync(wsDir), false, 'storage dir removed')

  const registry = JSON.parse(readFileSync(paths.registryFile, 'utf8'))
  assert.deepEqual(registry.global.archivedSessionIds, [OTHER])
  assert.deepEqual(registry.global.pinnedSessionIds, [])
  assert.deepEqual(registry.tables.workspaces['ws-row-1'].sessionIds, [OTHER])

  const projcache = JSON.parse(readFileSync(paths.projcacheFile, 'utf8'))
  assert.ok(!(ID in projcache.tables.sessions))
  assert.ok(OTHER in projcache.tables.sessions)
  assert.equal(existsSync(join(cacheDir, ID + '-stats.json')), false)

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
  assert.equal(client.openLastValue(), false, 'menu dismissed after delete')
})
