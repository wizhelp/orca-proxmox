// What earlier builds left in Orca's plugin storage and secrets, to start a worker from.
//
// The "0.1.0" many people installed was commit 8d0db11, a build from before the v0.1.0 tag (and no
// longer in this repo's history). It kept one PDM connection with no revision and stored the token
// secret as is, unsealed, under `token-secret:<id>`. Tag v0.1.0 (e661097) and every release since
// seal the secret (`sealed:v2:`, AES-256-GCM, the connection as associated data) under
// `token-secret:<id>:<revision>`; that format has not changed through 0.6.1.

export const SECRET = '794239b2-4e1e-4ebe-bd97-3d3dc098207e'
export const PIN = 'EC:7A:EF:38:FF:F7:59:92:C1:E3:B0:4C:1D:22:FF:C9:67:C6:91:C8:74:48:53:13:12:1A:C0:42:D1:5B:37:05'
export const BASE_URL = 'https://pdm.example.test:8443'
export const TOKEN_ID = 'monitor@pdm!orca'

/** The 0.1.0 pre-release (8d0db11): `{id, kind, baseUrl, tokenId, fingerprint}`, secret unsealed. */
export function preRelease(): { storage: { connections: { id: string; kind: string; baseUrl: string; tokenId: string; fingerprint: string }[] }; secrets: Record<string, string> } {
  return {
    storage: { connections: [{ id: 'default', kind: 'pdm', baseUrl: BASE_URL, tokenId: TOKEN_ID, fingerprint: PIN }] },
    secrets: { 'token-secret:default': SECRET }
  }
}

/** The worker key the sealed fixtures below were made with (normally worker.key on disk). */
export const RELEASE_KEY = Buffer.from('0f1e2d3c4b5a69788796a5b4c3d2e1f000112233445566778899aabbccddeeff', 'hex')
export const RELEASE_REVISION = '5b0c2f9e-0d7a-4c4e-9b1a-6f0e3d2c1b0a'

/**
 * Tag v0.1.0 through 0.6.1, a direct PDM connection: the secret sealed with RELEASE_KEY for exactly
 * this connection. Fixed bytes, so a change to the sealed format or its associated data fails here.
 */
export function sealedRelease(): { storage: { connections: Record<string, string>[] }; secrets: Record<string, string> } {
  const connection = { id: 'default', kind: 'pdm', baseUrl: BASE_URL, tokenId: TOKEN_ID, fingerprint: PIN, revision: RELEASE_REVISION }
  return {
    storage: { connections: [connection] },
    secrets: {
      [`token-secret:default:${RELEASE_REVISION}`]: 'sealed:v2:oaKjpKWmp6ipqqustOWRPK4pucV8fiLdb6+Jv7jW9Beu6YVVvQwuG3g+ox8/9QMhfXgrjE071MG+sy7A0aZd2w=='
    }
  }
}
