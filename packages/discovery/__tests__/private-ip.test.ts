import { describe, expect, test } from 'bun:test';
import { isPrivateOrLoopback } from '../index';

describe('isPrivateOrLoopback', () => {
  test('accepts RFC1918 and loopback', () => {
    expect(isPrivateOrLoopback('10.0.0.1')).toBe(true);
    expect(isPrivateOrLoopback('192.168.1.50')).toBe(true);
    expect(isPrivateOrLoopback('172.16.0.1')).toBe(true);
    expect(isPrivateOrLoopback('172.31.255.255')).toBe(true);
    expect(isPrivateOrLoopback('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopback('169.254.1.1')).toBe(true);
  });

  test('rejects public IPv4', () => {
    expect(isPrivateOrLoopback('8.8.8.8')).toBe(false);
    expect(isPrivateOrLoopback('1.1.1.1')).toBe(false);
  });
});
