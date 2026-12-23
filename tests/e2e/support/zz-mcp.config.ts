import { defineConfig, devices } from "@playwright/test";
export default defineConfig({ testDir: ".", testMatch: ["zz-mcp-flow.spec.ts"], workers: 1, timeout: 120_000, expect: { timeout: 15_000 },
  outputDir: process.env.PWOUT, use: { launchOptions: { executablePath: "/opt/pw-browsers/chromium" }, ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, trace: "off", screenshot: "only-on-failure", video: "off" } });
