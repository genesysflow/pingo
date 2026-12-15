// W0 spike: builds the app plus the docs spike page, to measure the lazy editor chunk against the app bundle.
import { defineConfig, mergeConfig } from 'vite';
import base from './vite.config';
import { fileURLToPath } from 'node:url';
export default mergeConfig(
  base,
  defineConfig({
    build: {
      outDir: 'dist-spike',
      rollupOptions: {
        input: {
          app: fileURLToPath(new URL('./index.html', import.meta.url)),
          docs: fileURLToPath(new URL('./spike/docs.html', import.meta.url)),
        },
      },
    },
  }),
);
