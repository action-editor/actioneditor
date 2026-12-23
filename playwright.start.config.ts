import { defineConfig, devices } from "@playwright/test";
import { NO_GUESTS_ORIGIN, NO_GUESTS_PORT, ORIGIN, START_PORT } from "./test/start/servers";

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
 *
 * The build is started twice (test/start/servers.ts): as it ships, and on the
 * next port with guests off, because a signed-in address sends a visitor who
 * is not signed in to the guest editor in the first and to sign in in the
 * second (src/routes/workspace/route.tsx).
 */

/** One copy of the build on `port`, with no keys. `env` is what this copy sets differently. */
function server(port: number, origin: string, env: Record<string, string>) {
	return {
		command: "node .output/server/index.mjs",
		url: `${origin}/login`,
		// A server left running by hand (the same command) is used as it is.
		reuseExistingServer: !process.env.CI,
		timeout: 60_000,
		stdout: "pipe" as const,
		stderr: "pipe" as const,
		env: {
			NODE_ENV: "production",
			PORT: String(port),
			HOST: "127.0.0.1",
			NITRO_HOST: "127.0.0.1",
			NITRO_PORT: String(port),
			ACTION_EDITOR_ANY_HOST: "1",
			// Never a real project's, whatever the shell holds.
			SUPABASE_URL: "",
			SUPABASE_SERVICE_ROLE_KEY: "",
			AE_SUPABASE_SERVICE_ROLE_KEY: "",
			CRON_SECRET: "",
			...env,
		},
	};
}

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
	webServer: [
		server(START_PORT, ORIGIN, { PUBLIC_GUEST_EDITOR: "1" }),
		server(NO_GUESTS_PORT, NO_GUESTS_ORIGIN, { PUBLIC_GUEST_EDITOR: "0" }),
	],
	projects: [{ name: "start" }],
});
