import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean((globalThis as { process?: { env?: { CI?: string } } }).process?.env?.CI);

export default defineConfig({
    testDir: './e2e',
    testIgnore: '**/webmcp-real.spec.ts',
    fullyParallel: true,
    forbidOnly: isCI,
    retries: isCI ? 2 : 0,
    workers: isCI ? 1 : undefined,
    reporter: 'html',
    use: {
        baseURL: 'http://localhost:5173',
        trace: 'on-first-retry',
        screenshot: 'only-on-failure',
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
        {
            name: 'firefox',
            use: { ...devices['Desktop Firefox'] },
            grepInvert: /\(chromium only\)/,
        },
        {
            name: 'webkit',
            use: { ...devices['Desktop Safari'] },
            grepInvert: /\(chromium only\)/,
        },
        {
            name: 'mobile-chrome',
            use: { ...devices['Pixel 5'] },
            grepInvert: /\(chromium only\)/,
        },
    ],
    webServer: {
        command: 'bun run dev',
        url: 'http://localhost:5173',
        reuseExistingServer: !isCI,
        timeout: 30000,
    },
});
