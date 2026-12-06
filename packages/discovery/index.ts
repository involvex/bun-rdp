/**
 * discovery — UDP LAN peer announce / listen
 *
 * Broadcasts a small announce packet every 2s on each IPv4 NIC subnet
 * broadcast address. Peers are keyed by UDP source IP (never from payload).
 *
 * Default UDP port: 37020
 */

import { networkInterfaces } from 'node:os';
import {
  DISCOVERY_ANNOUNCE_MS,
  DISCOVERY_PEER_TTL_MS,
  DISCOVERY_PORT,
  DISCOVERY_VERSION,
  decodeAnnounce,
  encodeAnnounce,
} from './packet';

export type { AnnouncePacket } from './packet';
export {
  DISCOVERY_ANNOUNCE_MS,
  DISCOVERY_PEER_TTL_MS,
  DISCOVERY_PORT,
  DISCOVERY_VERSION,
  decodeAnnounce,
  encodeAnnounce,
} from './packet';

export interface DiscoveredPeer {
  ip: string;
  port: number;
  instanceId: string;
  hostname: string;
  lastSeen: number;
}

export interface DiscoveryConfig {
  /** TCP port this host listens on (announced to peers) */
  tcpPort: number;
  /** Stable UUID for this process */
  instanceId: string;
  /** Human-readable hostname */
  hostname: string;
  /** UDP discovery port (default 37020) */
  udpPort?: number;
}

/**
 * LAN discovery service — announce self and track peers.
 */
interface UdpSocketLike {
  setBroadcast(enabled: boolean): void;
  send(data: Uint8Array, port: number, address: string): boolean | number | undefined;
  close(): void;
}

export class LanDiscovery {
  private socket: UdpSocketLike | null = null;
  private peers = new Map<string, DiscoveredPeer>();
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private readonly udpPort: number;
  private readonly cfg: DiscoveryConfig;
  private running = false;

  constructor(cfg: DiscoveryConfig) {
    this.cfg = cfg;
    this.udpPort = cfg.udpPort ?? DISCOVERY_PORT;
  }

  /**
   * Start UDP listen + periodic announce.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const sock = (await Bun.udpSocket({
      port: this.udpPort,
      hostname: '0.0.0.0',
      socket: {
        data: (_socket, data, port, address) => {
          this._onPacket(data, address, port);
        },
      },
    })) as unknown as UdpSocketLike;
    sock.setBroadcast(true);
    this.socket = sock;

    this.announceTimer = setInterval(() => this._announce(), DISCOVERY_ANNOUNCE_MS);
    this.pruneTimer = setInterval(() => this._prune(), DISCOVERY_ANNOUNCE_MS);
    this._announce();
    console.log(`[discovery] UDP :${this.udpPort} — announcing as ${this.cfg.hostname}`);
  }

  /**
   * Snapshot of currently live peers (excludes self).
   */
  listPeers(): DiscoveredPeer[] {
    const now = Date.now();
    const out: DiscoveredPeer[] = [];
    for (const peer of this.peers.values()) {
      if (peer.instanceId === this.cfg.instanceId) continue;
      if (now - peer.lastSeen > DISCOVERY_PEER_TTL_MS) continue;
      out.push({ ...peer });
    }
    return out.sort((a, b) => a.hostname.localeCompare(b.hostname));
  }

  /**
   * Look up a peer by instance id that announced from `ip` recently.
   * Used by LAN-trust auth.
   */
  findPeer(ip: string, instanceId: string, maxAgeMs = 10_000): DiscoveredPeer | null {
    const peer = this.peers.get(ip);
    if (!peer) return null;
    if (peer.instanceId !== instanceId) return null;
    if (Date.now() - peer.lastSeen > maxAgeMs) return null;
    return peer;
  }

  /**
   * Self info for /api/self.
   */
  selfInfo(): {
    hostname: string;
    port: number;
    instanceId: string;
    addresses: string[];
  } {
    return {
      hostname: this.cfg.hostname,
      port: this.cfg.tcpPort,
      instanceId: this.cfg.instanceId,
      addresses: listLanIPv4(),
    };
  }

  /**
   * Stop announce and close the socket.
   */
  dispose(): void {
    this.running = false;
    if (this.announceTimer !== null) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.peers.clear();
  }

  private _onPacket(data: Uint8Array | Buffer, address: string, _port: number): void {
    const packet = decodeAnnounce(data instanceof Uint8Array ? data : new Uint8Array(data));
    if (!packet) return;
    // Never trust IP from payload — use UDP source
    const ip = normalizeIp(address);
    if (!ip || isSelfAddress(ip)) return;
    if (packet.instanceId === this.cfg.instanceId) return;

    this.peers.set(ip, {
      ip,
      port: packet.port,
      instanceId: packet.instanceId,
      hostname: packet.hostname,
      lastSeen: Date.now(),
    });
  }

  private _announce(): void {
    if (!this.socket) return;
    const payload = encodeAnnounce({
      version: DISCOVERY_VERSION,
      port: this.cfg.tcpPort,
      instanceId: this.cfg.instanceId,
      hostname: this.cfg.hostname,
    });
    for (const dest of listBroadcastTargets()) {
      try {
        this.socket.send(payload, this.udpPort, dest);
      } catch {
        /* NIC may be down */
      }
    }
  }

  private _prune(): void {
    const now = Date.now();
    for (const [ip, peer] of this.peers) {
      if (now - peer.lastSeen > DISCOVERY_PEER_TTL_MS) this.peers.delete(ip);
    }
  }
}

/**
 * Return IPv4 addresses on non-internal NICs.
 */
export function listLanIPv4(): string[] {
  const nets = networkInterfaces();
  const out: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const e of entries) {
      if (e.family !== 'IPv4' && (e.family as unknown) !== 4) continue;
      if (e.internal) continue;
      out.push(e.address);
    }
  }
  return out;
}

function listBroadcastTargets(): string[] {
  const nets = networkInterfaces();
  const targets = new Set<string>(['255.255.255.255']);
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const e of entries) {
      if (e.family !== 'IPv4' && (e.family as unknown) !== 4) continue;
      if (e.internal) continue;
      const bcast = ipv4Broadcast(e.address, e.netmask);
      if (bcast) targets.add(bcast);
    }
  }
  return [...targets];
}

function ipv4Broadcast(address: string, netmask: string): string | null {
  const ip = address.split('.').map(Number);
  const mask = netmask.split('.').map(Number);
  if (ip.length !== 4 || mask.length !== 4) return null;
  if (ip.some((n) => Number.isNaN(n)) || mask.some((n) => Number.isNaN(n))) return null;
  return ip.map((octet, i) => (octet | (~(mask[i] ?? 0) & 0xff)) & 0xff).join('.');
}

function normalizeIp(address: string): string {
  // Bun may return ::ffff:192.168.1.1 for IPv4-mapped
  if (address.startsWith('::ffff:')) return address.slice(7);
  return address;
}

function isSelfAddress(ip: string): boolean {
  if (ip === '127.0.0.1' || ip === '::1') return true;
  return listLanIPv4().includes(ip);
}

/**
 * True if IP is private, loopback, or link-local (LAN-trust eligible).
 */
export function isPrivateOrLoopback(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (normalized === '127.0.0.1' || normalized === '::1') return true;
  const parts = normalized.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) {
    // IPv6 unique-local / link-local
    const lower = normalized.toLowerCase();
    return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}
