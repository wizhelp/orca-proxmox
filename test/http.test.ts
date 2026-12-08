// Certificate pinning against a loopback HTTPS server with a throwaway self-signed certificate.
// Nothing leaves this machine.
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as https from 'node:https'
import type { AddressInfo } from 'node:net'
import { after, before } from 'node:test'
import { assert, test } from 'orca/testing'
import { nodeTransport, probeFingerprint, TransportError } from '../src/proxmox/http'

const cert = readFileSync(new URL('./fixtures/tls/server.crt', import.meta.url), 'utf8')
const key = readFileSync(new URL('./fixtures/tls/server.key', import.meta.url), 'utf8')
const fingerprint = new X509Certificate(cert).fingerprint256
const WRONG = 'AA:'.repeat(31) + 'AA'

let server: https.Server
let base: string
const seen: { url?: string; authorization?: string }[] = []
/** Anything that reached the TLS port without TLS, e.g. a request written in plain text. */
let plaintext = 0

before(async () => {
  server = https.createServer({ key, cert }, (req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization })
    if (req.url?.startsWith('/slow')) return // never answers
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: { ok: true } }))
  })
  server.on('tlsClientError', () => (plaintext += 1))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const request = (path: string, pin?: string, timeoutMs = 5000) =>
  nodeTransport({
    method: 'GET',
    url: new URL(`${base}${path}`),
    headers: { Authorization: 'PDMAPIToken=test@pdm!t:s3cret' },
    fingerprint: pin,
    timeoutMs
  })

async function rejection(promise: Promise<unknown>): Promise<TransportError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof TransportError, `expected a TransportError, got ${String(error)}`)
    return error
  }
  return assert.fail('expected the request to fail')
}

test('a matching pin connects to a self-signed server and sends the request', async () => {
  seen.length = 0
  const response = await request('/api2/json/version', fingerprint.toLowerCase().replace(/:/g, ''))
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body), { data: { ok: true } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].authorization, 'PDMAPIToken=test@pdm!t:s3cret')
  assert.equal(plaintext, 0, 'the request must travel over the verified TLS socket')
})

test('a mismatched pin fails before any HTTP byte, so the token is never sent', async () => {
  seen.length = 0
  const error = await rejection(request('/api2/json/version', WRONG))
  assert.equal(error.kind, 'fingerprint-mismatch')
  assert.equal(error.presentedFingerprint, fingerprint)
  assert.equal(seen.length, 0)
})

test('without a pin a self-signed certificate is refused as a TLS error', async () => {
  seen.length = 0
  const error = await rejection(request('/api2/json/version'))
  assert.equal(error.kind, 'tls')
  assert.equal(seen.length, 0)
  assert.equal(await probeFingerprint(new URL(base)), fingerprint)
})

test('plain http and malformed pins are refused without connecting', async () => {
  const http = await rejection(
    nodeTransport({ method: 'GET', url: new URL('http://127.0.0.1:1/'), headers: {}, timeoutMs: 1000 })
  )
  assert.equal(http.kind, 'invalid-config')
  const pin = await rejection(request('/', 'not-a-fingerprint'))
  assert.equal(pin.kind, 'invalid-config')
})

test('a server that never answers times out', async () => {
  const error = await rejection(request('/slow', fingerprint, 300))
  assert.equal(error.kind, 'timeout')
})

test('a closed port is unreachable', async () => {
  const error = await rejection(
    nodeTransport({ method: 'GET', url: new URL('https://127.0.0.1:1/'), headers: {}, fingerprint, timeoutMs: 3000 })
  )
  assert.equal(error.kind, 'unreachable')
  assert.equal(error.message, 'Nothing listens on 127.0.0.1 port 1 (ECONNREFUSED)')
})

test('the common network errors read as sentences, each with what to check', async () => {
  const { mapSocketError } = await import('../src/proxmox/http')
  const url = new URL('https://pdm.example.test:8443/api2/json/version')
  const err = (code: string, tunnel = false) => {
    const e = mapSocketError(Object.assign(new Error(code), { code }), url, tunnel ? { host: '127.0.0.1', port: 40000 } : undefined)
    return { kind: e.kind, message: e.message, hint: e.hint }
  }
  assert.deepEqual(err('ENETUNREACH'), { kind: 'unreachable', message: 'No route to the network of pdm.example.test:8443 (ENETUNREACH)', hint: 'This machine has no route to that network: is the VPN or Wi-Fi it needs connected?' })
  assert.match(err('EHOSTUNREACH').message, /^pdm\.example\.test:8443 does not answer on its network \(EHOSTUNREACH\)$/)
  assert.match(err('EHOSTUNREACH').hint!, /powered on/)
  // Refused: the product's own hint (which names its port) is added by the client.
  assert.deepEqual(err('ECONNREFUSED'), { kind: 'unreachable', message: 'Nothing listens on pdm.example.test port 8443 (ECONNREFUSED)', hint: undefined })
  assert.match(err('ENOTFOUND').message, /^The name pdm\.example\.test does not resolve \(ENOTFOUND\)$/)
  assert.match(err('ENOTFOUND').hint!, /DNS/)
  assert.match(err('ECONNRESET').message, /dropped the connection \(ECONNRESET\)$/)
  // Through an SSH tunnel the local end refused: say so, not "nothing listens on the server".
  assert.match(err('ECONNREFUSED', true).message, /^The SSH tunnel to pdm\.example\.test:8443 is not listening/)
  assert.equal(err('ENETUNREACH', true).message, 'Cannot reach pdm.example.test:8443: ENETUNREACH')
  assert.deepEqual(err('EPIPE'), { kind: 'unreachable', message: 'Cannot reach pdm.example.test:8443: EPIPE', hint: undefined })
  assert.equal(err('ETIMEDOUT').kind, 'timeout')
  assert.equal(err('DEPTH_ZERO_SELF_SIGNED_CERT').kind, 'tls')
})

test('through a tunnel: bytes go to the local port, the pin and the name are the server URL\'s', async () => {
  const port = Number(new URL(base).port)
  seen.length = 0
  // The URL names a host that is not even resolvable; only connectTo is dialled.
  const via = (url: string, pin?: string) =>
    nodeTransport({ method: 'GET', url: new URL(url), headers: { Authorization: 'PVEAPIToken=t@pve!t=s' }, fingerprint: pin, timeoutMs: 5000, connectTo: { host: '127.0.0.1', port } })
  const ok = await via('https://pve.invalid:8006/api2/json/version', fingerprint)
  assert.equal(ok.status, 200)
  assert.equal(seen.length, 1)
  // A wrong pin still fails before any byte of HTTP.
  const bad = await rejection(via('https://pve.invalid:8006/api2/json/version', WRONG))
  assert.equal(bad.kind, 'fingerprint-mismatch')
  assert.equal(seen.length, 1)
  // Without a pin, the certificate must name the URL's host, not 127.0.0.1: "pve.invalid" is refused.
  assert.equal((await rejection(via('https://pve.invalid:8006/api2/json/version'))).kind, 'tls')
  // The presented fingerprint is probed through the tunnel too.
  assert.equal(await probeFingerprint(new URL('https://pve.invalid:8006'), 3000, { host: '127.0.0.1', port }), fingerprint)
})
