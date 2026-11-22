/**
 * H.264 decoder for the browser using the WebCodecs API.
 *
 * WebCodecs is available in Chrome 94+, Edge 94+, and Chrome Android 108+.
 * Falls back gracefully with isSupported() check.
 *
 * Ref: https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder
 *
 * Flow:
 *   Uint8Array (Annex-B from server)
 *     → AVCC + avcC description
 *     → EncodedVideoChunk
 *     → VideoDecoder  (avc1.* from SPS)
 *     → VideoFrame
 *     → drawImage() on Canvas2D
 *
 * Note: `VideoDecoder.configure()` does not throw on Edge for bad configs —
 * failures arrive later via the error callback. Always probe with
 * `isConfigSupported({ …, description })` and wait for settle before decoding.
 */

import { annexBHasIdr, annexBToAvcc, extractAvcCFromAnnexB } from './h264-bitstream';

// ─── Support check ────────────────────────────────────────────────────────────

/** H.264 Baseline (≤720p) — avc1.42E01E */
export const H264_CODEC_BASELINE = 'avc1.42E01E';
/** H.264 Main Level 4.0 (1080p inbox MFT) — avc1.4D4028 */
export const H264_CODEC_MAIN = 'avc1.4D4028';
/** H.264 High Level 4.0 — avc1.640028 */
export const H264_CODEC_HIGH = 'avc1.640028';
/** Preferred fallback codec string */
export const H264_CODEC = H264_CODEC_MAIN;

const ACCEL_HW_FIRST: HardwareAcceleration[] = [
  'prefer-hardware',
  'no-preference',
  'prefer-software',
];
const ACCEL_SW_FIRST: HardwareAcceleration[] = [
  'prefer-software',
  'no-preference',
  'prefer-hardware',
];

/**
 * Check if the browser supports H.264 decoding via WebCodecs.
 * Call this before creating a WebCodecsDecoder instance.
 *
 * Edge often returns `supported: false` for `prefer-hardware` alone
 * (even when software decode works); Chrome is more permissive.
 */
export async function isWebCodecsSupported(): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined') return false;
  const codecs = [H264_CODEC_MAIN, H264_CODEC_HIGH, H264_CODEC_BASELINE];
  for (const codec of codecs) {
    for (const hardwareAcceleration of ACCEL_HW_FIRST) {
      try {
        const { supported } = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration,
        });
        if (supported) return true;
      } catch {
        /* try next */
      }
    }
  }
  return false;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DecoderConfig {
  /** Canvas element to render decoded frames onto (Canvas2D path) */
  canvas: HTMLCanvasElement;
  /**
   * Called on every decoded frame.
   * The decoder does NOT close the frame when this is set — the caller must close it.
   */
  onFrame?: (frame: VideoFrame) => void;
  /** Called on decode errors */
  onError?: (e: Error) => void;
  /** Prefer hardware decoding (default: true) */
  hwAccel?: boolean;
  /** Optimise for low latency (default: true) */
  latencyMode?: 'realtime' | 'quality';
}

// ─── Decoder class ────────────────────────────────────────────────────────────

export class WebCodecsDecoder {
  private decoder: VideoDecoder | null = null;
  private canvas: HTMLCanvasElement;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private cfg: DecoderConfig;
  private configured = false;
  /** Suppress user-facing errors while probing configure fallbacks */
  private configuring = false;
  private width = 0;
  private height = 0;

  /** Number of frames decoded successfully */
  framesDecoded = 0;
  /** Number of decode errors */
  errors = 0;

  constructor(cfg: DecoderConfig) {
    this.cfg = cfg;
    this.canvas = cfg.canvas;
    // Only acquire 2D context when we will draw ourselves (no custom onFrame)
    if (!cfg.onFrame) {
      this.ctx2d = cfg.canvas.getContext('2d');
    }
  }

  // ── Init ──────────────────────────────────────────────────────────────────

  /**
   * Prepare canvas size and allocate the VideoDecoder.
   * Actual `configure()` waits for the first keyframe so we can build avcC.
   */
  async init(width: number, height: number): Promise<void> {
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this.configured = false;
    this.decoder = this._newDecoder();
  }

  private _newDecoder(): VideoDecoder {
    return new VideoDecoder({
      output: (frame) => this._onFrame(frame),
      error: (e) => this._onError(e),
    });
  }

  /**
   * Configure from the first Annex-B keyframe (extracts SPS/PPS → avcC).
   * Safe to call more than once; no-ops after the first success.
   */
  async ensureConfigured(annexBKeyframe: Uint8Array): Promise<boolean> {
    if (this.configured && this.decoder?.state === 'configured') return true;

    const avc = extractAvcCFromAnnexB(annexBKeyframe);
    if (!avc) {
      console.warn('[decoder] Keyframe missing SPS/PPS — cannot build avcC');
      return false;
    }
    const accelOrder = (this.cfg.hwAccel ?? true) ? ACCEL_HW_FIRST : ACCEL_SW_FIRST;
    const candidates = [avc.codec, H264_CODEC_MAIN, H264_CODEC_HIGH, H264_CODEC_BASELINE];

    this.configuring = true;
    try {
      for (const codec of candidates) {
        for (const hardwareAcceleration of accelOrder) {
          // Edge rejects some size+description combos — try with and without coded size
          for (const withSize of [true, false]) {
            const config: VideoDecoderConfig = {
              codec,
              description: avc.description,
              hardwareAcceleration,
              optimizeForLatency: (this.cfg.latencyMode ?? 'realtime') === 'realtime',
            };
            if (withSize && this.width > 0 && this.height > 0) {
              config.codedWidth = this.width;
              config.codedHeight = this.height;
            }

            const ok = await this._tryConfigure(config);
            if (ok) {
              console.log(
                `[decoder] WebCodecs H.264 ready — ${this.width}x${this.height} ${codec} (${hardwareAcceleration}${withSize ? '' : ', no size'})`
              );
              this.configured = true;
              return true;
            }
          }
        }
      }
    } finally {
      this.configuring = false;
    }

    console.error('[decoder] No H.264 codec configuration accepted');
    return false;
  }

  /**
   * Probe isConfigSupported (with description), configure, then wait briefly
   * so Edge can reject via the error callback before we claim success.
   */
  private async _tryConfigure(config: VideoDecoderConfig): Promise<boolean> {
    try {
      const { supported } = await VideoDecoder.isConfigSupported(config);
      if (!supported) return false;
    } catch {
      return false;
    }

    // Fresh decoder per attempt — a failed configure leaves the old one unusable
    try {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    } catch {
      /* ignore */
    }
    this.decoder = this._newDecoder();

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      // Temporarily route errors to this attempt
      const dec = new VideoDecoder({
        output: (frame) => this._onFrame(frame),
        error: (e) => {
          if (!settled) {
            console.warn(
              `[decoder] configure rejected async: ${config.codec}/${config.hardwareAcceleration}`,
              e.message ?? e
            );
            try {
              dec.close();
            } catch {
              /* ignore */
            }
            finish(false);
            return;
          }
          this._onError(e);
        },
      });
      this.decoder = dec;

      try {
        dec.configure(config);
      } catch (e) {
        console.warn('[decoder] configure threw:', e);
        try {
          dec.close();
        } catch {
          /* ignore */
        }
        finish(false);
        return;
      }

      // Edge often flips to configured then errors on the next task — wait a frame
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (settled) return;
          if (dec.state === 'configured') {
            finish(true);
          } else {
            try {
              dec.close();
            } catch {
              /* ignore */
            }
            finish(false);
          }
        }, 30);
      });
    });
  }

  // ── Decode ────────────────────────────────────────────────────────────────

  /**
   * Feed an Annex-B encoded frame into the decoder.
   * Converts to AVCC and configures from SPS/PPS on the first keyframe.
   */
  async decode(data: Uint8Array, _keyframe: boolean, timestampMs: number): Promise<void> {
    if (!this.decoder || this.decoder.state === 'closed') return;

    // Trust the bitstream: server may still flag P-frames as key before an IDR lands
    const isIdr = annexBHasIdr(data);
    if (!this.configured) {
      if (!isIdr) return;
      const ok = await this.ensureConfigured(data);
      if (!ok) return;
    }

    if (this.decoder.state !== 'configured') return;

    const avcc = annexBToAvcc(data);
    const chunk = new EncodedVideoChunk({
      type: isIdr ? 'key' : 'delta',
      timestamp: timestampMs * 1_000, // WebCodecs uses microseconds
      duration: 0,
      data: avcc,
    });

    try {
      this.decoder.decode(chunk);
    } catch (e) {
      this._onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  // ── Frame output ──────────────────────────────────────────────────────────

  private _onFrame(frame: VideoFrame): void {
    this.framesDecoded++;

    if (this.cfg.onFrame) {
      // Caller owns the frame lifetime (must close)
      this.cfg.onFrame(frame);
      return;
    }

    if (this.ctx2d) {
      this.ctx2d.drawImage(frame, 0, 0);
    }
    frame.close();
  }

  private _onError(e: Error): void {
    if (this.configuring) return;
    this.errors++;
    // Late Edge reject after we thought configure succeeded — allow retry on next IDR
    if (this.configured && /unsupported configuration/i.test(e.message ?? '')) {
      console.warn('[decoder] Config lost after configure — will retry on next IDR');
      this.configured = false;
      try {
        if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        /* ignore */
      }
      this.decoder = this._newDecoder();
    }
    console.error('[decoder] WebCodecs error:', e);
    this.cfg.onError?.(e);
  }

  // ── Flush & reset ─────────────────────────────────────────────────────────

  /** Flush pending frames (call after last decode(), before seeking) */
  async flush(): Promise<void> {
    if (this.decoder?.state === 'configured') {
      await this.decoder.flush();
    }
  }

  /**
   * Reset decoder state.
   * Use after a stream discontinuity (e.g. reconnect, seek).
   * The next frame MUST be a keyframe.
   */
  async reset(width: number, height: number): Promise<void> {
    this.decoder?.reset();
    this.configured = false;
    await this.init(width, height);
    console.log('[decoder] Reset — next frame must be a keyframe');
  }

  dispose(): void {
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.decoder = null;
    this.configured = false;
  }

  get isReady(): boolean {
    return this.configured && this.decoder?.state === 'configured';
  }
}
