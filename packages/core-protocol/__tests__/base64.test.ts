import { expect, test } from 'bun:test';
import { base64Decode, base64Encode, decodeMessage, encodeMessage, MessageType } from '../index';

test('base64 round-trip for >100KB payload', () => {
  const size = 150_000;
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = i & 0xff;

  const encoded = base64Encode(data);
  expect(encoded.length).toBeGreaterThan(size);
  const decoded = base64Decode(encoded);
  expect(decoded.length).toBe(size);
  expect(decoded).toEqual(data);
});

test('FRAME message encode/decode survives large payload', () => {
  const data = new Uint8Array(120_000);
  data[0] = 0;
  data[1] = 0;
  data[2] = 0;
  data[3] = 1;
  data[4] = 0x65;
  for (let i = 5; i < data.length; i++) data[i] = i & 0xff;

  const wire = encodeMessage({
    type: MessageType.FRAME,
    timestamp: 123,
    width: 1920,
    height: 1080,
    keyframe: true,
    data,
  });

  const msg = decodeMessage(wire);
  expect(msg.type).toBe(MessageType.FRAME);
  if (msg.type !== MessageType.FRAME) return;
  expect(msg.data.length).toBe(data.length);
  expect(msg.data[4]).toBe(0x65);
  expect(msg.keyframe).toBe(true);
});
