import { describe, expect, test } from 'bun:test';
import { DISCOVERY_VERSION, decodeAnnounce, encodeAnnounce } from '../packet';

describe('discovery packet', () => {
  test('round-trips announce fields', () => {
    const id = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const encoded = encodeAnnounce({
      version: DISCOVERY_VERSION,
      port: 9001,
      instanceId: id,
      hostname: 'DESKTOP-TEST',
    });
    const decoded = decodeAnnounce(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.version).toBe(DISCOVERY_VERSION);
    expect(decoded?.port).toBe(9001);
    expect(decoded?.instanceId).toBe(id);
    expect(decoded?.hostname).toBe('DESKTOP-TEST');
  });

  test('rejects bad magic', () => {
    const encoded = encodeAnnounce({
      version: DISCOVERY_VERSION,
      port: 9001,
      instanceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      hostname: 'x',
    });
    encoded[0] = 0;
    expect(decodeAnnounce(encoded)).toBeNull();
  });

  test('rejects truncated packet', () => {
    expect(decodeAnnounce(new Uint8Array([0x42, 0x52]))).toBeNull();
  });

  test('truncates long hostname to 255 bytes', () => {
    const longName = 'a'.repeat(300);
    const encoded = encodeAnnounce({
      version: DISCOVERY_VERSION,
      port: 1,
      instanceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      hostname: longName,
    });
    const decoded = decodeAnnounce(encoded);
    expect(decoded?.hostname.length).toBe(255);
  });
});
