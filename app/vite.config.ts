import { defineConfig } from 'vite';

// В разработке API и WebSocket проксируются на сервер (server/, порт 8787).
// В бою приложение раздаёт сам сервер из app/dist — тот же адрес, прокси не нужен.
export default defineConfig({
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
    },
  },
  build: { outDir: 'dist', target: 'es2020', sourcemap: false },
});
