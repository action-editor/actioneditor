import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { build } from "esbuild";
import { buildBundleEntries } from "../../lib/source/bundle/format";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Guest mode in a real browser: the account panel beside the help button,
 * files kept on this computer (IndexedDB), templates saved on this device, and
 * the fetch guard that keeps a guest off the API. The guest page itself needs
 * the app's server; everything it is made of is exercised here.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "guest-editor-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("guest-editor"),
	});
	bundle = specBundle(result.outputFiles);
});

async function load(page: Page): Promise<void> {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await page.waitForFunction(() => Boolean((window as unknown as { __guest?: unknown }).__guest));
}

test("a first-time guest sees the account panel once, and 'Continue as guest' keeps it closed", async ({ page }) => {
	await load(page);
	await page.evaluate(() => (window as unknown as { __guest: { mountAccountHub: (m: string) => Promise<void> } }).__guest.mountAccountHub("guest"));
	await expect(page.locator("[data-account-launcher='guest']")).toBeVisible();
	// Opens on its own after the editor is up.
	await expect(page.locator("[data-account-panel='guest']")).toBeVisible({ timeout: 5_000 });
	await expect(page.getByRole("link", { name: "Sign up free" })).toHaveAttribute("href", /^\/login\?next=%2Fapp%3Ffrom%3Dguest&site=action-editor/);
	await page.getByRole("button", { name: "Continue as guest" }).click();
	await expect(page.locator("[data-account-panel='guest']")).toHaveCount(0);
	// Mounted again (a reload): it stays closed, and the button still opens it.
	await page.evaluate(() => (window as unknown as { __guest: { mountAccountHub: (m: string) => Promise<void> } }).__guest.mountAccountHub("guest"));
	await page.waitForTimeout(2_000);
	await expect(page.locator("[data-account-panel='guest']")).toHaveCount(0);
	await page.locator("[data-account-launcher='guest']").click();
	await expect(page.locator("[data-account-panel='guest']")).toBeVisible();
});

test("a site that offers the desktop app says which address to enter in it", async ({ page }) => {
	await load(page);
	await page.route("**/.well-known/action-editor", (route) => route.fulfill({ json: { links: { windows: "https://example.com/app.exe" } } }));
	await page.evaluate(() => (window as unknown as { __guest: { mountAccountHub: (m: string) => Promise<void> } }).__guest.mountAccountHub("account"));
	await page.locator("[data-account-launcher='account']").click();
	const host = await page.evaluate(() => location.host);
	await expect(page.getByRole("navigation", { name: "Get Action Editor" })).toContainText(`choose “Use another site” there and enter ${host}.`);
});

test("an account sees its plan and Log out instead of the sign-up copy, and no Upgrade while nothing is on sale", async ({ page }) => {
	await load(page);
	await page.evaluate(() => (window as unknown as { __guest: { mountAccountHub: (m: string) => Promise<void> } }).__guest.mountAccountHub("account"));
	await page.locator("[data-account-launcher='account']").click();
	const panel = page.locator("[data-account-panel='account']");
	await expect(panel).toBeVisible();
	await expect(panel.getByText("Free")).toBeVisible();
	// No plan is sold since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS), and a Free account holds none to manage.
	await expect(panel.getByRole("button", { name: "Upgrade" })).toHaveCount(0);
	await expect(panel.getByRole("link", { name: "Manage billing" })).toHaveCount(0);
	await expect(panel.getByRole("link", { name: "Log out" })).toHaveAttribute("href", "/api/auth/logout?next=/guest");
	await expect(panel.getByText("Sign up free")).toHaveCount(0);
});

test("files added to This computer come back after a reload with a playable URL, and delete removes them", async ({ page }) => {
	await load(page);
	type G = {
		addLocalFile: (n: string, b: number, t: string) => Promise<string[]>;
		listLocalSources: () => Promise<{ id: string; name: string; size: number }[]>;
		readBackLocalFile: (id: string) => Promise<{ name: string; size: number; url: string | null } | null>;
		deleteLocalSource: (id: string) => Promise<void>;
	};
	const [id] = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.addLocalFile("clip.mp4", 4096, "video/mp4"));
	await page.evaluate(() => (window as unknown as { __guest: G }).__guest.addLocalFile("notes.exe", 10, "application/octet-stream").catch(() => []));
	// A reload: the bundle and its in-memory state are gone, IndexedDB is not.
	await load(page);
	const listed = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalSources());
	expect(listed.map((r) => r.name)).toEqual(["clip.mp4"]);
	const back = await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.readBackLocalFile(fileId), id);
	expect(back).toMatchObject({ name: "clip.mp4", size: 4096 });
	expect(back?.url).toMatch(/^blob:/);
	await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.deleteLocalSource(fileId), id);
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalSources())).toEqual([]);
});

test("a template saved on this device is listed newest first and read back whole", async ({ page }) => {
	await load(page);
	type G = {
		writeLocalTemplate: (o: { id: string; name: string; edit: Record<string, unknown> }) => Promise<unknown>;
		listLocalTemplates: () => Promise<{ id: string; name: string }[]>;
		readLocalTemplate: (id: string) => Promise<{ edit: Record<string, unknown> } | null>;
	};
	await page.evaluate(async () => {
		const g = (window as unknown as { __guest: G }).__guest;
		await g.writeLocalTemplate({ id: "local_one", name: "First", edit: { timeline: { tracks: [] } } });
		await new Promise((r) => setTimeout(r, 5));
		await g.writeLocalTemplate({ id: "local_two", name: "Second", edit: { timeline: { tracks: [{ clips: [{ asset: { src: "local://m1" } }] }] } } });
	});
	await load(page);
	const list = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalTemplates());
	expect(list.map((t) => t.id)).toEqual(["local_two", "local_one"]);
	const row = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.readLocalTemplate("local_two"));
	expect(JSON.stringify(row?.edit)).toContain("local://m1");
	expect(await page.evaluate(() => localStorage.getItem("ec.guest.projects"))).toContain("local_two");
});

type Switcher = {
	mountProjectSwitcher: (mode: string, copies: Array<{ id: string; name: string }>, refuses?: boolean) => Promise<void>;
	opened: () => { templates: string[]; project: string };
	writeLocalTemplate: (t: { id: string; name: string; edit: object }) => Promise<unknown>;
};

test("Recent Templates opens a saved project itself, and puts back the auto-save's copy of one saved nowhere else", async ({ page }) => {
	await load(page);
	const guest = <T>(run: (g: Switcher) => T) => page.evaluate(`(${run})(window.__guest)`) as Promise<Awaited<T>>;
	await guest((g) => g.writeLocalTemplate({ id: "local_saved", name: "Saved one", edit: { timeline: { tracks: [] } } }));
	await guest((g) =>
		g.mountProjectSwitcher("guest", [
			{ id: "local_saved", name: "Saved one" },
			{ id: "local_unsaved", name: "Never saved" },
			{ id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427", name: "Of an account" },
		]),
	);
	const recent = async (name: string) => {
		await page.getByRole("button", { name: "The one open", exact: true }).click();
		await expect(page.getByRole("button", { name: "Never saved" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Of an account" })).toHaveCount(0);
		await page.getByRole("button", { name }).click();
		await expect(page.getByText("Recent Templates")).toHaveCount(0);
	};
	// The host opens it, which saves what is open first, and saves this one to itself from then on.
	await recent("Saved one");
	expect(await guest((g) => g.opened())).toEqual({ templates: ["local_saved"], project: "The one open" });
	await recent("Never saved");
	expect(await guest((g) => g.opened())).toEqual({ templates: ["local_saved"], project: "Never saved" });
});

test("an account's recent template that cannot be opened says so, and leaves the open one alone", async ({ page }) => {
	await load(page);
	const guest = <T>(run: (g: Switcher) => T) => page.evaluate(`(${run})(window.__guest)`) as Promise<Awaited<T>>;
	await guest((g) => g.mountProjectSwitcher("account", [{ id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427", name: "Deleted since" }], true));
	await page.getByRole("button", { name: "The one open", exact: true }).click();
	await page.getByRole("button", { name: "Deleted since" }).click();
	await expect(page.getByText("This template could not be opened.")).toBeVisible();
	expect(await guest((g) => g.opened())).toEqual({ templates: [], project: "The one open" });
});

test("a template opened from the account's list leaves the menu ready for the next one", async ({ page }) => {
	await load(page);
	const guest = <T>(run: (g: Switcher) => T) => page.evaluate(`(${run})(window.__guest)`) as Promise<Awaited<T>>;
	await guest((g) => g.mountProjectSwitcher("account", []));
	// It opens in this same page, so nothing but the menu itself takes its buttons out of the loading state.
	for (const name of ["First of the account", "Second of the account"]) {
		await page.getByRole("button", { name: "The one open", exact: true }).click();
		await page.getByRole("button", { name: /^Open Another Template/ }).click();
		await page.getByRole("button", { name, exact: true }).click();
		await expect(page.getByText("Current Template")).toHaveCount(0);
	}
	expect((await guest((g) => g.opened())).templates).toEqual(["tpl-first", "tpl-second"]);
});

test("the fetch guard answers the API with a guest 401, lets /api/guest/ through, and can be removed", async ({ page }) => {
	await load(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }),
	);
	type G = {
		installGuard: () => void;
		uninstallGuard: () => void;
		guardedFetchStatus: (u: string) => Promise<{ status: number; guest: boolean }>;
	};
	await page.evaluate(() => (window as unknown as { __guest: G }).__guest.installGuard());
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.guardedFetchStatus("/api/entitlements/trial"))).toEqual({ status: 401, guest: true });
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.guardedFetchStatus("/api/guest/events"))).toEqual({ status: 200, guest: false });
	await page.evaluate(() => (window as unknown as { __guest: G }).__guest.uninstallGuard());
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.guardedFetchStatus("/api/entitlements/trial"))).toEqual({ status: 200, guest: false });
});

test("a pipeline saved in this browser keeps its settings across a reload, merging patches like the server", async ({ page }) => {
	await load(page);
	type Row = { id: string; name: string; generation_settings: Record<string, unknown>; savedToAccountId?: string | null };
	type G = {
		createLocalPipeline: (n?: string) => Promise<Row>;
		patchLocalPipeline: (id: string, p: Record<string, unknown>) => Promise<Row | null>;
		readLocalPipeline: (id: string) => Promise<Row | null>;
		listLocalPipelines: () => Promise<Row[]>;
		deleteLocalPipeline: (id: string) => Promise<void>;
	};
	const id = await page.evaluate(async () => {
		const g = (window as unknown as { __guest: G }).__guest;
		const row = await g.createLocalPipeline("Guest pipeline");
		await g.patchLocalPipeline(row.id, { generationSettings: { minClipLength: 8, bulkGenerate: { groups: [{ id: "g1" }], selectedGroupId: "g1" } } });
		await g.patchLocalPipeline(row.id, { name: "Renamed", generationSettings: { bulkGenerate: { selectedGroupId: "g2" } } });
		return row.id;
	});
	expect(id).toMatch(/^lpipe_/);
	await load(page);
	const row = await page.evaluate((pid) => (window as unknown as { __guest: G }).__guest.readLocalPipeline(pid), id);
	expect(row?.name).toBe("Renamed");
	expect(row?.generation_settings).toEqual({ minClipLength: 8, bulkGenerate: { groups: [{ id: "g1" }], selectedGroupId: "g2" } });
	expect((await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalPipelines())).map((r) => r.id)).toContain(id);
	await page.evaluate((pid) => (window as unknown as { __guest: G }).__guest.deleteLocalPipeline(pid), id);
	expect(await page.evaluate((pid) => (window as unknown as { __guest: G }).__guest.readLocalPipeline(pid), id)).toBeNull();
});

test("a transcript on This computer keeps its edits, is found for the media made from it, and its vision index reads back", async ({ page }) => {
	await load(page);
	type G = {
		addLocalFile: (n: string, b: number, t: string) => Promise<string[]>;
		setLocalSourceTranscript: (id: string, t: Record<string, unknown>) => Promise<void>;
		setLocalSourceTranscriptEdits: (id: string, w: { text: string; start: number; end: number }[] | null) => Promise<void>;
		transcriptWordsOf: (id: string) => Promise<string[]>;
		linkLocalSourceMedia: (id: string, mediaId: string) => Promise<void>;
		sourceIdForMedia: (mediaId: string | null, hint?: { name: string; size: number }) => Promise<string | null>;
		setLocalSourceVision: (id: string, v: Record<string, unknown>) => Promise<void>;
		listLocalVisionStatuses: () => Promise<{ fileId: string; status: string; segmentStatus: string; labels: string[] }[]>;
		deleteLocalSource: (id: string) => Promise<void>;
	};
	const id = await page.evaluate(async () => {
		const g = (window as unknown as { __guest: G }).__guest;
		const [id] = await g.addLocalFile("talk.mp4", 2048, "video/mp4");
		await g.setLocalSourceTranscript(id, { text: "hi there", words: [{ word: "hi", start: 0, end: 0.4 }, { word: "there", start: 0.5, end: 1 }] });
		await g.setLocalSourceTranscriptEdits(id, [{ text: "hey", start: 0, end: 0.4 }, { text: "there", start: 0.5, end: 1 }]);
		await g.linkLocalSourceMedia(id, "media_1");
		await g.setLocalSourceVision(id, { status: "done", updatedAt: Date.now(), labels: ["dog"], clusterId: null });
		return id;
	});
	// A reload: the record, its edits, its link and its index are all still here.
	await load(page);
	expect(await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.transcriptWordsOf(fileId), id)).toEqual(["hey", "there"]);
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.sourceIdForMedia("media_1"))).toBe(id);
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.sourceIdForMedia("media_other", { name: "talk.mp4", size: 2048 }))).toBe(id);
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.sourceIdForMedia("media_other", { name: "other.mp4", size: 2048 }))).toBeNull();
	const statuses = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalVisionStatuses());
	expect(statuses).toEqual([
		{ provider: "Local", fileId: id, status: "done", segmentStatus: "done", labels: ["dog"], clusterId: null, error: null, passes: { index: "done", segments: "done", captions: "none" } },
	]);
	// Reverting the edits brings the words as heard back.
	await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.setLocalSourceTranscriptEdits(fileId, null), id);
	expect(await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.transcriptWordsOf(fileId), id)).toEqual(["hi", "there"]);
	await page.evaluate((fileId) => (window as unknown as { __guest: G }).__guest.deleteLocalSource(fileId), id);
});

test("a cloned voice made here comes back after a reload with its audio", async ({ page }) => {
	await load(page);
	type G = {
		makeLocalVoice: (n: string) => Promise<{ id: string; referenceAudioUrl: string; sampleUrls: string[] }>;
		readBackLocalVoice: (id: string) => Promise<{ name: string; referenceBytes: number; sampleBytes: number[]; urls: string[] } | null>;
		listLocalVoices: () => Promise<{ id: string; name: string; shared: boolean; engine: string }[]>;
		deleteLocalVoice: (id: string) => Promise<void>;
	};
	const made = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.makeLocalVoice("Me"));
	expect(made.referenceAudioUrl).toMatch(/^blob:/);
	await load(page);
	const back = await page.evaluate((id) => (window as unknown as { __guest: G }).__guest.readBackLocalVoice(id), made.id);
	expect(back).toMatchObject({ name: "Me", referenceBytes: 300, sampleBytes: [100, 200] });
	expect(back?.urls.every((u) => u.startsWith("blob:"))).toBe(true);
	const listed = await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalVoices());
	expect(listed).toEqual([{ ...listed[0], id: made.id, name: "Me", shared: false, engine: "chatterbox" }]);
	await page.evaluate((id) => (window as unknown as { __guest: G }).__guest.deleteLocalVoice(id), made.id);
	expect(await page.evaluate(() => (window as unknown as { __guest: G }).__guest.listLocalVoices())).toEqual([]);
});

// ── The vectors store (packages/actioneditor-editor/services/local-vectors.ts) ───────

/** Calls `window.__guest[name](...args)` in the page and waits for it. */
function call<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
	return page.evaluate(
		([fn, rest]) => (window as unknown as { __guest: Record<string, (...a: unknown[]) => unknown> }).__guest[fn as string](...(rest as unknown[])),
		[name, args] as const,
	) as Promise<T>;
}

type Row = Record<string, unknown>;
type V1Clip = { model: string; dim: number; times: number[]; embeddings: number[] };
type V1Vision = Row & { faces?: Array<Row & { embedding: number[] }>; appearance?: Array<Row & { embedding: number[] }>; clip?: V1Clip | null };
type V1File = { id: string; name: string; type: string; addedAt: number; bytes: number; vision: V1Vision | null };
type RawState = {
	version: number;
	stores: string[];
	files: Array<{
		id: string;
		faces: Array<{ vec: number | null; inline: boolean }>;
		appearance: Array<{ vec: number | null; inline: boolean }>;
		clipInline: boolean;
		clipTimes: number;
		vectors: Record<string, { stamp: string; model: string | null; dim: number; count: number }> | null;
	}>;
	blocks: Array<{ fileId: string; kind: string; stamp: string; model: string | null; dim: number; count: number; bytes: number[] }>;
	moves: string[];
};

/** mulberry32: the same vectors on every run. */
function prng(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Unit length in float64, as the tab's workers hand face and appearance vectors back. */
function unit(v: number[]): number[] {
	const n = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
	return v.map((x) => x / n);
}

/** Three files as version 1 kept them: one person in two of them, a look, stills that recur, and an audio file never indexed. */
function v1Files(): V1File[] {
	const r = prng(42);
	const randomUnit = (dim: number) => unit(Array.from({ length: dim }, () => r() * 2 - 1));
	const near = (base: number[], noise: number) => unit(base.map((x) => x + (r() * 2 - 1) * noise));
	const ana = randomUnit(512);
	const ben = randomUnit(512);
	const coat = randomUnit(384);
	const kitchen = randomUnit(8);
	const box = { x: 10, y: 10, width: 40, height: 40 };
	const face = (tSec: number, embedding: number[]) => ({ tSec, box, embedding, frameWidth: 640, frameHeight: 360 });
	const look = (tSec: number, embedding: number[]) => ({ tSec, box, embedding });
	const clip = (n: number): V1Clip => ({
		model: "Xenova/clip-vit-base-patch32",
		dim: 8,
		times: Array.from({ length: n }, (_, i) => i * 1.5),
		// Float32 already, as the CLIP pass keeps them.
		embeddings: Array.from(new Float32Array(Array.from({ length: n }, () => near(kitchen, 0.1)).flat())),
	});
	return [
		{
			id: "file-a",
			name: "interview.mp4",
			type: "video/mp4",
			addedAt: 3,
			bytes: 4096,
			vision: {
				status: "done",
				updatedAt: 1,
				durationSec: 20,
				faces: [face(1, near(ana, 0.05)), face(2, near(ana, 0.05)), face(10, near(ben, 0.05))],
				appearance: [look(1, near(coat, 0.05)), look(10, near(coat, 0.05))],
				objects: [{ tSec: 1, label: "person", score: 0.9, box }],
				text: [{ tSec: 2, tEndSec: 4, text: "Hello", score: 0.9, textScore: 0.8, box, frameWidth: 640, frameHeight: 360 }],
				labels: ["person"],
				clusterId: null,
				clip: clip(6),
				moments: [{ tSec: 2, kind: "scene", caption: "a woman laughing in a kitchen" }],
				momentsStatus: "done",
			},
		},
		{
			id: "file-b",
			name: "b-roll.mp4",
			type: "video/mp4",
			addedAt: 2,
			bytes: 2048,
			vision: {
				status: "done",
				updatedAt: 1,
				faces: [face(5, near(ana, 0.05)), face(6, near(ana, 0.05))],
				appearance: [look(5, near(coat, 0.05))],
				labels: [],
				clusterId: null,
				clip: clip(4),
			},
		},
		{ id: "file-c", name: "notes.mp3", type: "audio/mpeg", addedAt: 1, bytes: 512, vision: null },
	];
}

/**
 * What an export of the file holds under vision/, made from its record as
 * version 1 kept it. An export names the face model; a version 1 record never
 * knew it, so it goes out as null.
 */
function v1Export(f: V1File): Record<string, string | number[]> {
	const clip = f.vision?.clip;
	const vision = { ...f.vision, faceModel: null, ...(clip ? { clip: { ...clip, embeddings: new Float32Array(clip.embeddings) } } : {}) };
	const { entries } = buildBundleEntries({ file: { name: f.name, size: f.bytes, type: f.type, lastModified: 1 }, vision: vision as never });
	return Object.fromEntries(
		Object.entries(entries)
			.filter(([name]) => name.startsWith("vision/"))
			.map(([name, entry]) => [name, typeof entry === "string" ? entry : Array.from(entry)]),
	);
}

const embeddingsOf = (rows: Array<{ embedding: number[] }> | undefined, round: boolean) =>
	(rows ?? []).map((row) => (round ? row.embedding.map((x) => Math.fround(x)) : row.embedding));

/** A looks-like query: the first still of the second file. */
const lookQuery = (files: V1File[]) => (files[1].vision?.clip?.embeddings ?? []).slice(0, 8);

test("a version 1 library moves its vectors to their own store on open, and reads, searches and exports as before", async ({ page }) => {
	await load(page);
	const files = v1Files();
	await call(page, "makeV1Database", files);
	await call(page, "whenLocalVectorsMoved");
	const state = await call<RawState>(page, "rawState");
	expect([state.version, state.stores, state.moves]).toEqual([2, ["files", "vector-moves", "vectors"], []]);
	// The records keep their rows, each with a place in its block and no vector.
	const a = state.files.find((f) => f.id === "file-a");
	expect(a?.faces).toEqual([0, 1, 2].map((vec) => ({ vec, inline: false })));
	expect(a?.appearance).toEqual([0, 1].map((vec) => ({ vec, inline: false })));
	expect([a?.clipInline, a?.clipTimes]).toEqual([false, 6]);
	expect(state.files.find((f) => f.id === "file-c")?.vectors).toBeNull();
	expect(state.blocks.map((b) => [b.fileId, b.kind, b.dim, b.count, b.bytes.length, b.model])).toEqual([
		["file-a", "appearance", 384, 2, 384 * 2 * 4, null],
		["file-a", "faces", 512, 3, 512 * 3 * 4, null],
		["file-a", "look", 8, 6, 8 * 6 * 4, "Xenova/clip-vit-base-patch32"],
		["file-b", "appearance", 384, 1, 384 * 4, null],
		["file-b", "faces", 512, 2, 512 * 2 * 4, null],
		["file-b", "look", 8, 4, 8 * 4 * 4, "Xenova/clip-vit-base-patch32"],
	]);
	for (const b of state.blocks) expect(state.files.find((f) => f.id === b.fileId)?.vectors?.[b.kind]?.stamp).toBe(b.stamp);
	// The blocks hold the bytes a version 1 export wrote.
	const exportedV1 = v1Export(files[0]);
	const blockOf = (kind: string) => state.blocks.find((b) => b.fileId === "file-a" && b.kind === kind)?.bytes;
	expect(blockOf("faces")).toEqual(exportedV1["vision/vectors/faces.f32"]);
	expect(blockOf("appearance")).toEqual(exportedV1["vision/vectors/appearance.f32"]);
	expect(blockOf("look")).toEqual(exportedV1["vision/vectors/look.f32"]);

	// Read back on demand: the face and appearance numbers as float32, the looks as they were.
	const back = await call<{ faces: number[][]; appearance: number[][]; clip: number[] | null }>(page, "vectorsOf", "file-a");
	expect(back.faces).toEqual(embeddingsOf(files[0].vision?.faces, true));
	expect(back.appearance).toEqual(embeddingsOf(files[0].vision?.appearance, true));
	expect(back.clip).toEqual(files[0].vision?.clip?.embeddings);
	// Look-alikes and a looks-like search answer as they do over the same files kept inline.
	const pairs = await call<Array<{ store: unknown; inline: unknown }>>(page, "searchedBothWays", files, "file-a", ["file-a", "file-b"], lookQuery(files));
	for (const pair of pairs) expect(pair.store).toEqual(pair.inline);
	expect(JSON.stringify(pairs[0].store)).toContain('"fileId":"file-b"');
	expect(await call(page, "describeLocalVision", "file-a")).toMatchObject({ status: "done", people: 2, looksLikeSearch: true });
	// The export of the moved file is the version 1 export.
	expect(await call(page, "exportVisionEntries", "file-a")).toEqual(exportedV1);

	// Deleting a file takes its vectors with it.
	await call(page, "deleteLocalSource", "file-a");
	const after = await call<RawState>(page, "rawState");
	expect(after.files.map((f) => f.id)).toEqual(["file-b", "file-c"]);
	expect(after.blocks.map((b) => `${b.fileId}:${b.kind}`)).toEqual(["file-b:appearance", "file-b:faces", "file-b:look"]);
});

test("a move stopped part-way carries on at the next open, and a record still in the old form reads the same meanwhile", async ({ page }) => {
	await load(page);
	// A fourth file with vectors, still marked: the pass that stopped had not got to it.
	const files = [...v1Files(), { ...v1Files()[1], id: "file-d", name: "second-take.mp4", addedAt: 0 }];
	const d = files[3];
	// file-a moved before the stop; file-c and file-d still marked; file-b in the old form and not marked.
	await call(page, "makeInterruptedDatabase", files, ["file-a"], ["file-b"]);
	const before = await call<RawState>(page, "rawState");
	expect(before.moves).toEqual(["file-c", "file-d"]);
	expect(before.files.find((f) => f.id === "file-b")?.faces.every((r) => r.inline && r.vec === null)).toBe(true);
	expect(before.files.find((f) => f.id === "file-d")?.faces.every((r) => r.inline && r.vec === null)).toBe(true);
	await call(page, "whenLocalVectorsMoved");
	const after = await call<RawState>(page, "rawState");
	expect(after.moves).toEqual([]);
	// file-a keeps the blocks it had; file-d's are the bytes its version 1 export wrote.
	expect(after.blocks.filter((b) => b.fileId === "file-a")).toEqual(before.blocks);
	const exportedD = v1Export(d);
	expect(after.blocks.filter((b) => b.fileId === "file-d").map((b) => [b.kind, b.bytes])).toEqual(
		["appearance", "faces", "look"].map((kind) => [kind, exportedD[`vision/vectors/${kind}.f32`]]),
	);
	expect(after.files.find((f) => f.id === "file-d")?.faces).toEqual([0, 1].map((vec) => ({ vec, inline: false })));
	expect(after.blocks.some((b) => b.fileId === "file-b" || b.fileId === "file-c")).toBe(false);
	// The old-form record reads its own numbers, the moved ones float32, and the answers match the files kept inline.
	expect((await call<{ faces: number[][] }>(page, "vectorsOf", "file-b")).faces).toEqual(embeddingsOf(files[1].vision?.faces, false));
	expect((await call<{ faces: number[][] }>(page, "vectorsOf", "file-a")).faces).toEqual(embeddingsOf(files[0].vision?.faces, true));
	expect((await call<{ faces: number[][] }>(page, "vectorsOf", "file-d")).faces).toEqual(embeddingsOf(d.vision?.faces, true));
	const pairs = await call<Array<{ store: unknown; inline: unknown }>>(page, "searchedBothWays", files, "file-a", ["file-a", "file-d"], lookQuery(files));
	for (const pair of pairs) expect(pair.store).toEqual(pair.inline);
	// Found in both: the file moved now and the one still in the old form.
	expect(JSON.stringify(pairs[0].store)).toContain('"fileId":"file-d"');
	expect(JSON.stringify(pairs[0].store)).toContain('"fileId":"file-b"');
	expect(await call(page, "describeLocalVision", "file-b")).toMatchObject({ people: 1, looksLikeSearch: true });
	// A write that leaves the vision alone leaves the old form as it is.
	await call(page, "setLocalSourceTranscript", "file-b", { text: "hi", words: [{ word: "hi", start: 0, end: 0.4 }] });
	expect((await call<RawState>(page, "rawState")).files.find((f) => f.id === "file-b")?.faces.every((r) => r.inline)).toBe(true);
	expect(await call(page, "transcriptWordsOf", "file-b")).toEqual(["hi"]);
});

test("an export imported again puts the bundle's own .f32 bytes in the vectors store, and exports the same", async ({ page }) => {
	await load(page);
	const files = v1Files();
	await call(page, "makeV1Database", files);
	await call(page, "whenLocalVectorsMoved");
	type Out = {
		imported: { fileId: string; addedFile: boolean; sections: string[] };
		exported: Record<string, number[] | string>;
		blocks: RawState["blocks"];
		record: RawState["files"][number] | null;
		again: Record<string, number[] | string>;
	};
	const out = await call<Out>(page, "exportRemoveImport", "file-a");
	expect(out.imported).toMatchObject({ addedFile: true, sections: ["vision index"] });
	expect(out.imported.fileId).not.toBe("file-a");
	expect(out.exported).toEqual(v1Export(files[0]));
	const paths: Record<string, string> = { faces: "vision/vectors/faces.f32", appearance: "vision/vectors/appearance.f32", look: "vision/vectors/look.f32" };
	expect(out.blocks.map((b) => b.kind)).toEqual(["appearance", "faces", "look"]);
	for (const b of out.blocks) expect(b.bytes).toEqual(out.exported[paths[b.kind]]);
	expect(out.record?.faces.every((r) => !r.inline && r.vec !== null)).toBe(true);
	expect(out.again).toEqual(out.exported);
});

test("a save that adds rows to a moved file reads its block in the same write and packs both; a save from rows read before it is refused", async ({ page }) => {
	await load(page);
	const files = v1Files();
	await call(page, "makeV1Database", files);
	await call(page, "whenLocalVectorsMoved");
	const earlier = await call<Row>(page, "readStoredVision", "file-a");
	const before = await call<RawState>(page, "rawState");
	const r = prng(9);
	const extra = unit(Array.from({ length: 512 }, () => r() * 2 - 1));
	const box = { x: 100, y: 40, width: 60, height: 60 };
	expect(await call(page, "appendFaces", "file-a", [{ tSec: 15, box, embedding: extra, frameWidth: 640, frameHeight: 360 }], "auraface_v1")).toBe(true);

	const after = await call<RawState>(page, "rawState");
	const blockOf = (s: RawState, kind: string) => s.blocks.find((b) => b.fileId === "file-a" && b.kind === kind);
	const was = blockOf(before, "faces");
	const now = blockOf(after, "faces");
	expect([now?.count, now?.model]).toEqual([4, "auraface_v1"]);
	expect(now?.stamp).not.toBe(was?.stamp);
	// The three it had, then the new one as little-endian float32.
	const tail = new Uint8Array(512 * 4);
	const view = new DataView(tail.buffer);
	for (const [i, x] of extra.entries()) view.setFloat32(i * 4, x, true);
	expect(now?.bytes).toEqual([...(was?.bytes ?? []), ...tail]);
	expect([blockOf(after, "appearance"), blockOf(after, "look")]).toEqual([blockOf(before, "appearance"), blockOf(before, "look")]);
	expect(after.files.find((f) => f.id === "file-a")?.faces).toEqual([0, 1, 2, 3].map((vec) => ({ vec, inline: false })));
	expect((await call<{ faces: number[][] }>(page, "vectorsOf", "file-a")).faces).toEqual([
		...embeddingsOf(files[0].vision?.faces, true),
		extra.map((x) => Math.fround(x)),
	]);

	// The vision read before that save points into a block that is gone: writing it back changes nothing.
	await call(page, "setLocalSourceVision", "file-a", { ...earlier, labels: ["late"] });
	expect(await call<RawState>(page, "rawState")).toEqual(after);
	expect((await call<Row>(page, "readStoredVision", "file-a")).labels).toEqual(["person"]);
});

test("a tab with version 1 open holds the upgrade until it lets go; then the files read, and a newer version is let through", async ({ page }) => {
	await load(page);
	await call(page, "makeV1Database", v1Files());
	await call(page, "holdVersion1");
	await call(page, "watchLocalSources");
	// Held: nothing to read, said so, and nothing hangs. A file added meanwhile is turned away with the reason, not lost quietly.
	expect(await call(page, "listLocalSources")).toEqual([]);
	expect(await call(page, "localSourcesBlocked")).toBe(true);
	await expect(call(page, "addLocalFile", "late.mp4", 16, "video/mp4")).rejects.toThrow(/older version of the editor/);
	await call(page, "releaseVersion1");
	await page.waitForFunction(() => (window as unknown as { __guest: { localSourceEmits: () => number } }).__guest.localSourceEmits() > 0);
	expect(await call(page, "localSourcesBlocked")).toBe(false);
	expect((await call<Array<{ name: string }>>(page, "listLocalSources")).map((f) => f.name)).toEqual(["interview.mp4", "b-roll.mp4", "notes.mp3"]);
	await call(page, "whenLocalVectorsMoved");
	expect((await call<RawState>(page, "rawState")).moves).toEqual([]);
	// A newer version opening elsewhere: this page lets go rather than hold it back, and then reads nothing rather than fail.
	expect(await call(page, "openNewerVersion")).toBe(3);
	expect(await call(page, "listLocalSources")).toEqual([]);
});
