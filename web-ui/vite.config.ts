import { defineConfig } from 'vite';

const HOST = process.env.HOST ?? '127.0.0.1';

export default defineConfig({
  server: {
    // Pin IPv4 — default binds ::1-only on Windows, breaking ws://127.0.0.1 clients
    host: HOST,
    port: 5173,
    proxy: {
      '/ws': {
        // Pin IPv4 — Bun.serve binds 0.0.0.0; Node may resolve localhost → ::1
        target: `ws://${HOST}:9001`,
        ws: true,
        configure: (proxy) => {
          proxy.on('error', (err) => {
            console.error('[vite-proxy] WS proxy error:', err.message);
          });
        },
      },
    },
  },
  build: {
    outDir: '../dist/web-ui',
  },
});
