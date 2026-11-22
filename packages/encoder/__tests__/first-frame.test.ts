import { expect, test } from 'bun:test';
import { H264Encoder, hasIdrNal, toAnnexB } from '../index';

test('toAnnexB converts length-prefixed NALs', () => {
  // Fake AVCC: [4-byte big-endian length][NAL]
  const nal = new Uint8Array([0x65, 0x88, 0x84, 0x00]); // IDR-ish header
  const avcc = new Uint8Array(4 + nal.length);
  avcc[0] = 0;
  avcc[1] = 0;
  avcc[2] = 0;
  avcc[3] = nal.length;
  avcc.set(nal, 4);

  const annex = toAnnexB(avcc);
  expect(annex[0]).toBe(0);
  expect(annex[1]).toBe(0);
  expect(annex[2]).toBe(0);
  expect(annex[3]).toBe(1);
  expect(annex[4]).toBe(0x65);
  expect(hasIdrNal(annex)).toBe(true);
});

test('toAnnexB passthrough for existing start codes', () => {
  const annex = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e]);
  const out = toAnnexB(annex);
  expect(out).toEqual(annex);
});

test('encoder produces Annex-B output on first frames', async () => {
  const encoder = new H264Encoder({ width: 320, height: 240, fps: 30, bitrate: 500_000 });
  try {
    await encoder.init();
  } catch (e) {
    console.warn('[test] MF encoder unavailable — skipping:', e instanceof Error ? e.message : e);
    return;
  }

  const frame = new Uint8Array(320 * 240 * 4);
  for (let i = 0; i < frame.length; i += 4) {
    frame[i] = 255;
    frame[i + 1] = 128;
    frame[i + 2] = 64;
    frame[i + 3] = 255;
  }

  // Software H.264 MFT typically buffers several frames before the first output
  let result = null;
  for (let i = 0; i < 60 && !result; i++) {
    if (i === 0) encoder.requestKeyframe();
    result = encoder.encodeFrame(frame);
  }

  expect(result).not.toBeNull();
  expect(result!.data.length).toBeGreaterThan(16);
  // Annex-B start code
  expect(result!.data[0]).toBe(0);
  expect(result!.data[1]).toBe(0);
  expect(result!.data[2] === 0 || result!.data[2] === 1).toBe(true);

  encoder.dispose();
});
