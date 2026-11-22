### Task 2: Fix Ctrl+C Handling for Dev Server

**Files:**

- Modify: `package.json` (dev scripts)
- Create: `scripts/dev-server.ts` (new process manager)

**Interfaces:**

- Consumes: `bun run server/index.ts`, `bun run --cwd web-ui vite`
- Produces: Single process that handles SIGINT and terminates children

- [ ] **Step 1: Create dev server process manager**

```typescript
// scripts/dev-server.ts
import { $ } from 'bun';

// Track child processes
const children: Array<{ proc: ReturnType<typeof $>; name: string }> = [];

async function startDev() {
  console.log('🚀 Starting bun-rdp dev server…');

  // Start web-ui (Vite)
  const webui = $`bun run --cwd web-ui vite`;
  children.push({ proc: webui, name: 'web-ui' });

  // Start server
  const server = $`bun run server/index.ts`;
  children.push({ proc: server, name: 'server' });

  // Handle shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received, shutting down…`);
    for (const child of children) {
      console.log(`Stopping ${child.name}…`);
      try {
        // Send SIGTERM equivalent
        process.kill(child.proc.pid!, 'SIGTERM');
      } catch {
        // Process may have already exited
      }
    }

    // Wait for graceful shutdown
    await Promise.all(children.map((c) => c.proc.wait()));
    console.log('✅ All processes stopped');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Wait for any child to exit (error case)
  try {
    await Promise.race(children.map((c) => c.proc.wait()));
  } catch {
    await shutdown('CHILD_EXIT');
  }
}

startDev().catch(console.error);
```

- [ ] **Step 2: Update package.json to use new dev script**

```json
// package.json - modify scripts section
"dev": "BUN_RDP_TLS=off BUN_RDP_NO_AUTH=true bun run scripts/dev-server.ts",
"dev:client": "BUN_RDP_TLS=off BUN_RDP_NO_AUTH=true bun run scripts/dev-server.ts --with-client",
```

- [ ] **Step 3: Add --with-client flag support to dev-server.ts**

```typescript
// scripts/dev-server.ts - add client support
const withClient = process.argv.includes('--with-client');

if (withClient) {
  const client = $`bun run client/index.ts`;
  children.push({ proc: client, name: 'client' });
}
```

- [ ] **Step 4: Test Ctrl+C works**

Run: `bun run dev`
Press Ctrl+C
Expected: Both processes terminate cleanly
