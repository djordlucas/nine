import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

// UI v2 builds into internal/webui2/dist, embedded by internal/webui2 and
// served when [webui] ui = "v2". Same stack as web/ (preact + vite), which
// stays the v1 app. `npm run dev` proxies the API to a daemon on :8080.
export default defineConfig({
  plugins: [preact()],
  build: {
    outDir: '../internal/webui2/dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8080',
      '/ws': { target: 'ws://localhost:8080', ws: true },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
