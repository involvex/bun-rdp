import { attachInputCapture } from '../../client/input-capture';
import { isWebCodecsSupported, WebCodecsDecoder } from '../../client/renderer/webcodecs';
import { isOpusSupported, OpusPlayer } from '../../packages/audio/client';
import {
  decodeMessage,
  encodeMessage,
  MessageType,
  type StatsMessage,
} from '../../packages/core-protocol';

// ── DOM ───────────────────────────────────────────────────────────────────────
const canvas = document.getElementById('remote') as HTMLCanvasElement;
const statusEl = document.getElementById('status') as HTMLElement;
const rttEl = document.getElementById('rtt') as HTMLElement;
const fpsEl = document.getElementById('fps') as HTMLElement;
const brEl = document.getElementById('bitrate') as HTMLElement;
const cursorEl = document.getElementById('cursor') as HTMLImageElement;

// ── State ─────────────────────────────────────────────────────────────────────
let decoder: WebCodecsDecoder | null = null;
let ctx2d: CanvasRenderingContext2D | null = null;
let audioPlayer: OpusPlayer | null = null;
let lastPing = 0;
let frameCount = 0;
let fpsTimer = Date.now();
let firstFrameDrawn = false;
/** Avoid re-probing / re-logging when WebCodecs init already failed */
let decoderInitFailed = false;

function setStatus(s: string) {
  if (statusEl) statusEl.textContent = s;
}

// ── Cursor overlay ────────────────────────────────────────────────────────────
function updateCursor(
  x: number,
  y: number,
  hotX: number,
  hotY: number,
  w: number,
  h: number,
  bgra: Uint8Array
) {
  if (!cursorEl) return;
  const rgba = new Uint8ClampedArray(bgra.length);
  for (let i = 0; i < bgra.length; i += 4) {
    rgba[i] = bgra[i + 2] ?? 0;
    rgba[i + 1] = bgra[i + 1] ?? 0;
    rgba[i + 2] = bgra[i] ?? 0;
    rgba[i + 3] = bgra[i + 3] ?? 0;
  }
  const offscreen = new OffscreenCanvas(w, h);
  const ctx = offscreen.getContext('2d')!;
  ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
  offscreen.convertToBlob({ type: 'image/png' }).then((blob) => {
    const url = URL.createObjectURL(blob);
    if (cursorEl.src) URL.revokeObjectURL(cursorEl.src);
    cursorEl.src = url;
    cursorEl.style.cssText = `position:fixed;left:${x - hotX}px;top:${y - hotY}px;pointer-events:none;z-index:999;width:${w}px;height:${h}px`;
  });
}

// ── Clipboard sync ────────────────────────────────────────────────────────────
document.addEventListener('paste', async (e) => {
  const text = e.clipboardData?.getData('text/plain');
  if (text && ws?.readyState === WebSocket.OPEN) {
    ws.send(
      encodeMessage({
        type: MessageType.CLIPBOARD,
        format: 'text',
        data: text,
      })
    );
  }
});

// ── WebSocket (with connect timeout + auto-reconnect) ────────────────────────
const params = new URLSearchParams(location.search);
const SERVER = params.get('server') ?? `ws://${location.host}/ws`;
const TOKEN = params.get('token') ?? '';
const CONNECT_TIMEOUT_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 8_000;

const IS_DEV = import.meta.env?.DEV ?? false;

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let connectTimeout: ReturnType<typeof setTimeout> | null = null;

attachInputCapture(canvas, (data) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(data);
});

function clearTimers() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (connectTimeout !== null) {
    clearTimeout(connectTimeout);
    connectTimeout = null;
  }
}

function armConnectTimeout(socket: WebSocket) {
  clearTimers();
  connectTimeout = setTimeout(() => {
    if (socket.readyState !== WebSocket.OPEN) socket.close();
  }, CONNECT_TIMEOUT_MS);
}

function scheduleReconnect() {
  // Dev still backs off — hammering the proxy trips rate limits / fills logs
  const delay = Math.min(1000 * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
  reconnectAttempt++;
  setStatus(`Disconnected ❌ — retrying in ${(delay / 1000).toFixed(1)}s`);
  setTimeout(() => connect(reconnectAttempt), delay);
}

function connect(attempt = 0) {
  setStatus(attempt === 0 ? 'Connecting…' : `Reconnecting (${attempt + 1})…`);
  firstFrameDrawn = false;
  decoderInitFailed = false;
  const socket = new WebSocket(SERVER);
  ws = socket;
  socket.binaryType = 'arraybuffer';
  armConnectTimeout(socket);

  socket.onopen = async () => {
    if (connectTimeout !== null) {
      clearTimeout(connectTimeout);
      connectTimeout = null;
    }
    setStatus('Authenticating…');
    socket.send(encodeMessage({ type: MessageType.AUTH, token: TOKEN }));

    if (audioPlayer === null && (await isOpusSupported())) {
      audioPlayer = new OpusPlayer();
      await audioPlayer.init();
    }
    await audioPlayer?.resume();

    pingTimer = setInterval(() => {
      lastPing = Date.now();
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(encodeMessage({ type: MessageType.PING, timestamp: lastPing }));
      }
    }, 2000);
  };

  socket.onclose = (e) => {
    clearTimers();
    if (IS_DEV && e.code === 1006) {
      setStatus('Disconnected (server restart?)');
    } else {
      setStatus(`Disconnected (code: ${e.code})`);
    }
    decoder?.dispose();
    decoder = null;
    ctx2d = null;
    scheduleReconnect();
  };
  socket.onerror = () => {
    if (!IS_DEV) setStatus('Error ❌');
  };

  socket.onmessage = async ({ data }) => {
    const msg = decodeMessage(new Uint8Array(data as ArrayBuffer));

    switch (msg.type) {
      case MessageType.FRAME: {
        frameCount++;
        if (Date.now() - fpsTimer >= 1000) {
          if (fpsEl) fpsEl.textContent = `${frameCount} fps`;
          frameCount = 0;
          fpsTimer = Date.now();
        }

        if (!decoder) {
          if (decoderInitFailed) break;

          setStatus('Init decoder…');
          console.log('[web-ui] First frame received:', {
            width: msg.width,
            height: msg.height,
            keyframe: msg.keyframe,
            dataSize: msg.data.length,
          });

          const webCodecsOk = await isWebCodecsSupported();
          if (!webCodecsOk) {
            decoderInitFailed = true;
            setStatus('WebCodecs unsupported ❌');
            console.error('[web-ui] WebCodecs H.264 not supported in this browser');
            break;
          }

          // Canvas2D only — do not mix with WebGPU on the same canvas
          ctx2d = canvas.getContext('2d');
          if (!ctx2d) {
            setStatus('Canvas2D unavailable ❌');
            break;
          }
          canvas.width = msg.width;
          canvas.height = msg.height;

          decoder = new WebCodecsDecoder({
            canvas,
            onFrame: (frame) => {
              try {
                ctx2d?.drawImage(frame, 0, 0);
                if (!firstFrameDrawn) {
                  firstFrameDrawn = true;
                  setStatus('Streaming ✅');
                  console.log(
                    '[web-ui] First frame drawn:',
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
              console.error('[web-ui] Decoder error:', e);
              // Transient Edge configure rejects are retried on the next IDR
              if (!firstFrameDrawn) {
                setStatus('Decoder recovering…');
              } else {
                setStatus('Decoder error ❌');
              }
            },
          });
          await decoder.init(msg.width, msg.height);
          setStatus('Waiting for decode…');
        }

        // Decoder ignores non-IDR until configured (server keyframe flag can lie)
        await decoder?.decode(msg.data, msg.keyframe, msg.timestamp);
        break;
      }

      case MessageType.AUDIO: {
        audioPlayer?.decode(msg.data, msg.timestamp);
        break;
      }

      case MessageType.CURSOR: {
        updateCursor(msg.x, msg.y, msg.hotX, msg.hotY, msg.width, msg.height, msg.data);
        break;
      }

      case MessageType.CLIPBOARD: {
        if (msg.format === 'text') {
          navigator.clipboard?.writeText(msg.data).catch(() => {});
        }
        break;
      }

      case MessageType.PING: {
        const rtt = Date.now() - lastPing;
        if (rttEl) rttEl.textContent = `${rtt} ms`;
        break;
      }

      case MessageType.AUTH: {
        reconnectAttempt = 0;
        if (!firstFrameDrawn) setStatus('Connected — waiting for video…');
        break;
      }

      case MessageType.STATS: {
        const s = msg as unknown as StatsMessage;
        if (brEl) brEl.textContent = `${(s.bitrate / 1000).toFixed(0)} kbps`;
        if (fpsEl) fpsEl.textContent = `${s.fps} fps`;
        if (rttEl) rttEl.textContent = `${s.rttMs} ms`;
        break;
      }
    }
  };
}

connect();
