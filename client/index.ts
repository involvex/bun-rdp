import { decodeMessage, encodeMessage, MessageType } from '../packages/core-protocol';
import { isWebCodecsSupported, WebCodecsDecoder } from './renderer/webcodecs';

// Pin IPv4 — avoids Windows resolving localhost to ::1 against an IPv4-only listener
const SERVER = process.env.SERVER ?? 'ws://127.0.0.1:9001/ws';
const TOKEN = process.env.TOKEN ?? '';

const IS_DEV = import.meta.env?.DEV ?? process.env.NODE_ENV === 'development';

const CONNECT_TIMEOUT_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 8_000;

let decoder: WebCodecsDecoder | null = null;
let canvas: HTMLCanvasElement | null = null;
let ctx2d: CanvasRenderingContext2D | null = null;
let firstFrameDrawn = false;

let reconnectAttempt = 0;
let connectTimeout: ReturnType<typeof setTimeout> | null = null;

function clearConnectTimeout() {
  if (connectTimeout !== null) {
    clearTimeout(connectTimeout);
    connectTimeout = null;
  }
}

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
  const delay = IS_DEV ? 1000 : Math.min(1000 * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);

  if (!IS_DEV) reconnectAttempt++;
  console.log(`[client] Reconnecting in ${delay / 1000}s…`);
  setTimeout(() => connect(IS_DEV ? 0 : reconnectAttempt), delay);
}

function connect(attempt = 0) {
  console.log(`[client] Connecting → ${SERVER}${attempt > 0 ? ` (retry ${attempt})` : ''}`);
  firstFrameDrawn = false;
  const socket = new WebSocket(SERVER);
  socket.binaryType = 'arraybuffer';
  armConnectTimeout(socket);

  socket.onopen = async () => {
    clearConnectTimeout();
    console.log('[client] Connected →', SERVER);
    socket.send(encodeMessage({ type: MessageType.AUTH, token: TOKEN }));

    if (typeof document !== 'undefined') {
      canvas =
        (document.getElementById('remote') as HTMLCanvasElement) ??
        document.createElement('canvas');
    }

    const webCodecsOk = typeof VideoDecoder !== 'undefined' && (await isWebCodecsSupported());
    console.log('[client] WebCodecs:', webCodecsOk ? '✅' : '❌');
  };

  socket.onmessage = async ({ data }) => {
    const buf = new Uint8Array(data as ArrayBuffer);
    const msg = decodeMessage(buf);

    switch (msg.type) {
      case MessageType.FRAME: {
        console.log('[client] FRAME received:', {
          width: msg.width,
          height: msg.height,
          keyframe: msg.keyframe,
          dataSize: msg.data?.length ?? 0,
        });
        if (!canvas) break;

        if (!decoder) {
          const webCodecsOk = await isWebCodecsSupported();
          console.log('[client] First frame received:', {
            width: msg.width,
            height: msg.height,
            keyframe: msg.keyframe ?? false,
            dataSize: msg.data.length,
          });

          if (!webCodecsOk) {
            console.error('[client] WebCodecs unsupported');
            break;
          }

          ctx2d = canvas.getContext('2d');
          canvas.width = msg.width;
          canvas.height = msg.height;

          decoder = new WebCodecsDecoder({
            canvas,
            onFrame: (frame) => {
              try {
                ctx2d?.drawImage(frame, 0, 0);
                if (!firstFrameDrawn) {
                  firstFrameDrawn = true;
                  console.log(
                    '[client] First frame drawn:',
                    frame.displayWidth,
                    'x',
                    frame.displayHeight
                  );
                }
              } finally {
                frame.close();
              }
            },
            onError: (e) => {
              console.error('[client] Decoder error:', e);
            },
          });
          await decoder.init(msg.width, msg.height);
          console.log('[client] Decoder initialized, ready:', decoder?.isReady);
        }

        if (!msg.keyframe && !firstFrameDrawn) break;

        if (decoder?.isReady) {
          console.log('[client] Decoding frame:', {
            keyframe: msg.keyframe ?? false,
            dataSize: msg.data.length,
            decoderReady: decoder.isReady,
          });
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

  socket.onclose = (e) => {
    clearConnectTimeout();
    if (IS_DEV && e.code === 1006) {
      console.log('[client] Disconnected (server restart?)');
    } else {
      console.log('[client] Disconnected', e.code, e.reason);
    }
    decoder?.dispose();
    decoder = null;
    ctx2d = null;
    scheduleReconnect();
  };

  socket.onerror = (e) => {
    if (!IS_DEV) console.error('[client] Error', e);
  };
}

connect();
