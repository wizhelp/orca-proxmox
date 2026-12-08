// HTTPS for the worker, with optional certificate pinning. Proxmox products ship self-signed
// certificates, so a person can pin the server's SHA-256 fingerprint instead of trusting a CA.
//
// With a pin, the TLS handshake completes and the fingerprint is compared BEFORE any HTTP bytes
// (and so the Authorization header) are written: the request is sent over the already-verified
// socket. Without a pin, Node's normal CA and hostname checks apply.
//
// `connectTo` sends the bytes elsewhere (the local end of an SSH tunnel) while everything about
// the server's identity (SNI, hostname check, pin) stays that of the URL.
import * as http from 'node:http'
import * as net from 'node:net'
import * as tls from 'node:tls'
import { normalizeFingerprint, type ErrorKind } from '../model'

export type HttpRequest = {
  method: 'GET'
  url: URL
  headers: Record<string, string>
  /** Pinned fingerprint (`AA:BB:...`); empty or absent uses the system CAs. */
  fingerprint?: string
  timeoutMs: number
  signal?: AbortSignal
  /** Connect here instead of the URL's host and port (an SSH tunnel's local end). */
  connectTo?: ConnectTo
}

export type ConnectTo = { host: string; port: number }

export type HttpResponse = {
  status: number
  contentType: string
  body: string
}

/** Every request goes through one of these; tests swap in a recorded one. */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>

export class TransportError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
    readonly presentedFingerprint?: string,
    /** What the person can do about it, when the cause is known. */
    readonly hint?: string
  ) {
    super(message)
    this.name = 'TransportError'
  }
}

const MAX_BODY_BYTES = 32 * 1024 * 1024

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER'
])

/**
 * The socket errors people meet most, as plain sentences with what to check. The code stays at
 * the end of the message, for searching and for the log.
 */
function networkError(code: string, url: URL, connectTo?: ConnectTo): { message: string; hint?: string } | undefined {
  const name = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port || '443'
  if (connectTo) {
    // Through an SSH tunnel the socket goes to its local end: that is what refused or dropped it.
    if (code === 'ECONNREFUSED') return { message: `The SSH tunnel to ${url.host} is not listening (ECONNREFUSED)`, hint: 'The tunnel may have just stopped; refresh again, and check the SSH connection in Settings if it stays.' }
    if (code === 'ECONNRESET') return { message: `The SSH tunnel to ${url.host} dropped the connection (ECONNRESET)`, hint: 'The server end of the tunnel could not reach the target; check the SSH connection in Settings.' }
    return undefined
  }
  switch (code) {
    case 'ENETUNREACH':
      return { message: `No route to the network of ${url.host} (ENETUNREACH)`, hint: 'This machine has no route to that network: is the VPN or Wi-Fi it needs connected?' }
    case 'EHOSTUNREACH':
      return { message: `${url.host} does not answer on its network (EHOSTUNREACH)`, hint: 'The network is there but the host is not: is it powered on, and is a VPN or firewall in the way?' }
    case 'ECONNREFUSED':
      return { message: `Nothing listens on ${name} port ${port} (ECONNREFUSED)`, hint: undefined }
    case 'ENOTFOUND':
      return { message: `The name ${name} does not resolve (ENOTFOUND)`, hint: 'Check the spelling of the host name, and that this machine’s DNS (or the VPN that provides it) knows the name.' }
    case 'ECONNRESET':
      return { message: `${url.host} dropped the connection (ECONNRESET)`, hint: 'Something between here and the server cut it: a proxy or firewall, or a port that does not speak HTTPS.' }
    default:
      return undefined
  }
}

export function mapSocketError(error: NodeJS.ErrnoException, url: URL, connectTo?: ConnectTo): TransportError {
  const code = error.code ?? ''
  if (TLS_ERROR_CODES.has(code)) {
    return new TransportError('tls', `TLS verification failed for ${url.host}: ${code}`)
  }
  if (code === 'ETIMEDOUT') return new TransportError('timeout', `Timed out connecting to ${url.host}`)
  const known = networkError(code, url, connectTo)
  if (known) return new TransportError('unreachable', known.message, undefined, known.hint)
  return new TransportError('unreachable', `Cannot reach ${url.host}: ${code || error.message}`)
}

function connectOptions(url: URL, connectTo?: ConnectTo): tls.ConnectionOptions {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return {
    host: connectTo?.host ?? host,
    port: connectTo?.port ?? Number(url.port || 443),
    // SNI must not be an IP address.
    servername: net.isIP(host) ? undefined : host,
    ALPNProtocols: ['http/1.1'],
    // Through a tunnel the socket goes to 127.0.0.1, but the certificate must still name the URL's host.
    ...(connectTo ? { checkServerIdentity: (_name: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(host, cert) } : {})
  }
}

/** Opens a TLS socket and resolves once it is verified: by the pin when given, else by CAs. */
function connect(url: URL, pin: string | null, signal: AbortSignal, connectTo?: ConnectTo): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ ...connectOptions(url, connectTo), rejectUnauthorized: pin === null })
    const fail = (error: TransportError) => {
      socket.destroy()
      reject(error)
    }
    const onAbort = () => fail(new TransportError('timeout', `Timed out talking to ${url.host}`))
    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      fail(mapSocketError(error, url, connectTo))
    })
    socket.once('secureConnect', () => {
      signal.removeEventListener('abort', onAbort)
      if (pin !== null) {
        const presented = normalizeFingerprint(socket.getPeerCertificate().fingerprint256 ?? '')
        if (presented !== pin) {
          fail(
            new TransportError(
              'fingerprint-mismatch',
              `The certificate of ${url.host} does not match the pinned fingerprint`,
              presented ?? undefined
            )
          )
          return
        }
      }
      resolve(socket)
    })
  })
}

/**
 * Reads the fingerprint a server presents without verifying or sending anything, so a TLS error
 * can show the person what to compare and pin. Null when it cannot be read.
 */
export function probeFingerprint(url: URL, timeoutMs = 5000, connectTo?: ConnectTo): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = tls.connect({ ...connectOptions(url, connectTo), rejectUnauthorized: false })
    const done = (value: string | null) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => done(null), timeoutMs)
    socket.once('error', () => done(null))
    socket.once('secureConnect', () =>
      done(normalizeFingerprint(socket.getPeerCertificate().fingerprint256 ?? ''))
    )
  })
}

/** The real transport: Node's TLS and HTTP/1.1, one connection per request. */
export const nodeTransport: Transport = async (request) => {
  const { url } = request
  if (url.protocol !== 'https:') {
    throw new TransportError('invalid-config', 'Only https:// URLs are allowed')
  }
  let pin: string | null = null
  if (request.fingerprint) {
    pin = normalizeFingerprint(request.fingerprint)
    if (pin === null) throw new TransportError('invalid-config', 'The pinned fingerprint is not a SHA-256 fingerprint')
  }

  // Already cancelled (a queued job after a connection change): no connection is opened at all.
  if (request.signal?.aborted) throw new TransportError('timeout', 'The request was cancelled')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), request.timeoutMs)
  const onOuterAbort = () => controller.abort()
  request.signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const socket = await connect(url, pin, controller.signal, request.connectTo)
    // An agent that hands out only the verified socket. (`agent: false` with a `createConnection`
    // option is not enough: Node then builds its own agent, which opens a fresh plain TCP socket.)
    const agent = new http.Agent({ keepAlive: false, maxSockets: 1 })
    agent.createConnection = () => socket
    return await new Promise<HttpResponse>((resolve, reject) => {
      const req = http.request(
        {
          host: url.hostname,
          port: url.port || 443,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers: request.headers,
          agent
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY_BYTES) {
              req.destroy()
              reject(new TransportError('protocol', `The answer from ${url.host} is too large`))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              contentType: String(res.headers['content-type'] ?? ''),
              body: Buffer.concat(chunks).toString('utf8')
            })
          )
          res.on('error', (error) => reject(mapSocketError(error, url, request.connectTo)))
        }
      )
      const onAbort = () => {
        req.destroy()
        reject(new TransportError('timeout', `Timed out waiting for ${url.host}`))
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      req.on('error', (error) => reject(mapSocketError(error, url, request.connectTo)))
      req.on('close', () => controller.signal.removeEventListener('abort', onAbort))
      req.end()
    })
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', onOuterAbort)
  }
}
