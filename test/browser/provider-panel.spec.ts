import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The editor's AI accounts panel in a real browser, with the server faked and a provider no
 * code names ("Acme"): an account with no key says where to connect one; a connected one lists
 * what its descriptor names, page by page, searches, and copies an entry into the library; the
 * Generate form is drawn from the model's fields, refuses an empty required field, picks an
 * avatar from the same grid, shows the vendor's price, starts the job and lists its file with
 * the training note. Tabs work from the keyboard. Then axe (WCAG 2.2 A/AA) on the grid and on
 * the form, in light and dark, with the app's own stylesheet.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let bundle: SpecBundle;
let css: string;

/** The app's stylesheet, compiled with Tailwind's PostCSS plugin. */
async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	const out = await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from });
	return out.css;
}

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "provider-panel-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("provider-panel"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

// A 1x1 PNG, so tiles have a picture without asking any vendor for one.
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const descriptor = (browse: unknown[], capabilities = ["video.generate", "account.browse"]) => ({
	capabilities,
	credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
	keysUrl: "https://acme.example/keys",
	credentialScope: "user",
	outputPolicy: { trainingExcluded: true, reason: "Third-party output.", aiDisclosure: true },
	browse,
});

const PROVIDERS = [
	{
		id: "acme",
		label: "Acme",
		summary: "Avatar videos on your own Acme account.",
		descriptor: descriptor([
			{ kind: "avatars", label: "Avatars", media: "image", importable: false, pickable: true, searchable: true },
			{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false },
			{ kind: "voices", label: "Voices", media: "audio", importable: false, pickable: true },
		]),
		connection: { provider: "acme", hint: "…a91f", account: { label: "ada@example.com" }, status: "ok", lastError: null, lastVerifiedAt: null, createdAt: "2026-12-01T00:00:00Z" },
	},
	{
		id: "bolt",
		label: "Bolt",
		summary: "Images and clips on your own Bolt account.",
		descriptor: descriptor([{ kind: "generations", label: "Generations", media: "image", importable: true, pickable: false }]),
		connection: null,
	},
];

const MODELS = [
	{
		id: "talking",
		label: "Talking avatar",
		output: "video",
		about: "An avatar says your script.",
		fields: [
			{ key: "script", label: "Script", type: "textarea", required: true, max: 200 },
			{ key: "avatar_id", label: "Avatar", type: "browse", browseKind: "avatars", required: true },
			{ key: "aspect_ratio", label: "Aspect ratio", type: "select", required: true, options: [{ value: "16:9", label: "Wide" }, { value: "9:16", label: "Tall" }] },
			{ key: "seconds", label: "Seconds", type: "number", min: 1, max: 30, default: 5, help: "How long the clip runs." },
			{ key: "captions", label: "Burn in captions", type: "boolean" },
		],
	},
	{ id: "still", label: "Still", output: "image", fields: [{ key: "prompt", label: "Prompt", type: "text", required: true }] },
];

const FILE = { mediaId: "lib_1", url: PIXEL, name: "Launch clip.png", mediaType: "image", mime: "image/png" };

/** A stand-in for the provider routes that remembers what was asked. */
async function fakeApi(page: Page) {
	const seen = { browse: [] as string[], imports: [] as unknown[], generate: [] as Array<{ estimate: boolean; body: Record<string, unknown> }>, jobReads: 0 };
	const json = (route: Parameters<Parameters<Page["route"]>[1]>[0], body: unknown, status = 200) =>
		route.fulfill({ status, contentType: "application/json", headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
	await page.route(`${HARNESS_ORIGIN}/api/user/provider-credentials`, (route) => json(route, { providers: PROVIDERS }));
	await page.route(`${HARNESS_ORIGIN}/api/providers/acme/browse**`, (route) => {
		const q = new URL(route.request().url()).searchParams;
		seen.browse.push(q.toString());
		const kind = q.get("kind");
		if (kind === "avatars") {
			if (q.get("q")) return json(route, { items: [{ id: "av_9", kind, name: `Found ${q.get("q")}`, thumbnailUrl: PIXEL }] });
			if (q.get("cursor") === "p2") return json(route, { items: [{ id: "av_3", kind, name: "Cleo", thumbnailUrl: PIXEL, meta: { gender: "female" } }] });
			return json(route, {
				items: [
					{ id: "av_1", kind, name: "Ana", thumbnailUrl: PIXEL, meta: { gender: "female", premium: true } },
					{ id: "av_2", kind, name: "Ben", thumbnailUrl: PIXEL, status: "processing" },
				],
				nextCursor: "p2",
			});
		}
		if (kind === "videos") return json(route, { items: [{ id: "v_1", kind, name: "Launch clip", thumbnailUrl: PIXEL, durationSec: 75 }] });
		return json(route, { items: [] });
	});
	await page.route(`${HARNESS_ORIGIN}/api/providers/acme/import`, (route) => {
		seen.imports.push(route.request().postDataJSON());
		return json(route, { ok: true, file: FILE, alreadyImported: false });
	});
	await page.route(`${HARNESS_ORIGIN}/api/providers/acme/models`, (route) => json(route, { models: MODELS }));
	await page.route(`${HARNESS_ORIGIN}/api/providers/acme/generate**`, (route) => {
		const estimate = new URL(route.request().url()).searchParams.get("estimate") === "1";
		seen.generate.push({ estimate, body: route.request().postDataJSON() as Record<string, unknown> });
		return estimate ? json(route, { estimate: { amount: 12, unit: "credits" } }) : json(route, { ok: true, jobId: "job_1", requestId: "r_1", status: "running" });
	});
	await page.route(`${HARNESS_ORIGIN}/api/providers/jobs/job_1`, (route) => {
		seen.jobReads++;
		return json(route, { status: "done", files: [FILE] });
	});
	return seen;
}

/** Opens the harness page, fakes the API (after the harness's own catch-all, so it wins) and mounts the panel. */
async function open(page: Page, theme: "light" | "dark") {
	await gotoHarness(page);
	await page.evaluate(() => sessionStorage.clear());
	const seen = await fakeApi(page);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__providerPanel?.mount)).toBe("function");
	await page.evaluate((t) => window.__providerPanel.mount(t), theme);
	return seen;
}

async function fillForm(page: Page) {
	await page.getByRole("tab", { name: "Generate" }).click();
	await expect(page.getByLabel("What to make")).toBeVisible();
	await page.getByLabel(/^Script/).fill("Hello from the launch.");
	await page.getByRole("button", { name: "Choose from Acme" }).click();
	await page.getByRole("button", { name: "Choose: Ana" }).click();
}

test("an account's lists page, search and import, and an account with no key says where to connect one", async ({ page }) => {
	await page.setViewportSize({ width: 900, height: 1100 });
	const seen = await open(page, "light");

	await expect(page.getByRole("tab", { name: "Acme" })).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("tab", { name: /Bolt.*not connected/ })).toBeVisible();
	await expect(page.getByRole("tab", { name: "Avatars" })).toHaveAttribute("aria-selected", "true");
	const avatars = page.getByRole("list", { name: "Avatars" });
	await expect(avatars.getByRole("listitem")).toHaveCount(2);
	await expect(avatars).toContainText("processing");
	await expect(avatars).toContainText("premium");
	// A list that is only picked from offers no import.
	await expect(page.getByRole("button", { name: /Add to library/ })).toHaveCount(0);

	await page.getByRole("button", { name: "Load more" }).click();
	await expect(avatars.getByRole("listitem")).toHaveCount(3);
	await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
	expect(seen.browse.some((q) => q.includes("cursor=p2"))).toBe(true);

	await page.getByRole("searchbox", { name: "Search Avatars" }).fill("cat");
	await expect(avatars.getByRole("listitem")).toHaveCount(1);
	await expect(avatars.getByRole("listitem")).toHaveText(/Found cat/);

	// The lists are tabs a keyboard can move through.
	await page.getByRole("tab", { name: "Avatars" }).focus();
	await page.keyboard.press("ArrowRight");
	await expect(page.getByRole("tab", { name: "Videos" })).toBeFocused();
	await expect(page.getByRole("tab", { name: "Videos" })).toHaveAttribute("aria-selected", "true");
	const videos = page.getByRole("list", { name: "Videos" });
	await expect(videos.getByRole("listitem")).toContainText("1:15");
	await page.getByRole("button", { name: "Add to library: Launch clip" }).click();
	await expect(videos).toContainText("In your library");
	expect(seen.imports).toEqual([{ kind: "videos", id: "v_1" }]);

	await page.getByRole("tab", { name: "Voices" }).click();
	await expect(page.getByText("No Voices in your Acme account yet.")).toBeVisible();

	// No key: the way to the Keys window, and no request to that account's routes.
	await page.getByRole("tab", { name: /Bolt/ }).click();
	await expect(page.getByRole("heading", { name: "Connect your Bolt key" })).toBeVisible();
	await expect(page.getByText(/kept encrypted on your account/)).toBeVisible();
	await page.getByRole("button", { name: "Open Keys" }).click();
	expect(await page.evaluate(() => window.__providerPanel.asked)).toEqual(["bolt"]);
});

test("the form is drawn from the model's fields, checks them, prices and starts the job, and lists its file", async ({ page }) => {
	await page.setViewportSize({ width: 900, height: 1400 });
	const seen = await open(page, "light");
	await page.getByRole("tab", { name: "Generate" }).click();
	await expect(page.getByText(/runs on your own Acme account/)).toBeVisible();

	// An empty required field stops the submit and is named.
	await page.getByRole("button", { name: "Generate with Acme" }).click();
	await expect(page.getByText("Some fields need a look before this can start.")).toBeVisible();
	await expect(page.getByText("Fill this in.")).toBeVisible();
	await expect(page.getByText("Choose one.")).toBeVisible();
	await expect(page.getByLabel(/^Script/)).toBeFocused();
	expect(seen.generate).toEqual([]);

	await fillForm(page);
	await expect(page.locator("[data-provider-picked='avatar_id']")).toHaveText("Ana");
	await page.getByLabel(/^Seconds/).fill("8");
	await page.getByLabel("Burn in captions").check();

	await page.getByRole("button", { name: "Check the price" }).click();
	await expect(page.getByText("Acme says this costs about 12 credits, charged on your own Acme account.")).toBeVisible();

	await page.getByRole("button", { name: "Generate with Acme" }).click();
	const input = { script: "Hello from the launch.", avatar_id: "av_1", aspect_ratio: "16:9", seconds: 8, captions: true };
	await expect.poll(() => seen.generate.length).toBe(2);
	expect(seen.generate[0]).toEqual({ estimate: true, body: { model: "talking", input } });
	expect(seen.generate[1].estimate).toBe(false);
	expect(seen.generate[1].body).toMatchObject({ model: "talking", input });
	expect(typeof seen.generate[1].body.idempotencyKey).toBe("string");

	// The job is read until it settles; its file is in the library with the training note.
	const jobs = page.getByRole("region", { name: "Made this session" });
	await expect(jobs.getByText("Done: 1 file in your library")).toBeVisible({ timeout: 10_000 });
	await expect(jobs.getByRole("img", { name: "Launch clip.png" })).toBeVisible();
	await expect(jobs.getByText("Made with Acme: cannot be used to train models.")).toBeVisible();
	expect(seen.jobReads).toBe(1);
	// The job id is kept for the session, never a vendor's address.
	const kept = await page.evaluate(() => sessionStorage.getItem("ae-provider-jobs") ?? "");
	expect(kept).toContain("job_1");
	expect(kept).not.toContain("acme.example");
});

async function expectNoSeriousFindings(page: Page, name: string) {
	await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY), null, { timeout: 10_000 });
	const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
	const shot = test.info().outputPath(`${name}.png`);
	await page.screenshot({ path: shot, fullPage: true });
	await test.info().attach(name, { path: shot, contentType: "image/png" });
	const serious = results.violations
		.filter((v) => v.impact === "critical" || v.impact === "serious")
		.map((v) => `[${v.impact}] ${v.id}: ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("").trim() ?? ""}`).join("\n")}`);
	expect(serious, `critical/serious axe findings in ${name}`).toEqual([]);
}

for (const theme of ["light", "dark"] as const) {
	test(`the grid, the form and a finished job have no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 900, height: 1400 });
		await open(page, theme);
		await expect(page.getByRole("list", { name: "Avatars" }).getByRole("listitem")).toHaveCount(2);
		await expectNoSeriousFindings(page, `provider-panel-grid-${theme}`);

		await page.getByRole("tab", { name: "Generate" }).click();
		await page.getByRole("button", { name: "Generate with Acme" }).click();
		await expect(page.getByText("Fill this in.")).toBeVisible();
		await fillForm(page);
		await page.getByRole("button", { name: "Generate with Acme" }).click();
		await expect(page.getByText("Made with Acme: cannot be used to train models.")).toBeVisible({ timeout: 10_000 });
		await expectNoSeriousFindings(page, `provider-panel-form-${theme}`);

		await page.getByRole("tab", { name: /Bolt/ }).click();
		await expect(page.getByRole("heading", { name: "Connect your Bolt key" })).toBeVisible();
		await expectNoSeriousFindings(page, `provider-panel-connect-${theme}`);
	});
}

test("on a phone the lists and the form fit the screen", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, "light");
	await expect(page.getByRole("list", { name: "Avatars" }).getByRole("listitem")).toHaveCount(2);
	const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	expect(await overflow(), "the grid does not scroll sideways").toBeLessThanOrEqual(1);
	await page.getByRole("tab", { name: "Generate" }).click();
	await expect(page.getByLabel("What to make")).toBeVisible();
	expect(await overflow(), "the form does not scroll sideways").toBeLessThanOrEqual(1);
});
