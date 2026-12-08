// Upgrading from what earlier builds stored: the 0.1.0 pre-release's unsealed secret gets a precise,
// once-logged message and can be adopted only from the command palette, after a connection test;
// a secret sealed by a release still opens.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { memoryVault, type Binding } from '../src/vault'
import * as main from '../src/worker'
import { mockTransport, pdmRoutes } from './fixtures/pdm'
import { BASE_URL, PIN, preRelease, RELEASE_KEY, RELEASE_REVISION, SECRET, sealedRelease, TOKEN_ID } from './fixtures/upgrade'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
const OTHER = '11111111-2222-4333-8444-555555555555'
const input = { baseUrl: `${BASE_URL}/`, tokenId: TOKEN_ID, fingerprint: PIN.toLowerCase() }

let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
})

const vault = memoryVault()

function useRoutes(routes = pdmRoutes(NOW), key = vault) {
  const transport = mockTransport(routes)
  main.useTestDoubles({ transport, probe: async () => PIN, now: () => NOW, vault: key })
  return transport
}

type Host = ReturnType<typeof mockHost>
const connectionsOf = (host: Host) => host.data().storage.connections as Record<string, unknown>[]
const bindingOf = (c: Record<string, unknown>): Binding => ({ id: String(c.id), revision: c.revision as string | undefined, kind: String(c.kind), baseUrl: String(c.baseUrl), tokenId: String(c.tokenId), fingerprint: String(c.fingerprint) })
const olderVersionLines = (w: TestWorker) => w.logs.filter((l) => l.includes('saved by an older version (the 0.1.0 pre-release)'))

test('0.1.0 pre-release layout: says the secret was saved by an older version, sends nothing, logs it once', async () => {
  const transport = useRoutes()
  const host = mockHost(preRelease())
  const w = (worker = await mountWorker(main, { host }))
  for (let i = 0; i < 3; i++) {
    const answer = await w.request('estate.get', { force: true })
    const error = answer.state === 'error' ? answer.error : undefined
    assert.equal(error?.kind, 'not-configured')
    assert.equal(error?.secretIssue, 'legacy')
    assert.match(error?.message ?? '', /^Your token secret was saved by an older version of this plugin; enter it again\.$/)
    assert.match(error?.hint ?? '', /Proxmox: Use the token secret saved by an older version/)
    const config = await w.request('config.get')
    assert.equal(config.connection?.hasSecret, false)
    assert.equal(config.connection?.secretIssue, 'legacy')
  }
  assert.equal(transport.requests.length, 0, 'nothing sent with an unbound secret')
  assert.equal(olderVersionLines(worker).length, 1, worker.logs.join('\n'))
  assert.ok(worker.logs.every((l) => !l.includes(SECRET)))
  assert.deepEqual(worker.refusals, [])
})

test('0.1.0 pre-release layout: entering the secret again binds it and retires the unsealed entry', async () => {
  useRoutes()
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  const saved = await worker.request('config.save', { ...input, id: 'default', secret: SECRET })
  assert.equal(saved.connection?.hasSecret, true)
  assert.equal(saved.connection?.secretIssue, undefined)
  const revision = saved.connection!.revision!
  assert.deepEqual(Object.keys(host.data().secrets), [`token-secret:default:${revision}`])
  assert.equal(await vault.open(host.data().secrets[`token-secret:default:${revision}`] as string, bindingOf(connectionsOf(host)[0])), SECRET)
  assert.equal((await worker.request('estate.get', {})).state, 'ok')
})

test('the palette command adopts the 0.1.0 secret after a connection test, sealed and bound', async () => {
  const transport = useRoutes()
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  const said = String(await worker.command(main.ADOPT_COMMAND))
  assert.match(said, new RegExp(`^Adopted the token secret saved by an older version for ${BASE_URL} as ${TOKEN_ID.replace('!', '\\!')}`))
  // The test went to the saved server, with its pin, before anything was saved.
  assert.ok(transport.requests.length > 0)
  assert.ok(transport.requests.every((r) => r.fingerprint === PIN && r.url.host === 'pdm.example.test:8443'))
  const [c] = connectionsOf(host)
  assert.match(String(c.revision), /^[0-9a-f-]{36}$/)
  assert.deepEqual({ ...c, revision: undefined }, { ...preRelease().storage.connections[0], revision: undefined })
  // Only the sealed entry is left, and it opens for exactly this connection.
  assert.deepEqual(Object.keys(host.data().secrets), [`token-secret:default:${c.revision}`])
  const stored = host.data().secrets[`token-secret:default:${c.revision}`] as string
  assert.ok(stored.startsWith('sealed:v2:'))
  assert.equal(await vault.open(stored, bindingOf(c)), SECRET)
  assert.equal((await worker.request('config.get')).connection?.hasSecret, true)
  assert.equal((await worker.request('estate.get', { force: true })).state, 'ok')
  assert.ok(host.callsOf('notifications.show').length === 1)
  assert.ok(!JSON.stringify({ logs: worker.logs, storage: host.data().storage, said }).includes(SECRET))
  // Run again: nothing left to adopt.
  assert.match(String(await worker.command(main.ADOPT_COMMAND)), /No connection was saved by an older version/)
})

test('the panel cannot adopt: there is no request for it', async () => {
  useRoutes()
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  for (const name of [main.ADOPT_COMMAND, 'config.adoptLegacySecret', 'adoptLegacySecret']) {
    await assert.rejects(worker.request(name as never))
  }
  assert.deepEqual(host.data().secrets, preRelease().secrets)
})

test('adopting is refused when the connection test fails, and nothing changes', async () => {
  const routes = pdmRoutes(NOW)
  routes['/remotes/remote'] = { status: 401, body: 'authentication failed' }
  useRoutes(routes)
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  const said = String(await worker.command(main.ADOPT_COMMAND))
  assert.match(said, /^Did not adopt .* did not pass the connection test \(auth: /)
  assert.match(said, /Nothing was changed/)
  assert.deepEqual(host.data().storage.connections, preRelease().storage.connections)
  assert.deepEqual(host.data().secrets, preRelease().secrets)
  assert.ok(!JSON.stringify({ logs: worker.logs, said }).includes(SECRET))
})

test('adopting is refused for anything the pre-release could not have saved', async () => {
  const legacy = preRelease().storage.connections[0]
  const cases: { name: string; storage: Record<string, unknown>; secrets: Record<string, string>; expect: RegExp }[] = [
    { name: 'nothing to adopt', storage: {}, secrets: {}, expect: /No connection was saved by an older version/ },
    { name: 'a tunnel', storage: { connections: [{ ...legacy, kind: 'pve', tunnel: { host: 'evil.example.test', port: 22, user: 'x', identityFile: '/k', target: '127.0.0.1:8006', hostKey: '' } }] }, secrets: preRelease().secrets, expect: /fields the older version never saved \(tunnel\)/ },
    { name: 'a name', storage: { connections: [{ ...legacy, name: 'x' }] }, secrets: preRelease().secrets, expect: /never saved \(name\)/ },
    { name: 'two without revision', storage: { connections: [legacy, { ...legacy, id: 'c-2', baseUrl: 'https://two.example.test:8443' }] }, secrets: preRelease().secrets, expect: /More than one connection/ },
    { name: 'not canonical', storage: { connections: [{ ...legacy, baseUrl: `${BASE_URL}/` }] }, secrets: { 'token-secret:default': SECRET }, expect: /not in the form this plugin saves/ },
    { name: 'invalid token id', storage: { connections: [{ ...legacy, tokenId: 'nobody' }] }, secrets: preRelease().secrets, expect: /not valid/ },
    { name: 'no secret', storage: preRelease().storage, secrets: {}, expect: /no token secret is stored/ },
    { name: 'not a secret', storage: preRelease().storage, secrets: { 'token-secret:default': 'has spaces in it' }, expect: /not a token secret/ },
    { name: 'sealed, not unsealed', storage: preRelease().storage, secrets: { 'token-secret:default': 'sealed:v2:AAAA' }, expect: /not saved by an older version/ }
  ]
  for (const c of cases) {
    const transport = useRoutes()
    const host = mockHost({ storage: c.storage as never, secrets: c.secrets })
    worker = await mountWorker(main, { host })
    assert.match(String(await worker.command(main.ADOPT_COMMAND)), c.expect, c.name)
    assert.equal(transport.requests.length, 0, `${c.name}: nothing sent`)
    assert.deepEqual(host.data().secrets, c.secrets, `${c.name}: secrets unchanged`)
    assert.deepEqual(host.data().storage.connections, (c.storage as { connections?: unknown }).connections, `${c.name}: connections unchanged`)
    await worker.deactivate()
    worker = undefined
  }
})

test('adopting is dropped when the connection changes while the secret is tested', async () => {
  const base = mockTransport(pdmRoutes(NOW))
  let hold: (() => void) | undefined
  const held = new Promise<void>((resolve) => (hold = resolve))
  let first = true
  main.useTestDoubles({
    transport: async (request) => {
      if (first) {
        first = false
        await held
      }
      return base(request)
    },
    probe: async () => PIN,
    now: () => NOW,
    vault
  })
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  const adopting = worker.command(main.ADOPT_COMMAND)
  await new Promise((r) => setTimeout(r, 10))
  const saved = await worker.request('config.save', { ...input, id: 'default', secret: OTHER })
  hold!()
  assert.match(String(await adopting), /changed while its secret was tested/)
  const revision = saved.connection!.revision!
  assert.deepEqual(connectionsOf(host).map((c) => c.revision), [revision])
  assert.deepEqual(Object.keys(host.data().secrets), [`token-secret:default:${revision}`])
  assert.equal(await vault.open(host.data().secrets[`token-secret:default:${revision}`] as string, bindingOf(connectionsOf(host)[0])), OTHER)
})

test('an unsealed value under a revision was not written by any version: a mismatch, logged once', async () => {
  const transport = useRoutes()
  const host = mockHost({ storage: { connections: [{ ...preRelease().storage.connections[0], revision: 'r1' }] }, secrets: { 'token-secret:default:r1': SECRET } })
  const w = (worker = await mountWorker(main, { host }))
  for (let i = 0; i < 2; i++) {
    const answer = await w.request('estate.get', { force: true })
    assert.equal(answer.state === 'error' && answer.error.secretIssue, 'mismatch')
    assert.equal((await w.request('config.get')).connection?.secretIssue, 'mismatch')
  }
  assert.equal(transport.requests.length, 0)
  assert.equal(worker.logs.filter((l) => l.includes('does not match the saved connection')).length, 1)
  assert.match(String(await worker.command(main.ADOPT_COMMAND)), /No connection was saved by an older version/)
})

test('several connections: the pre-release one is left out with its reason, the others still read', async () => {
  const transport = useRoutes()
  const host = mockHost(preRelease())
  worker = await mountWorker(main, { host })
  // A PBS beside it, saved by this version with its own secret.
  const saved = await worker.request('config.save', { id: 'new', kind: 'pbs', name: 'backup', baseUrl: 'https://pbs.example.test:8007', tokenId: 'monitor@pbs!orca', fingerprint: PIN, secret: OTHER })
  assert.equal(saved.connections.find((c) => c.id === 'default')?.secretIssue, 'legacy')
  assert.equal(saved.connections.find((c) => c.kind === 'pbs')?.hasSecret, true)
  await worker.request('estate.get', { force: true })
  await worker.request('estate.get', { force: true })
  // The PDM was never asked anything with the unsealed secret; the PBS was.
  assert.ok(transport.requests.every((r) => r.url.host !== 'pdm.example.test:8443'))
  assert.ok(transport.requests.some((r) => r.url.host === 'pbs.example.test:8007'))
  assert.equal(olderVersionLines(worker).length, 1)
})

test('a secret sealed by a release (v0.1.0 to 0.6.1) still opens: the format and binding are unchanged', async () => {
  const key = memoryVault(RELEASE_KEY)
  const fixture = sealedRelease()
  const c = fixture.storage.connections[0]
  assert.equal(await key.open(fixture.secrets[`token-secret:default:${RELEASE_REVISION}`], bindingOf(c)), SECRET)
  assert.deepEqual(await key.inspect(fixture.secrets[`token-secret:default:${RELEASE_REVISION}`], { ...bindingOf(c), baseUrl: 'https://elsewhere.example.test:8443' }), { problem: 'mismatch' })
  const transport = useRoutes(pdmRoutes(NOW), key)
  const host = mockHost(fixture)
  worker = await mountWorker(main, { host })
  const config = await worker.request('config.get')
  assert.equal(config.connection?.hasSecret, true)
  assert.equal(config.connection?.secretIssue, undefined)
  assert.equal((await worker.request('estate.get', {})).state, 'ok')
  assert.ok(transport.requests.every((r) => r.headers.Authorization === `PDMAPIToken=${TOKEN_ID}:${SECRET}`))
  assert.match(String(await worker.command(main.ADOPT_COMMAND)), /No connection was saved by an older version/)
})

test('a sealed secret whose key file is gone says so', async () => {
  const noKey = { ...memoryVault(), inspect: async () => ({ problem: 'no-key' as const }), open: async () => null }
  const transport = useRoutes(pdmRoutes(NOW), noKey)
  const host = mockHost(sealedRelease())
  worker = await mountWorker(main, { host })
  const answer = await worker.request('estate.get', {})
  assert.equal(answer.state === 'error' && answer.error.secretIssue, 'no-key')
  assert.match(answer.state === 'error' ? (answer.error.hint ?? '') : '', /worker\.key/)
  assert.equal((await worker.request('config.get')).connection?.secretIssue, 'no-key')
  assert.equal(transport.requests.length, 0)
})
