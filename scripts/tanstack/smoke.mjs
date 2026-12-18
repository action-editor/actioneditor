#!/usr/bin/env node
/**
 * Opens pages of the TanStack Start build in a real browser and reports what
 * went wrong while each one loaded and hydrated: uncaught errors, console
 * errors, failed requests. Start the server first (`pnpm dev`).
 *
 *   node scripts/tanstack/smoke.mjs /guest?site=action-editor /login
 *   BASE=http://localhost:3000 SHOTS=/tmp/shots node scripts/tanstack/smoke.mjs /guest
 *   COOKIE="ae_session=…" node scripts/tanstack/smoke.mjs /app      (signed in)
 *
 * Exits 1 when any page had an uncaught error or did not hydrate.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const BASE = process.env.BASE || "http://localhost:3000";
const SHOTS = process.env.SHOTS;
const WAIT_MS = Number(process.env.WAIT_MS || 4000);
const paths = process.argv.slice(2);
if (paths.length === 0) {
	console.error("usage: smoke.mjs <path> [<path>...]");
	process.exit(2);
}
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
// COOKIE="name=value" opens the pages signed in (scripts/tanstack/dev-session-cookie.ts prints one).
if (process.env.COOKIE) {
	const eq = process.env.COOKIE.indexOf("=");
	await context.addCookies([
		{ name: process.env.COOKIE.slice(0, eq), value: process.env.COOKIE.slice(eq + 1), url: BASE },
	]);
	// Signed in, the pages are a real account's. The check only looks: nothing
	// but reads leaves the browser (no autosave, no presence), so this tab is
	// not offered work meant for a person's tab.
	// WRITES=1 lets writes through, for an account made for testing.
	if (process.env.WRITES !== "1") {
		await context.route("**/*", (route) => {
			const method = route.request().method();
			return method === "GET" || method === "HEAD" ? route.continue() : route.abort("blockedbyclient");
		});
	}
}
const readOnly = Boolean(process.env.COOKIE) && process.env.WRITES !== "1";
let failed = false;
for (const [i, path] of paths.entries()) {
	const page = await context.newPage();
	const pageErrors = [];
	const consoleErrors = [];
	const badRequests = [];
	page.on("pageerror", (err) => pageErrors.push(err.message.split("\n")[0]));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text().split("\n")[0].slice(0, 300));
	});
	page.on("response", (res) => {
		const url = new URL(res.url());
		if (res.status() >= 400 && url.origin === BASE) badRequests.push(`${res.status()} ${url.pathname}`);
	});
	page.on("requestfailed", (req) => {
		// A write this check itself held back is not a failure of the page.
		if (readOnly && req.method() !== "GET" && req.method() !== "HEAD") return;
		badRequests.push(`failed ${new URL(req.url()).pathname}`);
	});

	let status = 0;
	try {
		const response = await page.goto(BASE + path, { waitUntil: "load", timeout: 120_000 });
		status = response?.status() ?? 0;
		await page.waitForTimeout(WAIT_MS);
	} catch (err) {
		pageErrors.push(`navigation: ${err.message.split("\n")[0]}`);
	}
	// The router is on the window once the page has hydrated.
	const hydrated = await page.evaluate(() => Boolean(window.__TSR_ROUTER__)).catch(() => false);
	const finalUrl = page.url().replace(BASE, "");
	const title = await page.title().catch(() => "");
	if (SHOTS) await page.screenshot({ path: join(SHOTS, `page${i + 1}.png`) }).catch(() => {});

	console.log(`\n${status} ${path}${finalUrl !== path ? ` → ${finalUrl}` : ""}  "${title}"  hydrated=${hydrated}`);
	const unique = (list) => [...new Set(list)];
	for (const e of unique(pageErrors)) console.log(`  uncaught: ${e}`);
	for (const e of unique(consoleErrors).slice(0, 12)) console.log(`  console: ${e}`);
	for (const e of unique(badRequests).slice(0, 12)) console.log(`  request: ${e}`);
	if (pageErrors.length || !hydrated) failed = true;
	await page.close();
}
await browser.close();
process.exit(failed ? 1 : 0);
