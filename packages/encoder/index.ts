/**
 * H.264 Encoder — Windows Media Foundation Transform (IMFTransform)
 *
 * Flow:
 *   BGRA frame (CPU)
 *     → BGRA→NV12 color-space conversion  (convertBGRAtoNV12)
 *     → IMFSample (NV12)
 *     → CLSID_CMSH264EncoderMFT (Baseline profile)
 *     → length-prefixed or Annex-B NALs
 *     → Annex-B Uint8Array  (ready for WebSocket broadcast)
 *
 * References:
 *   https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder
 *   https://learn.microsoft.com/en-us/windows/win32/api/mftransform/nn-mftransform-imftransform
 */
import {
  bufferRead,
  bufferSetCurrentLength,
  bufferWrite,
  codecApiForceKeyframe,
  configureVideoType,
  createH264Encoder,
  createMediaType,
  createMemoryBuffer,
  createSample,
  formatHResult,
  getBlob,
  MF_E_NOTACCEPTING,
  MF_E_TRANSFORM_NEED_MORE_INPUT,
  MF_LOW_LATENCY,
  MF_MT_MPEG_SEQUENCE_HEADER,
  MFT_MESSAGE_COMMAND_DRAIN,
  MFT_MESSAGE_COMMAND_FLUSH,
  MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
  MFT_MESSAGE_NOTIFY_START_OF_STREAM,
  MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
  MFVideoFormat_H264,
  MFVideoFormat_NV12,
  release,
  sampleAddBuffer,
  sampleConvertToContiguous,
  sampleGetBufferByIndex,
  sampleSetDuration,
  sampleSetTime,
  setUint32,
  startupMf,
  transformGetAttributes,
  transformProcessInput,
  transformProcessMessage,
  transformProcessOutput,
  transformSetInputType,
  transformSetOutputType,
} from './mf-com';

// ─── BGRA → NV12 conversion (CPU) ────────────────────────────────────────────

/**
 * Convert a raw BGRA frame to NV12 (YUV 4:2:0 planar).
 * NV12 layout:
 *   [0 .. width*height-1]          — Y  plane  (1 byte/pixel)
 *   [width*height .. *1.5-1]       — UV plane  (2 bytes per 2×2 block, interleaved)
 *
 * BT.601 limited-range coefficients.
 */
export function convertBGRAtoNV12(bgra: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const uvSize = (width >> 1) * (height >> 1) * 2;
  const nv12 = new Uint8Array(ySize + uvSize);

  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = (row * width + col) * 4;
      const b = bgra[i] ?? 0;
      const g = bgra[i + 1] ?? 0;
      const r = bgra[i + 2] ?? 0;
      nv12[row * width + col] = Math.round(16 + 0.257 * r + 0.504 * g + 0.098 * b);
    }
  }

  let uvOff = ySize;
  for (let row = 0; row < height; row += 2) {
    for (let col = 0; col < width; col += 2) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const i = ((row + dy) * width + (col + dx)) * 4;
          b += bgra[i] ?? 0;
          g += bgra[i + 1] ?? 0;
          r += bgra[i + 2] ?? 0;
        }
      }
      r >>= 2;
      g >>= 2;
      b >>= 2;
      nv12[uvOff++] = Math.round(128 - 0.148 * r - 0.291 * g + 0.439 * b);
      nv12[uvOff++] = Math.round(128 + 0.439 * r - 0.368 * g - 0.071 * b);
    }
  }

  return nv12;
}

// ─── Annex-B helpers ─────────────────────────────────────────────────────────

const ANNEXB_START_CODE = new Uint8Array([0x00, 0x00, 0x00, 0x01]);

/** Wrap a raw NAL payload with Annex-B start code */
export function annexB(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + nal.byteLength);
  out.set(ANNEXB_START_CODE, 0);
  out.set(nal, 4);
  return out;
}

/**
 * Convert encoder output to Annex-B.
 * Microsoft H.264 MFT typically emits length-prefixed (AVCC) NAL units.
 * If the buffer already starts with a start code, return a copy as-is.
 */
export function toAnnexB(data: Uint8Array): Uint8Array {
  if (
    data.byteLength >= 4 &&
    data[0] === 0 &&
    data[1] === 0 &&
    (data[2] === 1 || (data[2] === 0 && data[3] === 1))
  ) {
    return data.slice();
  }

  const parts: Uint8Array[] = [];
  let offset = 0;
  while (offset + 4 <= data.byteLength) {
    const nalLen =
      ((data[offset] ?? 0) << 24) |
      ((data[offset + 1] ?? 0) << 16) |
      ((data[offset + 2] ?? 0) << 8) |
      (data[offset + 3] ?? 0);
    offset += 4;
    if (nalLen <= 0 || offset + nalLen > data.byteLength) {
      // Not length-prefixed — return original
      return data.slice();
    }
    const nal = data.subarray(offset, offset + nalLen);
    parts.push(annexB(nal));
    offset += nalLen;
  }

  if (parts.length === 0) return data.slice();
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** True when Annex-B buffer contains an IDR NAL (type 5). */
export function hasIdrNal(annexBData: Uint8Array): boolean {
  let i = 0;
  while (i + 3 < annexBData.byteLength) {
    let sc = 0;
    if (
      i + 4 <= annexBData.byteLength &&
      annexBData[i] === 0 &&
      annexBData[i + 1] === 0 &&
      annexBData[i + 2] === 0 &&
      annexBData[i + 3] === 1
    ) {
      sc = 4;
    } else if (annexBData[i] === 0 && annexBData[i + 1] === 0 && annexBData[i + 2] === 1) {
      sc = 3;
    } else {
      i++;
      continue;
    }
    const nalStart = i + sc;
    const nalType = (annexBData[nalStart] ?? 0) & 0x1f;
    if (nalType === 5) return true;
    // Advance to next start code
    let next = nalStart + 1;
    while (next + 3 <= annexBData.byteLength) {
      if (
        next + 4 <= annexBData.byteLength &&
        annexBData[next] === 0 &&
        annexBData[next + 1] === 0 &&
        annexBData[next + 2] === 0 &&
        annexBData[next + 3] === 1
      ) {
        break;
      }
      if (annexBData[next] === 0 && annexBData[next + 1] === 0 && annexBData[next + 2] === 1) {
        break;
      }
      next++;
    }
    i = next + 3 > annexBData.byteLength ? annexBData.byteLength : next;
  }
  return false;
}

// ─── Encoder class ────────────────────────────────────────────────────────────

export interface EncoderConfig {
  width: number;
  height: number;
  fps?: number;
  bitrate?: number;
  keyframeInterval?: number;
  hwAccel?: boolean;
}

export interface EncodedFrame {
  data: Uint8Array;
  keyframe: boolean;
  timestamp: number;
  duration: number;
}

/**
 * H.264 Baseline encoder backed by CLSID_CMSH264EncoderMFT.
 */
export class H264Encoder {
  private transform = 0n;
  private outputSample = 0n;
  private sequenceHeader: Uint8Array | null = null;
  private frameIndex = 0;
  private pts = 0n;
  private forceKeyframe = false;
  private forceKeyApiTried = false;
  private outputBufSize = 0;
  private providesSamples = false;
  private inputStreamId = 0;
  private outputStreamId = 0;
  private started = false;

  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;
  readonly keyframeInterval: number;

  private readonly frameDuration100ns: bigint;

  constructor(cfg: EncoderConfig) {
    this.width = cfg.width;
    this.height = cfg.height;
    this.fps = cfg.fps ?? 30;
    this.bitrate = cfg.bitrate ?? 2_000_000;
    this.keyframeInterval = cfg.keyframeInterval ?? this.fps * 2;
    this.frameDuration100ns = BigInt(Math.round(10_000_000 / this.fps));
  }

  /** Initialise COM + MF and configure the H.264 encoder MFT. */
  async init(): Promise<void> {
    startupMf();
    this.transform = createH264Encoder();

    try {
      const attrs = transformGetAttributes(this.transform);
      if (attrs !== 0n) {
        try {
          setUint32(attrs, MF_LOW_LATENCY, 1);
        } catch {
          /* optional */
        }
        release(attrs);
      }

      const outType = createMediaType();
      configureVideoType(
        outType,
        MFVideoFormat_H264,
        this.width,
        this.height,
        this.fps,
        this.bitrate
      );
      transformSetOutputType(this.transform, outType);
      // Sequence header may become available after types are set
      this.sequenceHeader = getBlob(outType, MF_MT_MPEG_SEQUENCE_HEADER);
      release(outType);

      const inType = createMediaType();
      configureVideoType(inType, MFVideoFormat_NV12, this.width, this.height, this.fps);
      transformSetInputType(this.transform, inType);
      release(inType);

      // Refresh sequence header from current output type if still missing
      if (!this.sequenceHeader) {
        // Some encoders populate MF_MT_MPEG_SEQUENCE_HEADER only after streaming starts
        this.sequenceHeader = null;
      }

      // CMSH264EncoderMFT uses fixed stream id 0 — skip GetStreamIDs (can confuse some builds)
      this.inputStreamId = 0;
      this.outputStreamId = 0;

      transformProcessMessage(this.transform, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING);
      transformProcessMessage(this.transform, MFT_MESSAGE_NOTIFY_START_OF_STREAM);

      // Inbox H.264 MFT rejects undersized output buffers with misleading
      // MF_E_INVALIDSTREAMNUMBER — keep a large fixed ceiling.
      this.outputBufSize = Math.max(8_000_000, this.width * this.height);
      this.providesSamples = false;
      this.outputSample = createSample();
      {
        const outBuf = createMemoryBuffer(this.outputBufSize);
        sampleAddBuffer(this.outputSample, outBuf);
        release(outBuf);
      }

      this.started = true;

      const profile = this.width * this.height > 1280 * 720 ? 'Main' : 'Baseline';
      console.log(
        `[encoder] H.264 MFT ready — ${this.width}x${this.height} @ ${this.fps}fps` +
          ` ${this.bitrate / 1000}kbps (${profile}) outBuf=${this.outputBufSize}`
      );
    } catch (e) {
      this.dispose();
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`[encoder] MFT init failed: ${msg}`);
    }
  }

  /** Request an IDR on the next encodeFrame call (e.g. after client auth). */
  requestKeyframe(): void {
    this.forceKeyframe = true;
    this.forceKeyApiTried = false;
  }

  /**
   * Encode a raw BGRA frame.
   * Returns Annex-B bytes or null if the encoder needs more input.
   */
  encodeFrame(bgraData: Uint8Array): EncodedFrame | null {
    if (!this.started || this.transform === 0n) {
      throw new Error('[encoder] Not initialised — call init() first');
    }

    const wantKey =
      this.forceKeyframe || this.frameIndex % this.keyframeInterval === 0 || this.frameIndex === 0;

    const nv12 = convertBGRAtoNV12(bgraData, this.width, this.height);
    const sample = createSample();
    const buffer = createMemoryBuffer(nv12.byteLength);
    let pending: Uint8Array | null = null;
    try {
      bufferWrite(buffer, nv12);
      sampleAddBuffer(sample, buffer);
      sampleSetTime(sample, this.pts);
      sampleSetDuration(sample, this.frameDuration100ns);

      // Keep forceKeyframe set until an IDR actually appears; only poke ICodecAPI once
      if (wantKey && this.forceKeyframe && !this.forceKeyApiTried) {
        this.forceKeyApiTried = true;
        codecApiForceKeyframe(this.transform);
      }

      // H.264 MFT: pull output before retrying when the transform won't accept more input
      let inHr = transformProcessInput(this.transform, sample, this.inputStreamId);
      if (inHr < 0) {
        for (let i = 0; i < 4; i++) {
          const pulled = this._pullOne();
          if (pulled) pending = pulled;
          else break;
        }
        inHr = transformProcessInput(this.transform, sample, this.inputStreamId);
      }
      if (inHr < 0) {
        if (this.frameIndex < 3 || this.frameIndex % 30 === 0) {
          console.error('[encoder] ProcessInput failed:', formatHResult(inHr));
        }
        if (pending) return this._wrapEncoded(pending, wantKey);
        return null;
      }
    } finally {
      release(buffer);
      release(sample);
    }

    this.pts += this.frameDuration100ns;
    this.frameIndex++;

    const encoded = this._pullOne() ?? pending;
    if (!encoded) return null;
    return this._wrapEncoded(encoded, wantKey);
  }

  private _wrapEncoded(encoded: Uint8Array, wantKey: boolean): EncodedFrame {
    const annex = toAnnexB(encoded);
    // Only mark keyframe when the bitstream actually contains an IDR.
    // `wantKey` alone must not promote P-frames — WebCodecs rejects that.
    const isKey = hasIdrNal(annex);
    if (isKey) {
      this.forceKeyframe = false;
      this.forceKeyApiTried = false;
    }
    const withHeader =
      isKey && this.sequenceHeader && !startsWithSps(annex)
        ? concatBytes(toAnnexB(this.sequenceHeader), annex)
        : annex;

    if (isKey && !this.sequenceHeader) {
      this.sequenceHeader = extractSpsPps(withHeader);
    }

    return {
      data: withHeader,
      keyframe: isKey,
      timestamp: Number(this.pts / 10_000n),
      duration: Number(this.frameDuration100ns / 10_000n),
    };
  }

  /** Reset caller-owned output buffer length to 0 before ProcessOutput. */
  private _resetOutputBuffer(): void {
    if (this.providesSamples || this.outputSample === 0n) return;
    try {
      const buf = sampleGetBufferByIndex(this.outputSample, 0);
      try {
        bufferSetCurrentLength(buf, 0);
      } finally {
        release(buf);
      }
    } catch (e) {
      console.error('[encoder] output buffer reset failed:', e instanceof Error ? e.message : e);
    }
  }

  private _pullOne(): Uint8Array | null {
    const outputArg = this.providesSamples ? 0n : this.outputSample;
    if (!this.providesSamples && outputArg === 0n) return null;

    const result = transformProcessOutput(this.transform, outputArg, this.outputStreamId);
    if (result.hr >>> 0 === MF_E_TRANSFORM_NEED_MORE_INPUT) return null;
    if (result.hr < 0) {
      // Avoid spamming — INVALIDSTREAMNUMBER can appear during startup races
      if (result.hr >>> 0 !== 0xc00d36b1) {
        console.error('[encoder] ProcessOutput failed:', formatHResult(result.hr));
      }
      return null;
    }

    const sample = result.sample !== 0n ? result.sample : this.outputSample;
    if (sample === 0n) return null;

    try {
      const contiguous = sampleConvertToContiguous(sample);
      try {
        return bufferRead(contiguous);
      } finally {
        release(contiguous);
      }
    } catch (e) {
      console.error('[encoder] output read error:', e instanceof Error ? e.message : e);
      return null;
    } finally {
      if (this.providesSamples && result.sample !== 0n) {
        release(result.sample);
      }
    }
  }

  private _drainAll(): void {
    for (let i = 0; i < 16; i++) {
      const data = this._pullOne();
      if (!data) break;
    }
  }

  /** Flush remaining frames and return any buffered output */
  flush(): EncodedFrame[] {
    if (!this.started || this.transform === 0n) return [];
    const results: EncodedFrame[] = [];
    try {
      transformProcessMessage(this.transform, MFT_MESSAGE_COMMAND_DRAIN);
      let buf: Uint8Array | null;
      while ((buf = this._pullOne()) !== null) {
        const annex = toAnnexB(buf);
        results.push({
          data: annex,
          keyframe: hasIdrNal(annex),
          timestamp: Date.now(),
          duration: 0,
        });
      }
    } catch (e) {
      console.error('[encoder] flush error:', e instanceof Error ? e.message : e);
    }
    return results;
  }

  /** Force flush encoder and return all buffered frames */
  forceFlush(): EncodedFrame[] {
    return this.flush();
  }

  dispose() {
    try {
      if (this.transform !== 0n) {
        try {
          transformProcessMessage(this.transform, MFT_MESSAGE_COMMAND_FLUSH);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    if (this.outputSample !== 0n) {
      release(this.outputSample);
      this.outputSample = 0n;
    }
    if (this.transform !== 0n) {
      release(this.transform);
      this.transform = 0n;
    }
    this.started = false;
    this.sequenceHeader = null;
    this.frameIndex = 0;
    this.pts = 0n;
  }
}

function startsWithSps(annex: Uint8Array): boolean {
  for (let i = 0; i + 4 < annex.byteLength; i++) {
    const is4 = annex[i] === 0 && annex[i + 1] === 0 && annex[i + 2] === 0 && annex[i + 3] === 1;
    const is3 = annex[i] === 0 && annex[i + 1] === 0 && annex[i + 2] === 1;
    if (!is3 && !is4) continue;
    const nalStart = is4 ? i + 4 : i + 3;
    return ((annex[nalStart] ?? 0) & 0x1f) === 7;
  }
  return false;
}

function extractSpsPps(annex: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let i = 0;
  while (i + 4 < annex.byteLength) {
    let sc = 0;
    if (annex[i] === 0 && annex[i + 1] === 0 && annex[i + 2] === 0 && annex[i + 3] === 1) sc = 4;
    else if (annex[i] === 0 && annex[i + 1] === 0 && annex[i + 2] === 1) sc = 3;
    if (sc === 0) {
      i++;
      continue;
    }
    const nalStart = i + sc;
    const nalType = (annex[nalStart] ?? 0) & 0x1f;
    let next = nalStart + 1;
    while (next + 3 < annex.byteLength) {
      if (
        (annex[next] === 0 && annex[next + 1] === 0 && annex[next + 2] === 1) ||
        (annex[next] === 0 &&
          annex[next + 1] === 0 &&
          annex[next + 2] === 0 &&
          annex[next + 3] === 1)
      ) {
        break;
      }
      next++;
    }
    if (next + 3 >= annex.byteLength) next = annex.byteLength;
    if (nalType === 7 || nalType === 8) {
      parts.push(annex.subarray(i, next));
    }
    i = next;
  }
  if (parts.length === 0) return null;
  return concatBytes(...parts);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}
