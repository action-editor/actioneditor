import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, test } from "@playwright/test";
import { MISSING_ASSET_SCRIPT, PAGE_FAILED_GLOBAL, PAGE_STARTED_GLOBAL } from "@/lib/util/missing-asset-recovery";

/**
 * A page whose built file was missing while a publish went out
 * (lib/util/missing-asset-recovery.ts), in a real browser with its real HTTP
 * cache: the server hands out 404s with the year-long header AI Studio sends.
 */

const YEAR = "public, max-age=31536000, immutable";
const START = `window.${PAGE_STARTED_GLOBAL}=true;document.getElementById("s").textContent="started";`;

let server: Server;
let origin: string;
/** Per test: which files are missing now, and how often each address was asked for. */
let missing: Set<string>;
let asked: Map<string, number>;
let recovery: boolean;

const FILES: Record<string, string> = {
	"/assets/entry.js": `import "./dep.js";${START}`,
	"/assets/dep.js": "export const dep = 1;",
	"/assets/lazy.js": "export const lazy = 1;",
	"/assets/page.css": "#s{color:rgb(1, 2, 3)}",
};

test.beforeEach(async () => {
	missing = new Set();
	asked = new Map();
	recovery = true;
	server = createServer((req, res) => {
		const path = (req.url ?? "/").split("?")[0];
		asked.set(path, (asked.get(path) ?? 0) + 1);
		if (path.startsWith("/assets/")) {
			const ok = FILES[path] !== undefined && !missing.has(path);
			res.writeHead(ok ? 200 : 404, { "content-type": path.endsWith(".css") ? "text/css" : "text/javascript", "cache-control": YEAR });
			res.end(ok ? FILES[path] : "");
			return;
		}
		if (path !== "/") {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
		res.end(`<!doctype html><html><head>${recovery ? `<script>${MISSING_ASSET_SCRIPT}</script>` : ""}
<link rel="icon" href="data:,"><link rel="stylesheet" href="/assets/page.css"><link rel="modulepreload" href="/assets/entry.js"></head>
<body><p id="s">Loading…</p><script type="module" src="/assets/entry.js"></script></body></html>`);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
});

const state = (page: Page) => page.locator("#s");

test("a browser that kept a 404 is stuck without the script, and starts with it", async ({ page }) => {
	// The visit during the publish, on a page without the script.
	recovery = false;
	missing.add("/assets/dep.js");
	await page.goto(origin);
	await expect(state(page)).toHaveText("Loading…");
	// The file is live now; an ordinary visit still gets the kept 404.
	missing.clear();
	await page.goto(origin);
	await page.waitForTimeout(500);
	await expect(state(page)).toHaveText("Loading…");
	expect(asked.get("/assets/dep.js")).toBe(1);

	recovery = true;
	await page.goto(origin);
	await expect(state(page)).toHaveText("started", { timeout: 15_000 });
});

test("a visit during the publish waits for the file, then starts by itself", async ({ page }) => {
	missing.add("/assets/entry.js");
	await page.goto(origin);
	await page.waitForTimeout(1_000);
	await expect(state(page)).toHaveText("Loading…");
	missing.clear();
	await expect(state(page)).toHaveText("started", { timeout: 20_000 });
	expect(asked.get("/")).toBe(2);
});

test("a running page is never reloaded, and its own Reload gets the file", async ({ page }) => {
	missing.add("/assets/lazy.js");
	await page.goto(origin);
	await expect(state(page)).toHaveText("started");
	const load = () => page.evaluate(async () => import(`${location.origin}/assets/lazy.js`).then(() => "ok", () => "failed"));
	// As a lazy part of the page fails: nobody catches it.
	await page.evaluate(() => void setTimeout(() => void import(`${location.origin}/assets/lazy.js`), 0));
	await expect.poll(() => asked.get("/assets/lazy.js") ?? 0).toBeGreaterThan(1);
	missing.clear();
	await page.waitForTimeout(6_500);
	expect(asked.get("/")).toBe(1);
	await page.evaluate(() => location.reload());
	await page.waitForLoadState("load");
	await expect(state(page)).toHaveText("started");
	expect(await load()).toBe("ok");
});

test("a page showing only the full-page error is reloaded once its file is back", async ({ page }) => {
	missing.add("/assets/lazy.js");
	await page.goto(origin);
	await expect(state(page)).toHaveText("started");
	// What reloadOnceForStaleDeploy leaves when the page's own code was missing.
	await page.evaluate((key) => {
		(window as unknown as Record<string, unknown>)[key] = Date.now();
		setTimeout(() => void import(`${location.origin}/assets/lazy.js`), 0);
	}, PAGE_FAILED_GLOBAL);
	await expect.poll(() => asked.get("/assets/lazy.js") ?? 0).toBeGreaterThan(0);
	missing.clear();
	await expect.poll(() => asked.get("/"), { timeout: 15_000 }).toBe(2);
	await page.waitForTimeout(500);
	expect(await page.evaluate(() => import(`${location.origin}/assets/lazy.js`).then(() => "ok", () => "failed"))).toBe("ok");
});

test("a missing stylesheet is put back on a running page without a reload", async ({ page }) => {
	missing.add("/assets/page.css");
	await page.goto(origin);
	await expect(state(page)).toHaveText("started");
	missing.clear();
	await expect(state(page)).toHaveCSS("color", "rgb(1, 2, 3)", { timeout: 15_000 });
	expect(asked.get("/")).toBe(1);
});

test("a stylesheet whose import from another site is refused is not put on the page again", async ({ page }) => {
	// The stylesheet itself answers; what it imports (a font stylesheet, with no network) does not.
	await page.route("**/assets/page.css", (route) =>
		route.fulfill({ status: 200, contentType: "text/css", body: `@import url("https://fonts.example.invalid/css2?family=Inter");${FILES["/assets/page.css"]}` }),
	);
	await page.route("https://fonts.example.invalid/**", (route) => route.abort("blockedbyclient"));
	await page.goto(origin);
	await expect(state(page)).toHaveText("started");
	await expect(state(page)).toHaveCSS("color", "rgb(1, 2, 3)");
	// Longer than one round of the script (it waits 3 s after the page loads).
	await page.waitForTimeout(8_000);
	expect(await page.locator('link[rel="stylesheet"]').count()).toBe(1);
	expect(asked.get("/")).toBe(1);
});

test("a page that cannot start stops reloading after 3 tries", async ({ page }) => {
	// Every file answers, yet the page never starts: the preload names a file that comes and goes.
	missing.add("/assets/dep.js");
	await page.route("**/assets/dep.js", (route) =>
		route.request().resourceType() === "fetch" ? route.fulfill({ status: 200, contentType: "text/javascript", body: "" }) : route.fulfill({ status: 404, body: "" }),
	);
	await page.goto(origin);
	await page.waitForTimeout(20_000);
	expect(asked.get("/")).toBe(4);
});

test("a page with nothing missing asks for each file once", async ({ page }) => {
	await page.goto(origin);
	await expect(state(page)).toHaveText("started");
	await page.waitForTimeout(500);
	expect([...asked.entries()].filter(([, n]) => n > 1)).toEqual([]);
});
