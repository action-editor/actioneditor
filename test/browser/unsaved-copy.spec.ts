import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";
import { Account, edit, titleIn } from "./template-account";
import type { OpenedRow, UnsavedCopyHarness } from "./unsaved-copy-entry";

/**
 * A change in the editor is not lost with its page.
 *
 * The editor saved once a minute, and a reload within that minute lost what was changed since. It saves a few seconds
 * after each change now, keeps in the browser what no save has yet, and offers it when the project is opened again. Here
 * in a real browser, with its own database, locks and page events, on the real host of the editor. The templates API is
 * the spec's own.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "unsaved-copy-entry.ts")],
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
		...specBundleOutput("unsaved-copy"),
	});
	bundle = specBundle(result.outputFiles);
});

/** A box in a 3D scene, as a tool put it there: nobody has drawn it yet, so its size is not in the template. */
const withObject = (title: string) => {
	const at = { startTime: 0, duration: 6, keyframes: [] };
	const turn = { x: 0, y: 0, z: 0 };
	const scene = {
		...at,
		id: "scene-1",
		trackId: "scene-track",
		viewport: { position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		camera: { position: { x: 0, y: 1, z: 4 }, pointOfInterest: turn, fov: 45, near: 0.1, far: 100 },
		background: "transparent",
		lights: { ambient: 0.5, directional: { color: "#ffffff", intensity: 1, position: { x: 3, y: 6, z: 4 } } },
	};
	const object = {
		...at,
		id: "object-1",
		trackId: "object-track",
		sceneId: "scene-1",
		source: { kind: "primitive", primitive: "box", color: "#33aaff" },
		transform: { position: turn, anchor: turn, scale: { x: 1, y: 1, z: 1 }, rotation: turn, opacity: 1 },
	};
	const rows = [
		{ id: "object-track", name: "3D Object 1", type: "object3d" },
		{ id: "scene-track", name: "3D Scene 1", type: "scene3d" },
	];
	const extensions = { v: 1, sceneClips: [scene], object3dClips: [object], engineTracks: { order: rows.map((r) => r.id), rows } };
	return { ...edit(title), merge: [{ find: "__OPENREEL_EXT__", replace: JSON.stringify(extensions) }] };
};

/** The title with these files below it. */
const withFiles = (title: string, ...assets: Array<{ type: "video" | "image"; src: string }>) => {
	const made = edit(title);
	const tracks = assets.map((asset) => ({ clips: [{ asset, start: 0, length: 6 }] }));
	return { ...made, timeline: { ...made.timeline, tracks: [...made.timeline.tracks, ...tracks] } };
};

/** A wide video (160x90) in the upright project. The template does not say how large it is. */
const WIDE_VIDEO = `${HARNESS_ORIGIN}/media/wide.webm`;
const withVideo = (title: string) => withFiles(title, { type: "video", src: WIDE_VIDEO });

/** One orange pixel, as large as the canvas lets it be. */
const PICTURE = `${HARNESS_ORIGIN}/media/orange.png`;
const ORANGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438EAAAQRAYhxoDirAAAAAElFTkSuQmCC";

/** Loads the page of a template, as its address does, and opens the editor on the row as it is now. */
async function open(page: Page, account: Account, id: string): Promise<void> {
	await page.goto(`${HARNESS_ORIGIN}/app/media/editor/${id}`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
	const row = account.rows.get(id);
	if (!row) throw new Error(`no template ${id}`);
	const opened: OpenedRow = { id, name: row.name, edit: row.edit, updatedAt: row.updated_at, isBuiltin: row.is_builtin, isOwned: row.mine && !row.is_builtin };
	await page.evaluate((r) => (window as unknown as { __unsaved: UnsavedCopyHarness }).__unsaved.open(r), opened);
}

const editor = <T>(page: Page, run: (e: UnsavedCopyHarness) => T) =>
	page.evaluate(`(${run})(window.__unsaved)`) as Promise<Awaited<T>>;

const offer = (page: Page) => page.getByTestId("unsaved-copy-banner");

async function start(page: Page): Promise<Account> {
	const account = new Account();
	await gotoHarness(page);
	await account.serve(page);
	return account;
}

test("a change is saved a few seconds after it is made, once, and opening a template saves nothing", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	await page.waitForTimeout(6_000);
	expect(account.saves).toEqual([]);

	await editor(page, (e) => e.retitle("Changed"));
	await expect.poll(() => account.saves, { timeout: 15_000 }).toEqual([{ id: "mine", title: "Changed", status: 200 }]);
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await page.waitForTimeout(6_000);
	expect(account.saves).toHaveLength(1);

	// Nothing was left behind, so the next opening offers nothing.
	await open(page, account, "mine");
	expect(await editor(page, (e) => e.title())).toBe("Changed");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("what the editor finds out about a 3D object as it draws it is no change of anybody's", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved", { edit: withObject("As saved") });
	await open(page, account, "mine");
	await expect.poll(() => editor(page, (e) => e.measured()), { timeout: 20_000 }).toBe(true);
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await page.waitForTimeout(5_000);
	expect(await editor(page, (e) => e.steps())).toBe(0);
	expect(account.saves).toEqual([]);

	await open(page, account, "mine");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("the size of a video, read from its file after the opening, is no change either", async ({ page }) => {
	const account = await start(page);
	const body = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	await page.route(WIDE_VIDEO, (route) => route.fulfill({ status: 200, contentType: "video/webm", body }));
	account.add("mine", "As saved", { edit: withVideo("As saved") });
	account.add("other", "Another one", { edit: withVideo("Another one") });
	await open(page, account, "mine");
	const sized = () => expect.poll(() => editor(page, (e) => e.videoSize()), { timeout: 20_000 }).toBe("160x90");
	await sized();
	expect(await editor(page, (e) => e.unsaved())).toBe(false);

	// The other way in, and back.
	await editor(page, (e) => e.openInPlace("other"));
	expect(await editor(page, (e) => e.title())).toBe("Another one");
	await sized();
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await page.waitForTimeout(5_000);
	expect(account.saves).toEqual([]);

	await open(page, account, "mine");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("a template opened in the page is drawn with its picture once that has arrived", async ({ page }) => {
	const account = await start(page);
	await page.route(PICTURE, async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 700));
		await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from(ORANGE, "base64") });
	});
	account.add("mine", "As saved");
	account.add("other", "With a picture", { edit: withFiles("With a picture", { type: "image", src: PICTURE }) });
	await open(page, account, "mine");
	await expect.poll(() => editor(page, (e) => e.colourShown())).toBe("0,0,0");
	await editor(page, (e) => e.openInPlace("other"));
	await expect.poll(() => editor(page, (e) => e.colourShown())).toBe("255,136,0");
});

test("what is brought back has the files that are here, and fetches none of them again", async ({ page }) => {
	const account = await start(page);
	const body = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	const fetched: string[] = [];
	let arrive = () => {};
	const onItsWay = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	await page.route(PICTURE, async (route) => {
		fetched.push("picture");
		await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from(ORANGE, "base64") });
	});
	await page.route(WIDE_VIDEO, async (route) => {
		// The preview's own player asks for it besides.
		if (route.request().resourceType() === "fetch") {
			fetched.push("video");
			await onItsWay;
		}
		await route.fulfill({ status: 200, contentType: "video/webm", body }).catch(() => {});
	});
	const files = [{ type: "image" as const, src: PICTURE }, { type: "video" as const, src: WIDE_VIDEO }];
	account.add("mine", "As saved", { edit: withFiles("As saved", ...files) });
	await open(page, account, "mine");
	account.online = false;
	await editor(page, (e) => e.retitle("Typed just before"));
	await page.reload({ waitUntil: "domcontentloaded" });
	account.online = true;

	fetched.length = 0;
	await open(page, account, "mine");
	await expect.poll(() => editor(page, (e) => e.colourShown())).toBe("255,136,0");
	const pictureOnItsClip = page.locator("[data-tour='timeline'] img[src^='data:image']");
	await expect(pictureOnItsClip).toHaveCount(1);
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.title())).toBe("Typed just before");
	await page.waitForTimeout(300);
	expect(await editor(page, (e) => e.colourShown())).toBe("255,136,0");
	await expect(pictureOnItsClip).toHaveCount(1);
	// The video was still on its way, to what was open before.
	expect(await editor(page, (e) => e.videoSize())).toBe(null);
	arrive();
	await expect.poll(() => editor(page, (e) => e.videoSize()), { timeout: 20_000 }).toBe("160x90");
	expect(fetched.sort()).toEqual(["picture", "video"]);
});

test("a change no save had when the page was reloaded is offered, and brought back with its undo step", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	// The connection goes, so neither the save after the change nor the one at the reload arrives.
	account.online = false;
	await editor(page, (e) => e.retitle("Typed just before"));
	await page.reload({ waitUntil: "domcontentloaded" });
	account.online = true;

	await open(page, account, "mine");
	await expect(offer(page)).toBeVisible();
	expect(await editor(page, (e) => e.title())).toBe("As saved");
	expect(account.saves).toEqual([]);

	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.title())).toBe("Typed just before");
	await expect.poll(() => account.saves, { timeout: 15_000 }).toEqual([{ id: "mine", title: "Typed just before", status: 200 }]);
	await editor(page, (e) => e.undo());
	expect(await editor(page, (e) => e.title())).toBe("As saved");
});

test("another page of the site, opened right after a change: it is saved on the way", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	await editor(page, (e) => {
		e.retitle("On my way out");
		e.leave();
	});
	await expect.poll(() => account.saves, { timeout: 3_000 }).toEqual([{ id: "mine", title: "On my way out", status: 200 }]);
	await open(page, account, "mine");
	expect(await editor(page, (e) => e.title())).toBe("On my way out");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("what the person lets go is gone, and the next older one is offered", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	for (const title of ["First try", "Second try"]) {
		await open(page, account, "mine");
		account.online = false;
		await page.evaluate((t) => (window as unknown as { __unsaved: UnsavedCopyHarness }).__unsaved.retitle(t), title);
		await page.reload({ waitUntil: "domcontentloaded" });
		account.online = true;
	}
	await open(page, account, "mine");
	await expect(offer(page)).toBeVisible();
	await page.getByRole("button", { name: "Discard them" }).click();
	// The first try is still there.
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.title())).toBe("First try");
	await expect.poll(() => account.saves.map((save) => save.title), { timeout: 15_000 }).toEqual(["First try"]);
	await open(page, account, "mine");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("a save that was on its way when the page went, and arrived, leaves nothing to offer", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	account.silent = true;
	await editor(page, (e) => e.retitle("Saved after all"));
	await expect.poll(() => account.saves, { timeout: 15_000 }).toEqual([{ id: "mine", title: "Saved after all", status: 0 }]);
	// The page never hears of it.
	expect(await editor(page, (e) => e.unsaved())).toBe(true);
	await page.reload({ waitUntil: "domcontentloaded" });
	account.silent = false;
	await open(page, account, "mine");
	expect(await editor(page, (e) => e.title())).toBe("Saved after all");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});

test("saved elsewhere since: the changes are offered as older ones, and the save of them asks", async ({ page }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	account.online = false;
	await editor(page, (e) => e.retitle("Mine"));
	await page.reload({ waitUntil: "domcontentloaded" });
	account.online = true;
	account.saveElsewhere("mine", "Theirs");

	await open(page, account, "mine");
	await expect(offer(page)).toContainText("saved again since");
	expect(await editor(page, (e) => e.title())).toBe("Theirs");
	await page.getByRole("button", { name: "Bring them back" }).click();
	expect(await editor(page, (e) => e.title())).toBe("Mine");
	// Nothing goes over the newer version by itself.
	await expect(page.getByTestId("template-conflict-banner")).toBeVisible({ timeout: 15_000 });
	expect(titleIn(account.rows.get("mine")?.edit)).toBe("Theirs");
	expect(account.saves.every((save) => save.status === 409)).toBe(true);
	// Kept as a copy, which opens.
	await page.getByRole("button", { name: "Save mine as a copy" }).click();
	await page.waitForURL("**/app/media/editor/made-1");
	expect(account.titles()).toEqual({ mine: "Theirs", "made-1": "Mine" });
});

for (const [whose, row] of [
	["a built-in", { is_builtin: true, mine: false }],
	["somebody else's template", { mine: false }],
] as const) {
	test(`the first Save of ${whose} makes a copy that has the change`, async ({ page }) => {
		const account = await start(page);
		account.add("theirs", "As they made it", row);
		await open(page, account, "theirs");
		await editor(page, (e) => e.retitle("With my change"));
		// It is not saved by itself: that would make a copy nobody asked for.
		await page.waitForTimeout(6_000);
		expect([...account.rows.keys()]).toEqual(["theirs"]);

		await page.getByRole("button", { name: "Save template", exact: true }).click();
		await page.waitForURL("**/app/media/editor/theirs-clone");
		expect(titleIn(account.rows.get("theirs-clone")?.edit)).toBe("With my change");
		expect(titleIn(account.rows.get("theirs")?.edit)).toBe("As they made it");

		// The copy has it all: opening the original again offers nothing.
		await open(page, account, "theirs");
		await page.waitForTimeout(1_500);
		await expect(offer(page)).toHaveCount(0);
	});
}

test("a second tab is not asked about changes that the first one still has open", async ({ page, context }) => {
	const account = await start(page);
	account.add("mine", "As saved");
	await open(page, account, "mine");
	account.online = false;
	await editor(page, (e) => e.retitle("Still working on it"));
	// Copied after two seconds; the save after four does not arrive.
	await page.waitForTimeout(5_000);
	account.online = true;

	const second = await context.newPage();
	await gotoHarness(second);
	await account.serve(second);
	account.add("mine", "As saved");
	await open(second, account, "mine");
	await second.waitForTimeout(1_500);
	await expect(offer(second)).toHaveCount(0);

	// The first one closes: what it had is offered at the next opening.
	account.online = false;
	await page.close({ runBeforeUnload: false });
	account.online = true;
	await open(second, account, "mine");
	await expect(offer(second)).toBeVisible();
});
