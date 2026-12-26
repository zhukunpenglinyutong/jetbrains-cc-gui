import { defineConfig } from '@playwright/test';

/**
 * Playwright configuration for the Codex steer browser run.
 *
 * It reuses the installed Chrome instead of Playwright's own browser bundle,
 * so the run needs no download and no global dependency. The project server
 * and the local base URL mirror the default configuration.
 */
const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 4183);
const baseURL = `http://127.0.0.1:${PORT}`;
const viteCommand = `"${process.execPath}" "${process.cwd()}/node_modules/vite/bin/vite.js"`;

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL,
    channel: 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `${viteCommand} --config vite.e2e.config.ts --host 127.0.0.1 --port ${PORT}`,
    cwd: process.cwd(),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    {
      name: 'chrome-desktop',
      use: { viewport: { width: 1280, height: 900 } },
    },
  ],
});
