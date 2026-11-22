### Task 4: Add Debug Logging for Video Pipeline

**Files:**

- Modify: `web-ui/src/main.ts`
- Modify: `client/index.ts`

**Interfaces:**

- Consumes: Decoder events
- Produces: Console logs showing decoder state

- [ ] **Step 1: Add decoder state logging to web UI**

```typescript
// web-ui/src/main.ts - in FRAME case, around line 171-196
if (!decoder) {
  setStatus('Init renderer…');
  console.log('[web-ui] First frame received:', {
    width: msg.width,
    height: msg.height,
    keyframe: msg.keyframe,
    dataSize: msg.data.length,
  });
  // ... existing init code ...
  if (decoder) {
    await decoder.init(msg.width, msg.height);
    console.log('[web-ui] Decoder initialized, ready:', decoder.isReady);
  }
}

console.log('[web-ui] Decoding frame:', {
  keyframe: msg.keyframe,
  dataSize: msg.data.length,
  decoderReady: decoder?.isReady,
});
decoder?.decode(msg.data, msg.keyframe, msg.timestamp);
```

- [ ] **Step 2: Add decoder error handling to surface issues**

```typescript
// web-ui/src/main.ts - when creating decoder
decoder = new WebCodecsDecoder({
  canvas,
  onFrame: (frame) => {
    console.log('[web-ui] Frame decoded:', frame.displayWidth, 'x', frame.displayHeight);
    (renderer as WebGPURenderer).renderFrame(frame);
    frame.close();
  },
  onError: (e) => {
    console.error('[web-ui] Decoder error:', e);
    setStatus('Decoder error ❌');
  },
});
```

- [ ] **Step 3: Add similar logging to headless client**

Apply similar logging to `client/index.ts` for the decoder initialization and frame decoding.
