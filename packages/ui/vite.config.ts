import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        configure: (proxy) => {
          proxy.on('error', (_err, _req, res) => {
            if ('writeHead' in res && !res.headersSent) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'COORDINATOR_OFFLINE', message: 'Local Coordinator is not running.' }));
            }
          });
        },
      },
      '/ws': {
        target: 'ws://127.0.0.1:4000',
        ws: true,
        configure: (proxy) => {
          proxy.on('error', (_err, _req, socket) => {
            if ('destroy' in socket && typeof socket.destroy === 'function') {
              socket.destroy();
            }
          });
        },
      },
    },
  },
});
