import { defineConfig, devices } from '@playwright/test';

// Runs inside e2e/compose.yaml against the runtime image (adr/web-ui.md §8):
// one phone and one desktop viewport.
export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/wait-for-nine.ts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  // Shared CI runners stall for seconds at a time under load — a turn can sit
  // behind the ~20s scripted "slow" reply from conversations.spec.ts while
  // the daemon runs one turn at a time, and the heavier desktop tests late in
  // the run are the ones that feel it. Tests and assertions therefore get a
  // longer leash there than on a local machine.
  timeout: process.env.CI ? 300_000 : 30_000,
  expect: { timeout: process.env.CI ? 120_000 : 5_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.NINE_E2E_URL ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'phone', use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
  ],
});
