import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const backend = process.env.PINGO_BACKEND_URL ?? 'http://127.0.0.1:8090';
export default defineConfig({
  resolve: {
    alias: {
      'mediapipe-wasm': fileURLToPath(new URL('./node_modules/@mediapipe/tasks-vision/wasm', import.meta.url)),
    },
  },
  optimizeDeps: {
    exclude: ['mediapipe-wasm'],
    // Only the blur worker imports MediaPipe, and only the lazily loaded Outline importer imports fflate, so
    // the startup scan misses both. Discovering one on first use makes the dev server reload the page and drop
    // the call or the import in progress.
    include: ['@mediapipe/tasks-vision', 'fflate'],
  },
  plugins: [
    svelte(),
    {
      // The desktop app suppresses noise natively; don't ship the browser model with it.
      name: 'pingo-desktop-without-browser-denoise',
      apply: 'build',
      writeBundle(options) {
        if (process.env.TAURI_ENV_PLATFORM && options.dir)
          rmSync(join(options.dir, 'denoise'), { recursive: true, force: true });
      },
    },
  ],
  server: { proxy: {
    '/api': { target: backend, ws: true },
    '/rtc': { target: backend, ws: true },
    '/live': { target: backend, ws: true },
    // GitHub's sign-in redirect and webhooks (crates/pingo-server/src/github.rs).
    '/github/callback': { target: backend },
    '/github/webhook': { target: backend },
  } },
  test: { include: ['tests/**/*.test.ts'] },
});
