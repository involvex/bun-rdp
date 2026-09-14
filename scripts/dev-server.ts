interface ChildProcess {
  proc: Bun.Subprocess;
  name: string;
}

const children: ChildProcess[] = [];
let shuttingDown = false;

async function startDev() {
  console.log('🚀 Starting bun-rdp dev server…');

  const withClient = process.argv.includes('--with-client');

  // Start web-ui (Vite)
  const webui = Bun.spawn({
    cmd: ['bun', 'run', '--cwd', 'web-ui', 'vite'],
    stdout: 'inherit',
    stderr: 'inherit',
  });
  children.push({ proc: webui, name: 'web-ui' });

  // Start server
  const server = Bun.spawn({
    cmd: ['bun', 'run', 'server/index.ts'],
    stdout: 'inherit',
    stderr: 'inherit',
  });
  children.push({ proc: server, name: 'server' });

  // Start client if --with-client flag is provided
  if (withClient) {
    const client = Bun.spawn({
      cmd: ['bun', 'run', 'client/index.ts'],
      stdout: 'inherit',
      stderr: 'inherit',
    });
    children.push({ proc: client, name: 'client' });
  }

  // Handle shutdown
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`\n${signal} received, shutting down…`);
    for (const child of children) {
      console.log(`Stopping ${child.name}…`);
      try {
        // Send SIGTERM equivalent
        process.kill(child.proc.pid, 'SIGTERM');
      } catch {
        // Process may have already exited
      }
    }

    // Wait for graceful shutdown with timeout
    const shutdownTimeout = 5000;
    try {
      await Promise.race([
        Promise.all(children.map((c) => c.proc.exited)),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('shutdown timeout')), shutdownTimeout)
        ),
      ]);
    } catch {
      console.warn(`Shutdown timeout (${shutdownTimeout}ms) — forcing exit`);
      for (const child of children) {
        try {
          process.kill(child.proc.pid, 'SIGKILL');
        } catch {}
      }
    }
    console.log('✅ All processes stopped');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Wait for any child to exit (error case)
  try {
    await Promise.race(children.map((c) => c.proc.exited));
  } catch {
    await shutdown('CHILD_EXIT');
  }
}

startDev().catch(console.error);
