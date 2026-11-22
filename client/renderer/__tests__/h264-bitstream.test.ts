import { expect, test } from 'bun:test';
import {
  annexBHasIdr,
  annexBToAvcc,
  buildAvcC,
  codecStringFromSps,
  extractAvcCFromAnnexB,
  splitAnnexB,
} from '../h264-bitstream';

test('splitAnnexB finds SPS/PPS/IDR', () => {
  const annex = new Uint8Array([
    0,
    0,
    0,
    1,
    0x67,
    0x4d,
    0x40,
    0x28, // SPS
    0,
    0,
    0,
    1,
    0x68,
    0xce,
    0x3c,
    0x80, // PPS
    0,
    0,
    0,
    1,
    0x65,
    0x88,
    0x84,
    0x00, // IDR
  ]);
  const nals = splitAnnexB(annex);
  expect(nals.map((n) => n.type)).toEqual([7, 8, 5]);
  expect(annexBHasIdr(annex)).toBe(true);
  expect(codecStringFromSps(nals[0]!.payload)).toBe('avc1.4D4028');
});

test('annexBToAvcc uses 4-byte length prefixes', () => {
  const annex = new Uint8Array([0, 0, 0, 1, 0x65, 0x11, 0x22]);
  const avcc = annexBToAvcc(annex);
  expect([...avcc.slice(0, 4)]).toEqual([0, 0, 0, 3]);
  expect([...avcc.slice(4)]).toEqual([0x65, 0x11, 0x22]);
});

test('annexBToAvcc drops SPS/PPS/AUD when description is used', () => {
  const annex = new Uint8Array([
    0,
    0,
    0,
    1,
    0x67,
    0x4d,
    0x40,
    0x28, // SPS
    0,
    0,
    0,
    1,
    0x68,
    0xce,
    0x3c,
    0x80, // PPS
    0,
    0,
    0,
    1,
    0x09,
    0x30, // AUD
    0,
    0,
    0,
    1,
    0x65,
    0x11,
    0x22, // IDR
  ]);
  const avcc = annexBToAvcc(annex);
  expect([...avcc]).toEqual([0, 0, 0, 3, 0x65, 0x11, 0x22]);
});

test('extractAvcCFromAnnexB builds description', () => {
  const sps = new Uint8Array([0x67, 0x4d, 0x40, 0x28, 0x95]);
  const pps = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);
  const annex = new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps, 0, 0, 0, 1, 0x65, 0x00]);
  const avc = extractAvcCFromAnnexB(annex);
  expect(avc).not.toBeNull();
  expect(avc!.codec).toBe('avc1.4D4028');
  const expected = buildAvcC(sps, pps);
  expect(avc!.description).toEqual(expected);
});
