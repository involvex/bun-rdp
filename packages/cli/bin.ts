#!/usr/bin/env bun
/**
 * bun-rdp CLI entry point
 *
 * Commands:
 *   bun-rdp start          Start server & web-ui dev mode (or production if build exists)
 *   bun-rdp server         Start the RDP server only
 *   bun-rdp client         Start the headless CLI client
 *   bun-rdp build          Build server binary and web-ui bundle
 */
import { $ } from 'bun';

const args = process.argv.slice(2);
const cmd = args[0] ?? 'start';

switch (cmd) {
  case 'start':
  case 'dev': {
    console.log('🚀 Starting bun-rdp (server + web-ui)…');
    await $`bun run dev`;
    break;
  }
  case 'server': {
    console.log('🖥️ Starting bun-rdp server…');
    await $`bun run server/index.ts`;
    break;
  }
  case 'client': {
    console.log('💻 Starting bun-rdp headless client…');
    await $`bun run client/index.ts`;
    break;
  }
  case 'build': {
    console.log('📦 Building bun-rdp release bundle…');
    await $`bun run scripts/build.ts`;
    break;
  }
  case '--help':
  case '-h':
  case 'help': {
    console.log(`
  bun-rdp CLI

  Usage:
    bun-rdp <command>

  Commands:
    start      Start dev server and web-ui
    server     Start the RDP server backend
    client     Start the headless Bun client
    build      Build production binaries and assets
    help       Display this help message
    `);
    break;
  }
  default: {
    console.error(`Unknown command: ${cmd}\nRun 'bun-rdp help' for usage.`);
    process.exit(1);
  }
}
