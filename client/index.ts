import { MessageType, decodeMessage, encodeMessage } from '../packages/core-protocol';
import { CanvasRenderer } from './renderer/canvas';
import { WebCodecsDecoder, isWebCodecsSupported } from './renderer/webcodecs';
import { WebGPURenderer } from './renderer/webgpu';

// Pin IPv4 — avoids Windows resolving localhost to ::1 against an IPv4-only listener
const SERVER = process.env.SERVER ?? 'ws://127.0.0.1:9001';
const TOKEN = process.env.TOKEN ?? '';

// ── WebSocket (connect timeout + auto-reconnect) ───────────────────────────
const CONNECT_TIMEOUT_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 8_000;

let decoder: WebCodecsDecoder | null = null;
let renderer: WebGPURenderer | CanvasRenderer | null = null;
let canvas: HTMLCanvasElement | null = null;

let reconnectAttempt = 0;
let connectTimeout: ReturnType<typeof setTimeout> | null = null;

function clearConnectTimeout() {
  if (connectTimeout !== null) {
    clearTimeout(connectTimeout);
    connectTimeout = null;
  }
}

/** Abort a stalled handshake — no feedback is given while CONNECTING */
function armConnectTimeout(socket: WebSocket) {
  clearConnectTimeout();
  connectTimeout = setTimeout(() => {
    if (socket.readyState !== WebSocket.OPEN) {
      console.error('[client] Connect timeout — server unreachable');
      socket.close();
    }
  }, CONNECT_TIMEOUT_MS);
}

function scheduleReconnect() {
  const delay = Math.min(1000 * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
  reconnectAttempt++;
  console.log(`[client] Reconnecting in ${delay / 1000}s…`);
  setTimeout(() => connect(reconnectAttempt), delay);
}

function connect(attempt = 0) {
  console.log(`[client] Connecting → ${SERVER}${attempt > 0 ? ` (retry ${attempt})` : ''}`);
  const socket = new WebSocket(SERVER);
  socket.binaryType = 'arraybuffer';
  armConnectTimeout(socket);

  socket.onopen = async () => {
    clearConnectTimeout();
    console.log('[client] Connected →', SERVER);
    socket.send(encodeMessage({ type: MessageType.AUTH, token: TOKEN }));

    // Set up canvas (Node/Bun: use OffscreenCanvas or skip for headless)
    if (typeof document !== 'undefined') {
      canvas =
        (document.getElementById('remote') as HTMLCanvasElement) ??
        document.createElement('canvas');
    }

    const webCodecsOk = typeof VideoDecoder !== 'undefined' && (await isWebCodecsSupported());
    console.log('[client] WebCodecs:', webCodecsOk ? '✅' : '❌ (will use Canvas2D)');
  };

  socket.onmessage = async ({ data }) => {
    const buf = new Uint8Array(data as ArrayBuffer);
    const msg = decodeMessage(buf);

    switch (msg.type) {
      case MessageType.FRAME: {
        if (!canvas) break;

        // Lazy-init decoder + renderer on first frame (we now know dimensions)
        if (!decoder) {
          const webCodecsOk = await isWebCodecsSupported();

          if (webCodecsOk) {
            decoder = new WebCodecsDecoder({ canvas: canvas! });
            await decoder.init(msg.width, msg.height);

            // Try WebGPU renderer — fall back to Canvas 2D
            const gpu = new WebGPURenderer(canvas);
            if (await gpu.init(msg.width, msg.height)) {
              renderer = gpu;
              // Override decoder's onFrame to use WebGPU
              decoder = new WebCodecsDecoder({
                canvas: canvas!,
                onFrame: (frame) => {
                  (renderer as WebGPURenderer).renderFrame(frame);
                  frame.close();
                },
              });
              await decoder.init(msg.width, msg.height);
            } else {
              renderer = new CanvasRenderer(canvas);
            }
          } else {
            // No WebCodecs — fallback Canvas2D + raw BGRA (if server sends uncompressed)
            renderer = new CanvasRenderer(canvas);
          }
        }

        if (decoder?.isReady) {
          decoder.decode(msg.data, msg.keyframe ?? false, msg.timestamp);
        }
        break;
      }

      case MessageType.AUTH: {
        reconnectAttempt = 0;
        console.log('[client] Authenticated, session:', msg.sessionId);
        break;
      }

      case MessageType.PING:
        socket.send(encodeMessage({ type: MessageType.PING, timestamp: Date.now() }));
        break;
    }
  };

  socket.onclose = () => {
    clearConnectTimeout();
    console.log('[client] Disconnected');
    decoder?.dispose();
    decoder = null;
    renderer?.dispose?.();
    renderer = null;
    scheduleReconnect();
  };

  socket.onerror = (e) => console.error('[client] Error', e);
}

connect();
