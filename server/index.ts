import { hostname as osHostname } from 'node:os';
import { AdaptiveBitrateController } from '../packages/adaptive-bitrate';
import { WASAPILoopback } from '../packages/audio';
import { issueOneTimeToken, issueToken, newSessionId, verifyToken } from '../packages/auth';
import { ClipboardMonitor } from '../packages/clipboard';
import { MessageType, type RdpMessage } from '../packages/core-protocol';
import { CursorCapture } from '../packages/cursor';
import { DISCOVERY_PORT, isPrivateOrLoopback, LanDiscovery } from '../packages/discovery';
import { H264Encoder } from '../packages/encoder';
import { ensureFirewallRules } from '../packages/firewall';
import { sendKeyboardInput, sendMouseMove, sendMouseWheel } from '../packages/input';
import { ScreenCapture } from '../packages/screen-capture';
import { DirtyRectTracker } from '../packages/screen-capture/dirty-rect';
import { loadTlsConfig } from '../packages/tls';
import { WsTransport } from '../packages/transport';
import { log } from '../packages/utils';
import { openLobby } from '../packages/webview';
import { TrayIcon } from '../scripts/tray';
import { checkForUpdates } from '../scripts/updater';
import { serveEmbedded } from './embedded-assets';

const PORT = Number(process.env.PORT ?? 9001);
const FPS = Number(process.env.FPS ?? 30);
const BITRATE = Number(process.env.BITRATE ?? 2_000_000);
const AUDIO = process.env.AUDIO !== 'false';
const TRAY = process.env.BUN_RDP_TRAY !== 'false';
const HEADLESS = process.env.BUN_RDP_HEADLESS === 'true' || process.argv.includes('--headless');
const NO_AUTH = process.env.BUN_RDP_NO_AUTH === 'true' || process.env.BUN_RDP_NO_AUTH === '1';
const LAN_TRUST = process.env.BUN_RDP_LAN_TRUST !== 'false';
const HOST = process.env.HOST ?? process.env.BUN_RDP_HOST ?? '0.0.0.0';
const INSTANCE_ID = crypto.randomUUID();
const MACHINE_NAME = process.env.BUN_RDP_HOSTNAME ?? (osHostname() || 'bun-rdp');

// Interactive LAN mode: plain ws:// so the lobby can open remote peers without cert errors
if (!HEADLESS && process.env.BUN_RDP_TLS === undefined) {
  process.env.BUN_RDP_TLS = 'off';
}

// ── CLI flags ─────────────────────────────────────────────────────────────────
if (process.argv.includes('--gen-secret')) {
  const { randomBytes } = await import('node:crypto');
  console.log(randomBytes(32).toString('hex'));
  process.exit(0);
}

async function main() {
  // ── Auto-updater (non-blocking) ───────────────────────────────────────────
  checkForUpdates().catch(() => {});

  // ── Firewall (best-effort) ────────────────────────────────────────────────
  ensureFirewallRules(PORT, Number(process.env.BUN_RDP_DISCOVERY_PORT ?? DISCOVERY_PORT)).catch(
    () => {}
  );

  // ── TLS ───────────────────────────────────────────────────────────────────
  const tlsCfg = await loadTlsConfig();
  const tls = tlsCfg ? { cert: tlsCfg.cert, key: tlsCfg.key } : undefined;
  const httpProto = tls ? 'https' : 'http';
  const wsProto = tls ? 'wss' : 'ws';
  const lobbyUrl = `${httpProto}://127.0.0.1:${PORT}/`;

  // ── Screen capture ────────────────────────────────────────────────────────
  log.info('server', 'Initializing screen capture…');
  const capture = new ScreenCapture();
  const backend = capture.init();
  log.info('server', `Capture: ${backend}`);
  const { width, height } = capture.dimensions;

  // ── Encoder + ABR ─────────────────────────────────────────────────────────
  log.info('server', 'Initializing H.264 encoder…');
  const encoder = new H264Encoder({
    width,
    height,
    fps: FPS,
    bitrate: BITRATE,
  });
  await encoder.init();

  const abr = new AdaptiveBitrateController({
    initialBitrate: BITRATE,
    onBitrateChange: (br) => log.info('abr', `→ ${(br / 1000).toFixed(0)} kbps`),
  });

  // ── Discovery ─────────────────────────────────────────────────────────────
  const discovery = new LanDiscovery({
    tcpPort: PORT,
    instanceId: INSTANCE_ID,
    hostname: MACHINE_NAME,
    udpPort: Number(process.env.BUN_RDP_DISCOVERY_PORT ?? DISCOVERY_PORT),
  });

  // ── Transport ─────────────────────────────────────────────────────────────
  const transport = new WsTransport(PORT, tls, HOST === '127.0.0.1' ? '0.0.0.0' : HOST);
  transport.setHttpHandlers({
    getPeers: () => discovery.listPeers(),
    getSelf: () => discovery.selfInfo(),
    serveStatic: serveEmbedded,
  });
  const audit = transport.audit;
  const dirtyTracker = new DirtyRectTracker(width, height);

  const pings = new Map<string, number>();
  const clientIPs = new Map<string, string>();
  const pendingKeyframeClients = new Set<string>();
  let trayIcon: TrayIcon | null = null;

  transport.on('connect', (id, ip) => {
    pings.set(id, 0);
    clientIPs.set(id, ip);
  });
  transport.on('disconnect', (id, _ip) => {
    pings.delete(id);
    clientIPs.delete(id);
    pendingKeyframeClients.delete(id);
  });

  transport.on('message', (clientId: string, msg: RdpMessage) => {
    const ip = clientIPs.get(clientId) ?? '?';
    switch (msg.type) {
      case MessageType.AUTH: {
        const accepted = tryAuthenticate(clientId, msg.token, ip);
        if (accepted) {
          encoder.requestKeyframe();
          pendingKeyframeClients.add(clientId);
          log.info('server', `Client ${clientId} authenticated — keyframe requested`);
          trayIcon?.notify('bun-rdp', `New session from ${ip}`);
        } else {
          audit.authFail(ip, clientId);
          transport.recordAuthFail(ip, clientId);
        }
        break;
      }
      case MessageType.INPUT:
        if (msg.inputType === 'mouse') sendMouseMove(msg.x ?? 0, msg.y ?? 0);
        if (msg.inputType === 'keyboard') sendKeyboardInput(msg.keyCode ?? 0, msg.keyDown ?? false);
        if (msg.inputType === 'wheel') sendMouseWheel(msg.delta ?? 0);
        break;
      case MessageType.PING: {
        const sentAt = pings.get(clientId) ?? 0;
        abr.addSample(sentAt > 0 ? Date.now() - sentAt : Date.now() - msg.timestamp);
        transport.send(clientId, {
          type: MessageType.PING,
          timestamp: Date.now(),
        });
        break;
      }
      case MessageType.CLIPBOARD:
        audit.clipboardIn(clientId, msg.format);
        clipboard.setClipboard({
          format: msg.format as 'text' | 'html' | 'image/png',
          data: msg.data,
        });
        break;
    }
  });

  function tryAuthenticate(clientId: string, token: string, ip: string): boolean {
    if (NO_AUTH) {
      const sid = newSessionId();
      transport.setAuthenticated(clientId, sid);
      audit.authOk(ip, clientId, sid);
      transport.send(clientId, {
        type: MessageType.AUTH,
        token: issueToken(sid),
        sessionId: sid,
      } as unknown as RdpMessage);
      return true;
    }

    // LAN trust: token = lan:<instanceId> from a discovered private peer
    if (LAN_TRUST && token.startsWith('lan:')) {
      const peerId = token.slice(4);
      const normalized = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
      if (isPrivateOrLoopback(normalized) && discovery.findPeer(normalized, peerId, 10_000)) {
        const sid = newSessionId();
        transport.setAuthenticated(clientId, sid);
        audit.authOk(ip, clientId, sid);
        transport.send(clientId, {
          type: MessageType.AUTH,
          token: issueToken(sid),
          sessionId: sid,
        } as unknown as RdpMessage);
        log.info('server', `LAN trust accepted peer ${peerId} from ${normalized}`);
        return true;
      }
    }

    const result = verifyToken(token);
    if (result) {
      transport.setAuthenticated(clientId, result.sessionId);
      audit.authOk(ip, clientId, result.sessionId);
      transport.send(clientId, {
        type: MessageType.AUTH,
        token: issueToken(result.sessionId),
        sessionId: result.sessionId,
      } as unknown as RdpMessage);
      return true;
    }
    return false;
  }

  try {
    transport.start();
  } catch (e) {
    console.error(
      `[server] Failed to bind port ${PORT}: ${e instanceof Error ? e.message : e}. Another bun-rdp instance is likely running — stop it or set PORT.`
    );
    process.exit(1);
  }

  try {
    await discovery.start();
  } catch (e) {
    log.warn('discovery', `UDP announce unavailable: ${e}`);
  }

  // ── Clipboard + Cursor ────────────────────────────────────────────────────
  const clipboard = new ClipboardMonitor((payload) =>
    transport.broadcast({
      type: MessageType.CLIPBOARD,
      format: payload.format,
      data: payload.data,
    })
  );
  clipboard.start();
  const cursorCap = new CursorCapture();

  // ── Audio ─────────────────────────────────────────────────────────────────
  if (AUDIO) {
    try {
      const audio = new WASAPILoopback({
        bitrate: 96_000,
        onPacket: (packet, ts) =>
          transport.broadcast({
            type: MessageType.AUDIO,
            timestamp: ts,
            data: packet,
          }),
      });
      await audio.init();
      audio.start();
    } catch (e) {
      log.warn('audio', `WASAPI unavailable: ${e}`);
    }
  }

  // ── Share link helpers ────────────────────────────────────────────────────
  const lanAddresses = discovery.selfInfo().addresses;
  const shareHost = lanAddresses[0] ?? '127.0.0.1';
  const makeShareLink = () => {
    const sid = newSessionId();
    const token = issueOneTimeToken(sid);
    return `${wsProto}://${shareHost}:${PORT}/ws?token=${token}`;
  };

  // ── System tray ───────────────────────────────────────────────────────────
  if (TRAY && !HEADLESS) {
    const shareLink = makeShareLink();
    try {
      trayIcon = new TrayIcon({
        port: PORT,
        lobbyUrl,
        getConnCount: () => transport.connectedCount,
        getShareLink: () => shareLink,
        onStop: () => {
          log.info('server', 'Stopping via tray…');
          discovery.dispose();
          process.exit(0);
        },
      });
      trayIcon.init();
    } catch (e) {
      log.warn('tray', `System tray unavailable: ${e}`);
      trayIcon = null;
    }
  }

  // ── Lobby window (interactive) ────────────────────────────────────────────
  if (!HEADLESS) {
    try {
      openLobby({ url: lobbyUrl });
    } catch (e) {
      log.warn('webview', `Lobby window unavailable: ${e}`);
      console.log(`[server] Open lobby: ${lobbyUrl}`);
    }
  }

  // ── One-time token CLI ────────────────────────────────────────────────────
  if (process.env.BUN_RDP_PRINT_TOKEN) {
    console.log(`\n🔗 Share: ${makeShareLink()}\n`);
  }

  // ── Capture + encode loop ─────────────────────────────────────────────────
  let frameCount = 0;
  let skipCount = 0;
  const interval = Math.floor(1000 / FPS);

  setInterval(() => {
    if (transport.authenticatedCount === 0) {
      skipCount++;
      return;
    }

    const frame = capture.captureFrame(interval);
    if (!frame) {
      skipCount++;
      return;
    }

    const dirty = backend === 'dxgi' ? dirtyTracker.query() : null;
    const isFullFrame = !dirty || dirty.fullFrame;
    if (dirty && dirty.dirtyRects.length === 0 && !dirty.fullFrame) {
      skipCount++;
      return;
    }

    const encoded = encoder.encodeFrame(frame.data);
    if (!encoded) {
      skipCount++;
      return;
    }

    if (frameCount < 5 || encoded.keyframe || frameCount % FPS === 0) {
      console.log(
        `[server] frame ${frameCount} keyframe=${encoded.keyframe} capture=${frame.data.length} encoded=${encoded.data.length}`
      );
    }

    transport.broadcast({
      type: MessageType.FRAME,
      timestamp: Date.now(),
      width,
      height,
      keyframe: encoded.keyframe,
      rects: isFullFrame ? undefined : dirty?.dirtyRects,
      data: encoded.data,
    });
    if (encoded.keyframe) pendingKeyframeClients.clear();

    const cursorMsg = cursorCap.poll();
    if (cursorMsg) transport.broadcast(cursorMsg);

    frameCount++;
    if (frameCount % (FPS * 30) === 0) {
      const s = abr.stats();
      log.info(
        'server',
        `frames=${frameCount} skip=${skipCount} rtt=${s.avgRtt}ms br=${(s.bitrate / 1000).toFixed(0)}kbps`
      );
    }
  }, interval);

  log.info(
    'server',
    `bun-rdp ready — ${lobbyUrl}  ${width}x${height}@${FPS}fps  peers via UDP :${process.env.BUN_RDP_DISCOVERY_PORT ?? DISCOVERY_PORT}`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
