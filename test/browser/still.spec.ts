import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/** The still of a finished video, for the plan page and the emails: one of its own frames, small, and kept with the row it is of. */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "still-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("still"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

const FILES = "https://files.example";

/** A page of the app, with a storage of the person's own played, and `files` served in parts as a video host does. */
async function stage(page: Page, videos: Record<string, number>) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__still?.clip)).toBe("function");
	const files = new Map<string, Buffer>();
	for (const [name, darkUntil] of Object.entries(videos)) files.set(name, Buffer.from(await page.evaluate((dark) => window.__still.clip(dark), darkUntil)));
	await page.route(`${FILES}/**`, (route) => {
		const name = new URL(route.request().url()).pathname.slice(1);
		const all = files.get(name);
		if (!all) return route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "" });
		const [from, to] = (route.request().headers().range?.match(/bytes=(\d+)-(\d*)/) ?? []).slice(1).map((n) => (n ? Number(n) : all.length - 1));
		// Left out, Playwright would let the page read it.
		const headers = { "content-type": "video/webm", "accept-ranges": "bytes", "access-control-allow-origin": name === "closed.webm" ? "https://other.example" : "*" };
		if (from === undefined) return route.fulfill({ status: 200, headers, body: all });
		return route.fulfill({ status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to}/${all.length}` }, body: all.subarray(from, to + 1) });
	});
	const sent: Array<{ path: string; body: Record<string, unknown> | number }> = [];
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => {
		const { pathname } = new URL(route.request().url());
		const answers: Record<string, unknown> = {
			"/api/editor/shared-ghl-upload-target": { storage: "put", upload_url: `${HARNESS_ORIGIN}/api/put`, upload_method: "PUT", upload_headers: {}, file_url: `${FILES}/kept.jpg`, store: "own", upload_ref: "ref" },
			"/api/editor/record-direct-upload": { url: `${FILES}/kept.jpg` },
		};
		sent.push({ path: pathname, body: pathname === "/api/put" ? (route.request().postDataBuffer()?.length ?? 0) : (route.request().postDataJSON() as Record<string, unknown>) });
		return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answers[pathname] ?? { ok: true }) });
	});
	return sent;
}

test("a still is a small picture of a fifth into the video, or of later while that is one flat colour", async ({ page }) => {
	await stage(page, { "tour.webm": 0, "dark.webm": 1.5 });
	const still = (name: string) => page.evaluate((url) => window.__still.still(url), `${FILES}/${name}`);
	const tour = await still("tour.webm");
	expect(tour).toEqual({ type: "image/jpeg", size: [960, 540], corner: "100", square: "111", bytes: expect.any(Number) });
	expect(tour?.bytes).toBeLessThan(100_000);
	// Black at 0.8 seconds: the middle, which is blue.
	expect(await still("dark.webm")).toMatchObject({ corner: "001", square: "111" });
	// All of it black: what there is.
	const black = await page.evaluate(async () => URL.createObjectURL(new Blob([new Uint8Array(await window.__still.clip(9))], { type: "video/webm" })));
	expect(await page.evaluate((url) => window.__still.still(url), black)).toMatchObject({ corner: "000", square: "000" });
});

test("it is kept where the person's made videos go, and then named on the video's row", async ({ page }) => {
	const sent = await stage(page, { "tour.webm": 0 });
	await page.evaluate((url) => window.__still.keepStill("row-1", url), `${FILES}/tour.webm`);
	expect(sent.map((s) => s.path)).toEqual(["/api/editor/shared-ghl-upload-target", "/api/put", "/api/editor/record-direct-upload", "/api/pipeline-queue"]);
	expect(sent[0].body).toMatchObject({ filename: "still-row-1.jpg", contentType: "image/jpeg", made: true, sizeBytes: sent[1].body });
	expect(sent[2].body).toMatchObject({ kind: "thumbnail" });
	expect(sent[3].body).toEqual({ id: "row-1", stillUrl: `${FILES}/kept.jpg`, stillOf: `${FILES}/tour.webm` });
});

test("a video that is gone, or whose host lets no page read it, has none, and nothing is sent", async ({ page }) => {
	const sent = await stage(page, { "closed.webm": 0 });
	const said: string[] = [];
	page.on("console", (m) => m.type() === "warning" && said.push(m.text()));
	for (const name of ["gone.webm", "closed.webm"]) await page.evaluate((url) => window.__still.keepStill("row-1", url), `${FILES}/${name}`);
	expect(sent).toEqual([]);
	expect(said).toEqual(["[still] the video could not be read", "[still] the video could not be read"]);
});
