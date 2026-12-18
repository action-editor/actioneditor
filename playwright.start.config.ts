import { defineConfig, devices } from "@playwright/test";

/**
 * Pages of the TanStack Start build, opened in a real Chromium from the
 * server the build wrote. The site is hosted from this build (HighLevel AI
 * Studio builds the same code), and nothing else in CI starts it: the specs
 * under test/browser bundle single components and never ask a server for a
 * page.
 *
 *   pnpm build:start     the build, into .output/ (once, and after a change)
 *   pnpm test:start      starts .output/server/index.mjs and runs test/start
 *
 * The server gets no keys: Supabase is not configured, so this covers what a
 * visitor who is not signed in sees, and that signed-in addresses turn them
 * away. `ACTION_EDITOR_ANY_HOST=1` makes localhost the Action Editor site, as
 * the AI Studio export does for its preview and publish addresses
 * (sites/action-editor/host.ts).
 */
const PORT = Number(process.env.START_PORT || 3200);
const ORIGIN = `http://127.0.0.1:${PORT}`;

export default defineConfig({
	testDir: "test/start",
	testMatch: /.*\.spec\.ts$/,
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	workers: process.env.CI ? undefined : 2,
	reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never", outputFolder: "playwright-report-start" }]] : [["list"]],
	// The guest editor is the whole editor: its first load on a cold server is slow.
	timeout: 90_000,
	expect: { timeout: 15_000 },
	use: { ...devices["Desktop Chrome"], baseURL: ORIGIN },
	webServer: {
		command: "node .output/server/index.mjs",
		url: `${ORIGIN}/login`,
		// A server left running by hand (the same command) is used as it is.
		reuseExistingServer: !process.env.CI,
		timeout: 60_000,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			NODE_ENV: "production",
			PORT: String(PORT),
			HOST: "127.0.0.1",
			NITRO_HOST: "127.0.0.1",
			NITRO_PORT: String(PORT),
			ACTION_EDITOR_ANY_HOST: "1",
			// Never a real project's, whatever the shell holds.
			SUPABASE_URL: "",
			SUPABASE_SERVICE_ROLE_KEY: "",
			AE_SUPABASE_SERVICE_ROLE_KEY: "",
			CRON_SECRET: "",
		},
	},
	projects: [{ name: "start" }],
});
