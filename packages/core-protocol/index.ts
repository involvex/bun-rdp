// Core Protocol — Message Types & Binary Encoding

export const MessageType = {
  FRAME: 0x01,
  INPUT: 0x02,
  CURSOR: 0x03,
  CLIPBOARD: 0x04,
  PING: 0x05,
  AUTH: 0x06,
  AUDIO: 0x07,
  STATS: 0x08,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

export interface FrameMessage {
  type: typeof MessageType.FRAME;
  timestamp: number;
  width: number;
  height: number;
  keyframe: boolean;
  /** Dirty rects encoded in this frame (null = full frame) */
  rects?: Array<{ x: number; y: number; w: number; h: number }>;
  data: Uint8Array; // H.264 Annex-B
}

export interface InputMessage {
  type: typeof MessageType.INPUT;
  inputType: 'mouse' | 'keyboard' | 'wheel';
  x?: number;
  y?: number;
  button?: number;
  delta?: number; // wheel delta
  keyCode?: number;
  keyDown?: boolean;
  flags?: number;
}

export interface CursorMessage {
  type: typeof MessageType.CURSOR;
  x: number;
  y: number;
  hotX: number;
  hotY: number;
  width: number;
  height: number;
  data: Uint8Array; // BGRA cursor bitmap
}

export interface ClipboardMessage {
  type: typeof MessageType.CLIPBOARD;
  format: 'text' | 'html' | 'image/png';
  data: string;
}

export interface AudioMessage {
  type: typeof MessageType.AUDIO;
  timestamp: number;
  data: Uint8Array; // Opus packet
}

export interface PingMessage {
  type: typeof MessageType.PING;
  timestamp: number;
}

export interface AuthMessage {
  type: typeof MessageType.AUTH;
  token: string;
  sessionId?: string;
}

export interface StatsMessage {
  type: typeof MessageType.STATS;
  fps: number;
  bitrate: number; // bits/s
  rttMs: number;
  dirtyRatio: number; // 0.0–1.0
}

export type RdpMessage =
  | FrameMessage
  | InputMessage
  | CursorMessage
  | ClipboardMessage
  | AudioMessage
  | PingMessage
  | AuthMessage
  | StatsMessage;

/**
 * Base64-encode bytes without spreading into `String.fromCharCode(...data)`,
 * which throws on large keyframes (call-stack / arg-limit).
 */
export function base64Encode(data: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(data).toString('base64');
  }
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < data.length; i += CHUNK) {
    const slice = data.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Base64-decode into a Uint8Array (chunk-safe). */
export function base64Decode(str: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(str, 'base64'));
  }
  const binary = atob(str);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function prepareMessageForEncode(msg: RdpMessage): RdpMessage {
  if (msg.type === MessageType.FRAME) {
    return { ...msg, data: base64Encode(msg.data) as unknown as Uint8Array };
  }
  if (msg.type === MessageType.AUDIO) {
    return { ...msg, data: base64Encode(msg.data) as unknown as Uint8Array };
  }
  return msg;
}

function restoreMessageAfterDecode(msg: RdpMessage): RdpMessage {
  if (msg.type === MessageType.FRAME && typeof msg.data === 'string') {
    return { ...msg, data: base64Decode(msg.data) };
  }
  if (msg.type === MessageType.AUDIO && typeof msg.data === 'string') {
    return { ...msg, data: base64Decode(msg.data) };
  }
  return msg;
}

export function encodeMessage(msg: RdpMessage): Uint8Array {
  const prepared = prepareMessageForEncode(msg);
  const body = new TextEncoder().encode(JSON.stringify(prepared));
  const buf = new Uint8Array(4 + body.byteLength);
  new DataView(buf.buffer).setUint32(0, body.byteLength, false);
  buf.set(body, 4);
  return buf;
}

export function decodeMessage(buf: Uint8Array): RdpMessage {
  const parsed = JSON.parse(new TextDecoder().decode(buf.slice(4))) as RdpMessage;
  return restoreMessageAfterDecode(parsed);
}
