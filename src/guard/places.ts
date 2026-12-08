// What the command guard knows about the estate: which names and addresses are Proxmox nodes,
// guests or servers, which guests run, and where Orca's hosts and workspaces run. Built from the
// last estate read (pure), kept small and plain JSON so the worker can store it and answer a hook
// right after a restart without reading Proxmox.
import type { ConnectionConfig, EstateSnapshot } from '../model'
import { normalizeName } from '../orca/match'

/** A node (PVE node or PBS server), a guest, or a server the plugin connects to (PDM, a direct PVE or PBS). */
export type GuardPlace = {
  kind: 'node' | 'guest' | 'server'
  /** Shown to the agent in a refusal: only letters, digits, `.`, `_` and `-`, at most 63. */
  name: string
  remote?: string
  node?: string
  vmid?: number
}

export type GuardGuest = { remote: string; node: string; vmid: number; name: string; running: boolean }

export type GuardIndex = {
  builtAt: number
  /** Lowercase address, or name without its domain, -> place. Nodes win over guests. */
  names: Record<string, GuardPlace>
  guests: GuardGuest[]
  /** Orca host key (`local`, `ssh:…`, `env:…`) -> where it runs; null: not on a known place. */
  orcaHosts: Record<string, GuardPlace | null>
  /** Orca workspace id -> the key of the Orca host it lives on. */
  workspaces: Record<string, string>
}

export const EMPTY_INDEX: GuardIndex = { builtAt: 0, names: {}, guests: [], orcaHosts: {}, workspaces: {} }

/** Names from Proxmox reach an agent's prompt in a refusal: keep them to DNS-name characters. */
export function safeName(name: unknown): string {
  return String(name ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 63)
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const isAddress = (s: string) => IPV4.test(s) || (s.includes(':') && /^[0-9a-f:]+$/i.test(s))

/** `user@host`, `[addr]:port`, `host:22`, `ssh://user@host:2222/` -> `host` (lowercase); '' when none. */
export function hostOf(target: string): string {
  let t = target.trim().toLowerCase()
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  t = t.replace(/[/?#].*$/, '')
  t = t.replace(/^.*@/, '')
  const bracket = /^\[([^\]]+)\]/.exec(t)
  if (bracket) return bracket[1]
  // One colon: host:port. More: an IPv6 address.
  if ((t.match(/:/g) ?? []).length === 1) t = t.split(':')[0]
  return t.replace(/\.$/, '')
}

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\./.test(host) || host === '0.0.0.0'
}

/** The place a name or address stands for, if the estate knows it. */
export function lookupPlace(index: GuardIndex, target: string): GuardPlace | undefined {
  const host = hostOf(target)
  if (!host) return undefined
  if (Object.prototype.hasOwnProperty.call(index.names, host)) return index.names[host]
  if (isAddress(host)) return undefined
  const short = normalizeName(host)
  return Object.prototype.hasOwnProperty.call(index.names, short) ? index.names[short] : undefined
}

/** Where an agent of this workspace runs: its Orca host's place; this machine when Orca does not say. */
export function workspacePlace(index: GuardIndex, workspaceId: string | null | undefined): GuardPlace | null {
  const hostKey = (workspaceId && index.workspaces[workspaceId]) || 'local'
  return index.orcaHosts[hostKey] ?? null
}

/** The guest with this VMID: on the node or guest's own remote first, then anywhere. */
export function findGuest(index: GuardIndex, vmid: number, near: GuardPlace | null): GuardGuest | undefined {
  const same = near?.remote ? index.guests.find((g) => g.vmid === vmid && g.remote === near.remote) : undefined
  return same ?? index.guests.find((g) => g.vmid === vmid)
}

export function guestPlace(g: GuardGuest): GuardPlace {
  return { kind: 'guest', name: g.name, remote: g.remote, node: g.node, vmid: g.vmid }
}

/** `node pve-node-1`, `guest 101 (web-1) on node pve-node-1`, `Proxmox server pdm`. */
export function placeLabel(place: GuardPlace): string {
  if (place.kind === 'node') return `node ${place.name}`
  if (place.kind === 'server') return `Proxmox server ${place.name}`
  const name = place.name ? ` (${place.name})` : ''
  return `guest ${place.vmid ?? '?'}${name}${place.node ? ` on node ${safeName(place.node)}` : ''}`
}

/** The index of an estate read; `connections` adds the servers the plugin itself talks to. */
export function buildIndex(snap: EstateSnapshot, connections: readonly Pick<ConnectionConfig, 'baseUrl' | 'name' | 'tunnel'>[], now: number): GuardIndex {
  const names: Record<string, GuardPlace> = {}
  const add = (key: string | undefined, place: GuardPlace) => {
    if (!key) return
    const k = key.trim().toLowerCase()
    if (!k || isLoopback(k)) return
    const keys = isAddress(k) ? [k] : [k, normalizeName(k)]
    for (const one of keys) if (one && !Object.prototype.hasOwnProperty.call(names, one)) names[one] = place
  }
  const nodePlaces = new Map<string, GuardPlace>()
  for (const h of snap.hosts) {
    if (!h.node) continue
    // A PBS reports its node as `localhost`: it is known by its remote's name.
    const label = h.node === 'localhost' ? h.remote : h.node
    const place: GuardPlace = { kind: 'node', name: safeName(label), remote: h.remote, node: label }
    nodePlaces.set(h.key, place)
    add(h.node, place)
    for (const a of h.addresses ?? []) add(a, place)
  }
  // A single-node remote is also known by its remote name, and by the address PDM reaches it at.
  for (const r of snap.remotes) {
    const nodes = snap.hosts.filter((h) => h.remote === r.id && h.node)
    const place = nodes.length === 1 ? nodePlaces.get(nodes[0].key) : nodes.length ? { kind: 'node' as const, name: safeName(r.id), remote: r.id } : undefined
    if (!place) continue
    if (nodes.length === 1) add(r.id, place)
    if (r.alias && nodes.length === 1) add(r.alias, place)
    if (r.nodeAddress) add(hostOf(r.nodeAddress), nodes.length === 1 ? place : nodePlaces.get(nodes[0].key)!)
  }
  const guests: GuardGuest[] = []
  for (const g of snap.guests) {
    const guest: GuardGuest = { remote: g.remote, node: g.node, vmid: g.vmid, name: safeName(g.name), running: g.status === 'running' }
    guests.push(guest)
    const place = guestPlace(guest)
    add(g.name, place)
    if (g.hostname) add(g.hostname, place)
    for (const a of g.addresses ?? []) add(a, place)
  }
  for (const c of connections) {
    let host = ''
    try {
      host = new URL(c.baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    } catch {
      host = ''
    }
    const place: GuardPlace = { kind: 'server', name: safeName(c.name || host) }
    if (host) add(host, names[host] ?? place)
    if (c.tunnel?.host) add(c.tunnel.host, names[c.tunnel.host.toLowerCase()] ?? place)
  }

  const orcaHosts: Record<string, GuardPlace | null> = {}
  const workspaces: Record<string, string> = {}
  for (const o of snap.orca?.hosts ?? []) {
    const at = o.runsOn
    let place: GuardPlace | null = null
    if (at?.kind === 'node') place = nodePlaces.get(at.key) ?? null
    if (at?.kind === 'guest') {
      const g = snap.guests.find((x) => x.key === at.key)
      if (g) place = guestPlace(guests[snap.guests.indexOf(g)])
    }
    orcaHosts[o.key] = place
    if (o.paired) orcaHosts[o.paired.key] = place
    // An SSH target's name is how `ssh <name>` reaches it.
    if (place && o.kind === 'ssh') add(o.name, place)
  }
  for (const w of snap.orca?.workspaces ?? []) if (w.worktreeId) workspaces[w.worktreeId] = w.hostKey
  return { builtAt: now, names, guests, orcaHosts, workspaces }
}
