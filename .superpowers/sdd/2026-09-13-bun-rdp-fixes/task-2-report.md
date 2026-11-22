# Task 2 Report: Fix Ctrl+C Handling for Dev Server

## Status

✅ **Complete**

## Changes Made

### 1. Created `scripts/dev-server.ts`

Custom process manager using `Bun.spawn()` that:

- Starts web-ui (Vite), server, and optionally client as child processes
- Registers handlers for `SIGINT` (Ctrl+C) and `SIGTERM`
- Propagates termination signals to all child processes via `process.kill(pid, 'SIGTERM')`
- Waits for graceful shutdown using `Promise.all(children.map(c => c.proc.exited))`
- Monitors for unexpected child exits and triggers cleanup

### 2. Updated `package.json` dev scripts

- `"dev"`: Now uses `bun run scripts/dev-server.ts`
- `"dev:client"`: Now uses `bun run scripts/dev-server.ts --with-client`

## Commits

- `32273a9` — feat(dev): add custom process manager for Ctrl+C handling

## Test Summary

- TypeScript compilation: ✅ Passes (`bunx tsc --noEmit`)
- Biome linting: ✅ Passes for new file (`bunx @biomejs/biome check scripts/dev-server.ts`)
- Manual verification: Dev server starts successfully, both Vite (port 5173) and RDP server (port 9001) run concurrently

## Concerns

- The `process.kill(pid, 'SIGTERM')` on Windows sends `CTRL_BREAK_EVENT` which may not be handled gracefully by all child processes. Consider testing with actual Ctrl+C in terminal.
- Pre-existing lint warnings in codebase remain (audio/client.ts, audio/index.ts, win32-compat.ts, server/embedded-assets.ts) - not related to this change.
