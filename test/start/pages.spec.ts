import { expect, type Page, test } from "@playwright/test";
import { NO_GUESTS_ORIGIN } from "./servers";

/**
 * What a visitor who is not signed in gets from the TanStack Start build
 * (playwright.start.config.ts): each page is answered by the server, its
 * JavaScript runs without an uncaught error, and the router takes the page
 * over (hydration). A page that renders on the server and then fails in the
 * browser looks right in a screenshot and does nothing when clicked, which is
 * why each test waits for the router and not for the HTML alone.
 */

/** Opens `address` and returns the server's status for it, with uncaught errors collected into `errors`. */
async function open(page: Page, address: string, errors: string[]): Promise<number> {
	page.on("pageerror", (err) => errors.push(err.message.split("\n")[0]));
	const response = await page.goto(address, { waitUntil: "load" });
	// The router is on the window once the page has hydrated.
	await page.waitForFunction(() => Boolean((window as unknown as { __TSR_ROUTER__?: unknown }).__TSR_ROUTER__));
	return response?.status() ?? 0;
}

const PAGES: Array<{ address: string; title: RegExp; shows: string | RegExp }> = [
	{ address: "/login", title: /.+/, shows: /sign|log in|email/i },
	{ address: "/licenses", title: /Open source licenses/, shows: "MIT" },
	{ address: "/mcp/docs", title: /MCP Documentation/, shows: /MCP/ },
	{ address: "/developers", title: /Developer documentation/, shows: /seam/i },
];

for (const { address, title, shows } of PAGES) {
	test(`${address} is served and hydrates`, async ({ page }) => {
		const errors: string[] = [];
		expect(await open(page, address, errors)).toBe(200);
		await expect(page).toHaveTitle(title);
		await expect(page.locator("body")).toContainText(shows);
		expect(errors).toEqual([]);
	});
}

test("/ opens the guest editor, and /guest is the same page", async ({ page }) => {
	const errors: string[] = [];
	expect(await open(page, "/", errors)).toBe(200);
	expect(new URL(page.url()).pathname).toBe("/");
	await expect(page).toHaveTitle(/Action Editor/);
	// The editor itself, not only the page around it: its timeline toolbar is drawn by browser code.
	await expect(page.getByRole("button", { name: /add track/i })).toBeVisible({ timeout: 60_000 });
	expect(errors).toEqual([]);

	const again: string[] = [];
	expect(await open(page, "/guest", again)).toBe(200);
	await expect(page).toHaveTitle(/Action Editor/);
});

// Where /app sends a visitor who is not signed in is the workspace route's choice
// (src/routes/workspace/route.tsx): the guest editor while guests are on, as in the build as it ships.
test("a signed-in address opens the guest editor for a visitor who is not signed in", async ({ page }) => {
	const errors: string[] = [];
	expect(await open(page, "/app", errors)).toBe(200);
	expect(new URL(page.url()).pathname).toBe("/guest");
	expect(errors).toEqual([]);
});

// The same build with PUBLIC_GUEST_EDITOR=0, on its own port (./servers.ts).
test("with guests off, a signed-in address sends a visitor to sign in, with the way back", async ({ page }) => {
	const errors: string[] = [];
	expect(await open(page, `${NO_GUESTS_ORIGIN}/app`, errors)).toBe(200);
	const url = new URL(page.url());
	expect(url.origin).toBe(NO_GUESTS_ORIGIN);
	expect(url.pathname).toBe("/login");
	expect(url.searchParams.get("next")).toBe("/app");
	expect(errors).toEqual([]);
});

test("an address that is no page answers 404 with the site's own page", async ({ page }) => {
	const errors: string[] = [];
	expect(await open(page, "/no-such-page", errors)).toBe(404);
	expect(errors).toEqual([]);
});

test("route handlers answer: a scheduled route refuses while CRON_SECRET is unset", async ({ request }) => {
	// lib/cron/auth.ts: 503, not 401, so a missing secret is told apart from a wrong one.
	const res = await request.get("/api/cron/ghl-token-refresh");
	expect(res.status()).toBe(503);
});
