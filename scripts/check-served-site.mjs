#!/usr/bin/env node
/**
 * Asks a running copy of the site for its pages, with no browser: that the
 * server answers, that the files a page loads are there, and that settings
 * given when it was started reached both the server and the page.
 *
 *   node scripts/check-served-site.mjs http://127.0.0.1:3000
 *   node scripts/check-served-site.mjs http://127.0.0.1:3000 --guests-off http://127.0.0.1:3001
 *
 * The first address is a copy started with no keys. `--guests-off` names a
 * second copy started with PUBLIC_GUEST_EDITOR=0. The Build App workflow runs
 * this on the app's image before publishing it (Dockerfile); the pages opened
 * in a real browser are test/start (`pnpm test:start`).
 *
 * Exits 0 when every check passes, 1 with the list of what failed.
 */

const args = process.argv.slice(2);
const flag = args.indexOf("--guests-off");
const guestsOffOrigin = flag === -1 ? null : args[flag + 1];
const origin = args.find((arg, index) => !arg.startsWith("--") && (flag === -1 || index !== flag + 1));
if (!origin || (flag !== -1 && !guestsOffOrigin)) {
	console.error("usage: check-served-site.mjs <origin> [--guests-off <origin>]");
	process.exit(2);
}

/** How long a copy that was just started gets to answer its first request. */
const START_TIMEOUT_MS = 120_000;
const failures = [];

function check(ok, what) {
	console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
	if (!ok) failures.push(what);
}

async function get(base, path) {
	const response = await fetch(new URL(path, base), { redirect: "manual", signal: AbortSignal.timeout(60_000) });
	return { status: response.status, type: response.headers.get("content-type") ?? "", location: response.headers.get("location"), body: await response.text() };
}

async function waitFor(base) {
	const until = Date.now() + START_TIMEOUT_MS;
	let last = "no answer";
	while (Date.now() < until) {
		try {
			const { status } = await get(base, "/login");
			if (status === 200) return;
			last = `HTTP ${status}`;
		} catch (error) {
			last = error instanceof Error ? (error.cause?.code ?? error.message) : String(error);
		}
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
	throw new Error(`${base} did not serve /login within ${START_TIMEOUT_MS / 1000} s (${last})`);
}

/** The PUBLIC_* values a page hands the browser (lib/env/public-env.ts), or null when the page has none. */
function publicEnv(html) {
	const match = /globalThis\.__AE_PUBLIC_ENV__=Object\.assign\(globalThis\.__AE_PUBLIC_ENV__\|\|\{\},(\{.*?\})\);/.exec(html);
	if (!match) return null;
	try {
		return JSON.parse(match[1]);
	} catch {
		return null;
	}
}

/** The address of the icon a page names for the browser tab (src/routes/__root.tsx), or null when it names none. */
function tabIcon(html) {
	for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
		if (/\brel="icon"/.test(tag)) return /\bhref="([^"]+)"/.exec(tag)?.[1] ?? null;
	}
	return null;
}

/** Where a redirect leads, as path and query, whatever host it names. */
function target(base, location) {
	if (!location) return "(no Location header)";
	const url = new URL(location, base);
	return `${url.pathname}${url.search}`;
}

async function checkSite(base) {
	await waitFor(base);

	let guestPage = "";
	for (const path of ["/", "/guest", "/login", "/developers", "/licenses"]) {
		const page = await get(base, path);
		check(page.status === 200 && page.type.includes("text/html") && page.body.includes("Action Editor"), `${path} is a page (HTTP ${page.status})`);
		if (path === "/guest") guestPage = page.body;
	}

	// The page's own script, and a file the asset build put under public/.
	const script = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(guestPage)?.[1];
	if (script) {
		const file = await get(base, script);
		check(file.status === 200 && file.type.includes("javascript"), `the page's script ${script} is served (HTTP ${file.status}, ${file.type || "no type"})`);
	} else {
		check(false, "/guest names a script under /assets/");
	}
	const tools = await get(base, "/generated/director-browser-tools.json");
	let toolsParse = false;
	try {
		JSON.parse(tools.body);
		toolsParse = true;
	} catch {}
	check(tools.status === 200 && toolsParse, `a file from the asset build is served: /generated/director-browser-tools.json (HTTP ${tools.status})`);

	// The browser tab's icon: the one the page names, and the address asked for when a page names none.
	const icon = tabIcon(guestPage);
	if (icon) {
		const file = await get(base, icon);
		check(file.status === 200 && file.type.startsWith("image/"), `the page's icon ${icon} is served (HTTP ${file.status}, ${file.type || "no type"})`);
	} else {
		check(false, "/guest names an icon for the browser tab");
	}
	const favicon = await get(base, "/favicon.ico");
	check(favicon.status === 200 && favicon.type.startsWith("image/"), `/favicon.ico is served (HTTP ${favicon.status}, ${favicon.type || "no type"})`);

	const env = publicEnv(guestPage);
	check(Boolean(env?.PUBLIC_ASSET_VERSION), `the page hands the browser its settings (asset version ${env?.PUBLIC_ASSET_VERSION ?? "missing"})`);

	const missing = await get(base, "/no-such-page-here");
	check(missing.status === 404, `an address that is no page answers 404 (HTTP ${missing.status})`);

	// With no keys nobody is signed in: a signed-in address opens the guest editor.
	const app = await get(base, "/app");
	check(app.status === 307 && target(base, app.location) === "/guest", `/app sends a visitor to the guest editor (HTTP ${app.status} to ${target(base, app.location)})`);
}

async function checkGuestsOff(base) {
	await waitFor(base);
	const app = await get(base, "/app");
	const to = target(base, app.location);
	check(app.status === 307 && to === "/login?next=%2Fapp", `guests off, set at start: /app sends a visitor to sign in (HTTP ${app.status} to ${to})`);
	const login = await get(base, "/login");
	const env = publicEnv(login.body);
	check(env?.PUBLIC_GUEST_EDITOR === "0", `guests off, set at start: the page hands the browser PUBLIC_GUEST_EDITOR=${env?.PUBLIC_GUEST_EDITOR ?? "(missing)"}`);
}

try {
	await checkSite(origin);
	if (guestsOffOrigin) await checkGuestsOff(guestsOffOrigin);
} catch (error) {
	check(false, error instanceof Error ? error.message : String(error));
}

if (failures.length) {
	console.error(`\n${failures.length} check(s) failed.`);
	process.exit(1);
}
console.log("\nEvery check passed.");
