import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // Pin IPv4 — default binds ::1-only on Windows, breaking ws://127.0.0.1 clients
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/ws': {
        // Pin IPv4 — Bun.serve binds 0.0.0.0; Node may resolve localhost → ::1
        target: 'ws://127.0.0.1:9001',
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
