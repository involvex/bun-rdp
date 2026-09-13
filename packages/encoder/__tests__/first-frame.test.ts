import { expect, test } from 'bun:test';
import { H264Encoder } from '../index';

test('encoder produces output on first frame', async () => {
  const encoder = new H264Encoder({ width: 1920, height: 1080, fps: 30 });
  await encoder.init();

  // Create dummy BGRA frame
  const frame = new Uint8Array(1920 * 1080 * 4);
  // Fill with pattern
  for (let i = 0; i < frame.length; i += 4) {
    frame[i] = 255; // B
    frame[i + 1] = 128; // G
    frame[i + 2] = 64; // R
    frame[i + 3] = 255; // A
  }

  const result = encoder.encodeFrame(frame);
  expect(result).not.toBeNull();
  expect(result!.keyframe).toBe(true);
  expect(result!.data.length).toBeGreaterThan(0);

  encoder.dispose();
});
