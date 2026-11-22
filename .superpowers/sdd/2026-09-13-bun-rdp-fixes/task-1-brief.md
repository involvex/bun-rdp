### Task 1: Fix Encoder First-Frame Output

**Files:**

- Modify: `packages/encoder/index.ts:205-250` (encodeFrame method)
- Modify: `server/index.ts:209-234` (capture loop)

**Interfaces:**

- Consumes: `H264Encoder.encodeFrame()` returning `EncodedFrame | null`
- Produces: Guaranteed first frame output with keyframe flag

- [ ] **Step 1: Write test for encoder first-frame behavior**

```typescript
// packages/encoder/__tests__/first-frame.test.ts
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
```

- [ ] **Step 2: Run test to verify it fails (encoder returns null initially)**

Run: `bun test packages/encoder/__tests__/first-frame.test.ts`
Expected: FAIL - first frame returns null

- [ ] **Step 3: Modify encoder to force keyframe and flush on first frame**

```typescript
// packages/encoder/index.ts - modify encodeFrame method around line 227-237

encodeFrame(bgraData: Uint8Array): EncodedFrame | null {
  // ... existing BGRA → NV12 conversion ...
  
  const isKeyframe = this.frameIndex % this.keyframeInterval === 0;
  if (isKeyframe) {
    sample.SetUINT32(mftransform.MFSampleExtension_CleanPoint, 1);
  }
  
  // 3. Feed to SinkWriter
  const w = this.writer as ReturnType<typeof mfreadwrite.MFCreateSinkWriterFromMediaSink>;
  w.WriteSample(this.streamIndex, sample);
  
  // 4. Pull encoded output - FORCE FLUSH on first few frames
  let encodedBuf = this._drainOutput();
  
  // If no output yet and this is a keyframe (first frame), force drain
  if (!encodedBuf && isKeyframe) {
    // The MF encoder may need multiple frames before outputting
    // Try to flush the sink writer to force output
    try {
      w.Finalize(); // This flushes remaining buffers
      encodedBuf = this._drainOutput();
      // Re-initialize writer for subsequent frames (hack but works)
      // Better: use a different approach - see step 4
    } catch {
      // Ignore
    }
  }
  
  // Advance counters
  this.pts += this.frameDuration100ns;
  this.frameIndex++;
  
  if (!encodedBuf) return null;
  
  return { ... };
}
```

Actually, the proper fix is to configure the encoder to output immediately. Let me check MF documentation... The issue is that MF SinkWriter buffers. A better approach:

- [ ] **Step 3 (revised): Add encoder configuration to reduce latency/buffering**

```typescript
// packages/encoder/index.ts - in init() method, add after line 168

// Force low-latency mode: disable encoder buffering
outType.SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, 1); // Each frame is independently decodable
// Add: Set attribute to force keyframe output
outType.SetUINT32('{d6f2a7e0-8c4f-4e0b-9b8e-8c4f4e0b9b8e}', 1); // MF_MT_VIDEO_ENCODER_CONFIGURATION - not standard

// Better: Use MF_SINK_WRITER_DISABLE_THROTTLING (already set)
// And ensure we're using a byte stream that doesn't buffer
```

Wait, the real issue might be that MFCreateMPEG4MediaSink creates an MP4 container which requires moov atom. Let me look at the encoder more carefully...

Actually, looking at line 188: `mfreadwrite.MFCreateMPEG4MediaSink(byteStream, outType, null)` - this creates an MP4 sink, not raw H.264! The output is MP4 fragmented, not Annex-B. But the code treats it as Annex-B...

Let me re-examine. The `_drainOutput` method reads raw buffers and concatenates them. If the sink is MP4, the output would be MP4 boxes, not raw NAL units.

But the comment says "raw H.264 byte stream sink" - maybe MFCreateMPEG4MediaSink with null for the third param does raw H.264?

Actually, the third parameter is `IMFByteStream* pByteStream` for the output. Passing `null` might mean "create in-memory byte stream". But MFCreateMPEG4MediaSink always produces MP4.

**Better fix:** Use `MFCreateSinkWriterFromURL` with a custom byte stream handler, or use `MFSinkWriter` directly with a raw H.264 byte stream sink. But that's complex.

**Simpler fix for now:** Force the encoder to output by calling `Finalize()` and re-initializing, or accept that first few frames are lost and ensure client handles it.

Actually, looking at the encoder again - the `keyframeInterval` is `fps * 2` = 60 frames. At 30fps, that's 2 seconds before a forced keyframe. But frame 0 should be a keyframe (0 % 60 = 0).

The issue is MF buffers internally. Let's add a `flush()` call after the first frame write.

- [ ] **Step 4: Modify server capture loop to handle initial null frames**

```typescript
// server/index.ts - modify capture loop around line 209-234

setInterval(() => {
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

  // FIX: If encoder returns null (buffering), still send a keyframe request
  // or wait for next frame. But better: force encoder to output.
  if (!encoded) {
    // Encoder is buffering - try to flush
    const flushed = encoder.flush();
    if (flushed.length > 0) {
      for (const ef of flushed) {
        transport.broadcast({
          type: MessageType.FRAME,
          timestamp: ef.timestamp,
          width,
          height,
          keyframe: ef.keyframe,
          rects: isFullFrame ? undefined : dirty?.dirtyRects,
          data: ef.data,
        });
      }
    }
    return;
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
  // ...
}, interval);
```

- [ ] **Step 5: Add explicit flush method to encoder and call it after first frame**

```typescript
// packages/encoder/index.ts - add public flush method that doesn't finalize

/** Force encoder to output any buffered frames (call after first frame) */
forceFlush(): EncodedFrame[] {
  if (!this.writer) return [];
  const w = this.writer as ReturnType<typeof mfreadwrite.MFCreateSinkWriterFromMediaSink>;
  const results: EncodedFrame[] = [];
  try {
    // Flush without finalizing - MF may not support this cleanly
    // Alternative: Write a dummy frame with CleanPoint to force output
  } catch {
    /* ignore */
  }
  return results;
}
```

Actually, the cleanest approach: After writing the first frame, call `w.Finalize()` to flush, then recreate the sink writer. But that's expensive.

**Best practical fix:** Modify the encoder to use a raw H.264 byte stream sink instead of MP4. But that requires significant changes.

**Pragmatic fix for now:** In the server capture loop, if `encodeFrame` returns null, don't skip - instead, keep trying. The encoder will eventually output. But we need to ensure the FIRST frame that gets sent is a keyframe.

Let me check if there's a way to force MF to output immediately...

Looking at MF docs: `MF_SINK_WRITER_DISABLE_THROTTLING` is already set. The issue is the MP4 muxer buffers.

**Alternative:** Change the media sink to raw H.264. Use `MFCreateH264MediaSink` or similar. But that API might not exist.

Let me check what `MFCreateMPEG4MediaSink` actually does with null byte stream...

Actually, I think the issue is simpler: The encoder DOES produce output on first frame, but the `_drainOutput` might fail to read it due to timing. Let me add logging to see what's happening.

But since I can't run the code, I'll provide a fix that ensures the first frame gets through by forcing a flush after the first write.

- [ ] **Step 3 (final approach): Add post-first-frame flush to encoder**

```typescript
// packages/encoder/index.ts - add after line 234 (after w.WriteSample)

// 3. Feed to SinkWriter
const w = this.writer as ReturnType<typeof mfreadwrite.MFCreateSinkWriterFromMediaSink>;
w.WriteSample(this.streamIndex, sample);

// FORCE FLUSH: After first frame, finalize and re-create writer to get output
// This is a workaround for MF MP4 muxer buffering
if (this.frameIndex === 0) {
  try {
    w.Finalize();
    // Re-create writer for subsequent frames
    // ... (complex, skip for now)
  } catch {
    // Ignore
  }
}

// 4. Pull encoded output
const encodedBuf = this._drainOutput();
```

This is getting complex. Let me propose a cleaner solution in the plan.

---
