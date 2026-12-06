/**
 * LAN discovery packet encode/decode
 *
 * Wire format (little-endian):
 *   magic[4]     "BRDP"
 *   version[u8]  1
 *   port[u16]    TCP listen port
 *   instanceId[16] UUID bytes
 *   hostnameLen[u8]
 *   hostname[hostnameLen] UTF-8
 *
 * Peer IP is taken from the UDP source address — never trusted from the payload.
 */

export const DISCOVERY_MAGIC = new TextEncoder().encode('BRDP');
export const DISCOVERY_VERSION = 1;
export const DISCOVERY_PORT = 37_020;
export const DISCOVERY_ANNOUNCE_MS = 2_000;
export const DISCOVERY_PEER_TTL_MS = 6_000;

export interface AnnouncePacket {
  version: number;
  port: number;
  instanceId: string;
  hostname: string;
}

/**
 * Encode a discovery announce packet.
 */
export function encodeAnnounce(packet: AnnouncePacket): Uint8Array {
  const hostnameBytes = new TextEncoder().encode(packet.hostname.slice(0, 255));
  const idBytes = uuidToBytes(packet.instanceId);
  const buf = new Uint8Array(4 + 1 + 2 + 16 + 1 + hostnameBytes.length);
  let o = 0;
  buf.set(DISCOVERY_MAGIC, o);
  o += 4;
  buf[o++] = packet.version & 0xff;
  buf[o++] = packet.port & 0xff;
  buf[o++] = (packet.port >> 8) & 0xff;
  buf.set(idBytes, o);
  o += 16;
  buf[o++] = hostnameBytes.length;
  buf.set(hostnameBytes, o);
  return buf;
}

/**
 * Decode a discovery announce packet. Returns null if invalid.
 */
export function decodeAnnounce(data: Uint8Array): AnnouncePacket | null {
  if (data.length < 4 + 1 + 2 + 16 + 1) return null;
  for (let i = 0; i < 4; i++) {
    if (data[i] !== DISCOVERY_MAGIC[i]) return null;
  }
  let o = 4;
  const version = data[o++] ?? 0;
  if (version !== DISCOVERY_VERSION) return null;
  const port = (data[o++] ?? 0) | ((data[o++] ?? 0) << 8);
  if (port < 1 || port > 65535) return null;
  const idBytes = data.subarray(o, o + 16);
  o += 16;
  const hostnameLen = data[o++] ?? 0;
  if (o + hostnameLen > data.length) return null;
  const hostname = new TextDecoder().decode(data.subarray(o, o + hostnameLen));
  if (!hostname) return null;
  return {
    version,
    port,
    instanceId: bytesToUuid(idBytes),
    hostname,
  };
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (hex.length !== 32) throw new Error(`Invalid UUID: ${uuid}`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex: string[] = [];
  for (let i = 0; i < 16; i++) {
    hex.push((bytes[i] ?? 0).toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}
