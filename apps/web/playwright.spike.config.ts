// W0 spike: co-editing against the real server binary (built with `--features work-spike`).
// The test starts and kills the backend itself; Playwright only serves the spike page.
import { defineConfig } from '@playwright/test';
const port = process.env.PINGO_SPIKE_WEB_PORT ?? '5197';
export default defineConfig({
  outputDir: 'test-results/spike',
  testDir: './tests/spike',
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: `bunx vite --port ${port} --strictPort --host 127.0.0.1`,
    url: `http://127.0.0.1:${port}/spike/docs.html`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  reporter: 'list',
});
