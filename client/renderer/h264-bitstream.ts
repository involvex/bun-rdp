/**
 * H.264 Annex-B / AVCC bitstream helpers for WebCodecs.
 *
 * Chromium's VideoDecoder with `avc1.*` expects AVCC (length-prefixed) NALs
 * plus an avcC `description` — plain Annex-B without description fails with
 * "A key frame is required… fill out the description field".
 */

export interface H264Nal {
  /** NAL unit type (header & 0x1f) */
  type: number;
  /** Raw NAL bytes including the 1-byte header (no start code) */
  payload: Uint8Array;
}

/**
 * Split an Annex-B buffer into NAL payloads (start codes stripped).
 * Prefers 4-byte start codes when both would match.
 */
export function splitAnnexB(data: Uint8Array): H264Nal[] {
  const nals: H264Nal[] = [];
  let i = 0;
  while (i + 3 < data.byteLength) {
    let sc = 0;
    if (
      i + 4 <= data.byteLength &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      sc = 4;
    } else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      sc = 3;
    } else {
      i++;
      continue;
    }

    const start = i + sc;
    let next = start + 1;
    while (next + 3 <= data.byteLength) {
      if (
        next + 4 <= data.byteLength &&
        data[next] === 0 &&
        data[next + 1] === 0 &&
        data[next + 2] === 0 &&
        data[next + 3] === 1
      ) {
        break;
      }
      if (data[next] === 0 && data[next + 1] === 0 && data[next + 2] === 1) {
        break;
      }
      next++;
    }
    if (next + 3 > data.byteLength) next = data.byteLength;

    if (start < next) {
      const payload = data.subarray(start, next);
      nals.push({ type: (payload[0] ?? 0) & 0x1f, payload });
    }
    i = next;
  }
  return nals;
}

/** Build an ISO avcC box body from SPS/PPS NAL payloads. */
export function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(7 + 2 + sps.byteLength + 1 + 2 + pps.byteLength);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = sps[1] ?? 0; // AVCProfileIndication
  out[o++] = sps[2] ?? 0; // profile_compatibility
  out[o++] = sps[3] ?? 0; // AVCLevelIndication
  out[o++] = 0xff; // lengthSizeMinusOne = 3
  out[o++] = 0xe1; // numOfSequenceParameterSets = 1
  out[o++] = (sps.byteLength >> 8) & 0xff;
  out[o++] = sps.byteLength & 0xff;
  out.set(sps, o);
  o += sps.byteLength;
  out[o++] = 1; // numOfPictureParameterSets
  out[o++] = (pps.byteLength >> 8) & 0xff;
  out[o++] = pps.byteLength & 0xff;
  out.set(pps, o);
  return out;
}

/**
 * Convert Annex-B access unit to AVCC (4-byte big-endian length prefixes).
 *
 * When pairing with an avcC `description`, Chromium rejects samples that still
 * contain in-band SPS/PPS/AUD — keep VCL slices (+ optional SEI) only.
 */
export function annexBToAvcc(
  data: Uint8Array,
  opts?: { excludeParameterSets?: boolean }
): Uint8Array {
  const excludePs = opts?.excludeParameterSets ?? true;
  const nals = splitAnnexB(data).filter((n) => {
    if (!excludePs) return true;
    // Drop SPS(7), PPS(8), AUD(9); keep SEI(6) and VCL (1–5)
    return n.type !== 7 && n.type !== 8 && n.type !== 9;
  });
  if (nals.length === 0) return data.slice();

  let total = 0;
  for (const n of nals) total += 4 + n.payload.byteLength;
  const out = new Uint8Array(total);
  let o = 0;
  for (const n of nals) {
    const len = n.payload.byteLength;
    out[o++] = (len >>> 24) & 0xff;
    out[o++] = (len >>> 16) & 0xff;
    out[o++] = (len >>> 8) & 0xff;
    out[o++] = len & 0xff;
    out.set(n.payload, o);
    o += len;
  }
  return out;
}

/** Derive a WebCodecs `avc1.PPCCLL` codec string from an SPS NAL payload. */
export function codecStringFromSps(sps: Uint8Array): string {
  const profile = sps[1] ?? 0x42;
  const compat = sps[2] ?? 0;
  const level = sps[3] ?? 0x1e;
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');
  return `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
}

/** True when the Annex-B buffer contains an IDR slice (NAL type 5). */
export function annexBHasIdr(data: Uint8Array): boolean {
  return splitAnnexB(data).some((n) => n.type === 5);
}

/**
 * Pull SPS/PPS from an Annex-B keyframe for VideoDecoderConfig.description.
 * Returns null when either parameter set is missing.
 */
export function extractAvcCFromAnnexB(data: Uint8Array): {
  description: Uint8Array;
  codec: string;
} | null {
  const nals = splitAnnexB(data);
  const sps = nals.find((n) => n.type === 7)?.payload;
  const pps = nals.find((n) => n.type === 8)?.payload;
  if (!sps || !pps) return null;
  return {
    description: buildAvcC(sps, pps),
    codec: codecStringFromSps(sps),
  };
}
