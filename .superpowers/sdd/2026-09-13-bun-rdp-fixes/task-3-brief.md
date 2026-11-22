### Task 3: Improve Client Reconnection Logic for Development

**Files:**

- Modify: `client/index.ts` (headless client)
- Modify: `web-ui/src/main.ts` (web UI client)

**Interfaces:**

- Consumes: WebSocket connection events
- Produces: Less noisy reconnection logs in development

- [ ] **Step 1: Add development mode detection to clients**

```typescript
// Both client/index.ts and web-ui/src/main.ts
const IS_DEV = import.meta.env?.DEV ?? process.env.NODE_ENV === 'development';
```

- [ ] **Step 2: Modify reconnection to be less aggressive in dev**

```typescript
// client/index.ts - modify scheduleReconnect
function scheduleReconnect() {
  const delay = IS_DEV
    ? 1000 // Fixed 1s in dev
    : Math.min(1000 * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);

  if (!IS_DEV) reconnectAttempt++;
  console.log(`[client] Reconnecting in ${delay / 1000}s…`);
  setTimeout(() => connect(IS_DEV ? 0 : reconnectAttempt), delay);
}
```

- [ ] **Step 3: Reduce error logging for expected disconnections in dev**

```typescript
// client/index.ts - modify onclose
socket.onclose = (e) => {
  clearConnectTimeout();
  if (IS_DEV && e.code === 1006) {
    // Abnormal closure during dev - expected when server restarts
    console.log('[client] Disconnected (server restart?)');
  } else {
    console.log('[client] Disconnected', e.code, e.reason);
  }
  // ...
};

// Modify onerror
socket.onerror = (e) => {
  if (!IS_DEV) console.error('[client] Error', e);
  // In dev, errors are expected during server restart
};
```

- [ ] **Step 4: Same changes for web-ui/src/main.ts**

Apply similar changes to the web UI client's reconnection logic.
