import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A table row shown in the editor lies as its video will (lib/clip/timing.ts): the row's clip from
 * its first second, under the title drawn over it, and the template's own layout back afterwards.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "row-preview-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("row-preview"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

const LONG = `${HARNESS_ORIGIN}/rows/long.webm`;
const SHORT = `${HARNESS_ORIGIN}/rows/short.webm`;
/** As long as the first. Each time it is asked for, the spec says when it is sent. */
const LATE = `${HARNESS_ORIGIN}/rows/late.webm`;
/** It is not there any more. */
const GONE = `${HARNESS_ORIGIN}/rows/gone.webm`;

async function stage(page: Page, length: "source" | "fixed" = "source", nothingAfter = false) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__rowPreview?.row)).toBe("function");
	for (const [url, seconds] of [[LONG, 6], [SHORT, 2]] as const) {
		const body = Buffer.from(await page.evaluate((s) => window.__rowPreview.clipBytes(s), seconds));
		await page.route(url, (route) => route.fulfill({ status: 200, contentType: "video/webm", headers: { "access-control-allow-origin": "*" }, body }));
	}
	await page.route(GONE, (route) => route.fulfill({ status: 404 }));
	await page.evaluate(([len, alone]) => window.__rowPreview.template(len, alone), [length, nothingAfter] as const);
	return {
		layout: () => page.evaluate(() => window.__rowPreview.layout()),
		row: (url: string | null) => page.evaluate((u) => window.__rowPreview.row(u), url),
	};
}

const AUTHORED = { footage: [0, 4, 2], title: [0, 1], mark: [3, 1], card: [4, 1], seconds: 5 };

test("a row's clip plays from its first second, where the template has its footage", async ({ page }) => {
	const editor = await stage(page);
	expect(await editor.layout()).toEqual(AUTHORED);
	expect(await editor.row(LONG)).toEqual({ footage: [0, 6, 0], title: [0, 1], mark: [3, 1], card: [6, 1], seconds: 7 });
	expect(await editor.row(SHORT), "each row is laid out from the template, not from the row before it").toEqual({
		footage: [0, 2, 0],
		title: [0, 1],
		mark: [1, 1],
		card: [2, 1],
		seconds: 3,
	});
	expect(await editor.row(null), "and the template is as it was").toEqual(AUTHORED);
});

test("a save made while a row is shown has the template's layout, and the canvas keeps the row's", async ({ page }) => {
	const editor = await stage(page);
	const saved = () => page.evaluate(() => window.__rowPreview.saved());
	const shown = await editor.row(LONG);
	expect(await saved()).toEqual(AUTHORED);
	expect(await editor.layout()).toEqual(shown);
	// That row's own template has it as it is shown: its clip is not cut to the length of the template's.
	expect(await page.evaluate(() => window.__rowPreview.saved("row-1"))).toEqual(shown);
	expect(await page.evaluate(() => window.__rowPreview.saved("row-2"))).toEqual(AUTHORED);
	// What was moved under the row is where it was put.
	await page.evaluate(() => window.__rowPreview.moveTitle(0.5));
	expect(await saved()).toEqual({ ...AUTHORED, title: [0.5, 1] });
	expect(await editor.layout()).toEqual({ ...shown, title: [0.5, 1] });
});

test("a clip moved while a row is shown stays where it was put", async ({ page }) => {
	const editor = await stage(page);
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.moveTitle(0.5));
	expect(await editor.row(null)).toEqual({ ...AUTHORED, title: [0.5, 1] });
});

test("what was done to a row's clip is undone once the row is off: the template has its own file, and all lies where it did", async ({ page }) => {
	const editor = await stage(page);
	const now = async () => [await page.evaluate(() => [window.__rowPreview.volume(), window.__rowPreview.pieces()]), await editor.layout()];
	const before = await now();
	// The row's clip is shorter, so the mark and the card come earlier while it is shown.
	await editor.row(SHORT);
	await page.evaluate(() => window.__rowPreview.touch(0.5));
	expect(await editor.row(null)).toEqual(AUTHORED);
	expect(await page.evaluate(() => window.__rowPreview.volume())).toBe(0.5);
	for (let step = 0; step < 3; step++) await page.evaluate(() => window.__rowPreview.undo());
	expect(await now()).toEqual(before);
});

test("what is changed beside a row's footage lies beside the template's as it did beside the row's", async ({ page }) => {
	const editor = await stage(page);
	const on = <T>(run: (row: typeof window.__rowPreview) => T) => page.evaluate(`(${run})(window.__rowPreview)`) as Promise<Awaited<T>>;
	/** The card with the row's clip, then without. */
	const card = async () => [(await editor.layout()).card, (await editor.row(null)).card];

	await editor.row(LONG);
	await on((row) => row.setCard({ duration: 0.5 }));
	expect(await card(), "its end cut off: it is where the template has it").toEqual([[6, 0.5], [4, 0.5]]);
	await on((row) => row.setCard({ duration: 1 }));

	await editor.row(LONG);
	await on((row) => row.setCard({ startTime: 6.3, duration: 0.7 }));
	expect(await card(), "its front cut off").toEqual([[6.3, 0.7], [4.3, 0.7]]);
	await on((row) => row.setCard({ startTime: 4, duration: 1 }));

	await editor.row(SHORT);
	await on((row) => row.setCard({ startTime: 2.5 }));
	expect(await card(), "moved half a second away from a shorter clip").toEqual([[2.5, 1], [4.5, 1]]);
	await on((row) => row.setCard({ startTime: 4 }));

	await editor.row(SHORT);
	await on((row) => row.setMark({ duration: 0.5 }));
	expect((await editor.layout()).mark).toEqual([1, 0.5]);
	expect((await editor.row(null)).mark, "the mark begins where it did, whatever else lies at that second").toEqual([3, 0.5]);
	await on((row) => row.setMark({ duration: 1 }));

	await editor.row(LONG);
	const title = await on((row) => row.addTitle(6.2));
	expect((await editor.row(null)).card, "what nobody touched").toEqual([4, 1]);
	expect(await page.evaluate((id) => window.__rowPreview.startOf(id), title), "a title made since").toBe(4.2);
	expect((await editor.row(LONG)).card).toEqual([6, 1]);
	expect(await page.evaluate((id) => window.__rowPreview.startOf(id), title), "and with the row it is where it was put").toBe(6.2);
});

test("a part and a copy of a row's clip play the template's own file once the row is gone", async ({ page }) => {
	const editor = await stage(page);
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.splitFootage(4));
	expect(await page.evaluate(() => window.__rowPreview.pieces())).toEqual([[0, 4, 0, "merge-preview.webm"], [4, 2, 4, "merge-preview.webm"]]);
	await editor.row(null);
	expect(await page.evaluate(() => window.__rowPreview.pieces()), "the template's clip is over at the cut").toEqual([[0, 4, 2, "own.webm"]]);
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.splitFootage(3));
	await editor.row(null);
	expect(await page.evaluate(() => window.__rowPreview.pieces())).toEqual([[0, 3, 2, "own.webm"], [3, 1, 5, "own.webm"]]);

	await editor.row(SHORT);
	await page.evaluate(() => window.__rowPreview.copyFootage());
	await editor.row(null);
	expect((await page.evaluate(() => window.__rowPreview.pieces())).map((piece) => piece[3])).toEqual(["own.webm", "own.webm", "own.webm"]);
});

test("whatever was cut off or out of a row's AI shots, the template has its one clip, and under it what was put over them", async ({ page }) => {
	const editor = await stage(page);
	expect((await page.evaluate((urls) => window.__rowPreview.shots(urls), [SHORT, LONG, SHORT])).card).toEqual([10, 1]);
	await page.evaluate(() => window.__rowPreview.splitFootage(1));
	await page.evaluate(() => window.__rowPreview.splitFootage(5));
	expect(await page.evaluate(() => window.__rowPreview.pieces().length)).toBe(5);
	const title = await page.evaluate(() => window.__rowPreview.addTitle(3));
	expect(await editor.row(null)).toEqual(AUTHORED);
	expect(await page.evaluate(() => window.__rowPreview.pieces())).toEqual([[0, 4, 2, "own.webm"]]);
	expect(await page.evaluate((id) => window.__rowPreview.startOf(id), title)).toBe(3);

	// The template's own clip deleted: what is left of the first shot stands for it.
	await page.evaluate((urls) => window.__rowPreview.shots(urls), [SHORT, LONG, SHORT]);
	await page.evaluate(() => window.__rowPreview.splitFootage(1));
	await page.evaluate(() => window.__rowPreview.deleteFootage());
	await editor.row(null);
	expect(await page.evaluate(() => window.__rowPreview.pieces())).toEqual([[1, 4, 2, "own.webm"]]);
});

test("a title made after a row's footage is as long after the template's, whatever else the row fills", async ({ page }) => {
	const editor = await stage(page);
	const on = <T>(run: (row: typeof window.__rowPreview) => T) => page.evaluate(`(${run})(window.__rowPreview)`) as Promise<Awaited<T>>;
	const startOf = (id: string) => page.evaluate((title) => window.__rowPreview.startOf(title), id);

	// A copy of the footage is as long as it, in the template too.
	await editor.row(LONG);
	await on((row) => row.copyFootage(6));
	const afterCopy = await on((row) => row.addTitle(12.5));
	await editor.row(null);
	expect(await on((row) => row.pieces())).toEqual(expect.arrayContaining([[0, 4, 2, "own.webm"], [4, 4, 2, "own.webm"]]));
	expect(await startOf(afterCopy)).toBe(8.5);

	// A clip over it that always lasts 2 seconds has nothing laid out around it. It stops where the footage does.
	await on((row) => row.addBroll());
	await page.evaluate(([short, long]) => window.__rowPreview.row(short, { B_ROLL: long }), [SHORT, LONG]);
	expect(await on((row) => row.pieces())).toContainEqual([1, 1, 0, "merge-preview.webm"]);
	const afterBoth = await on((row) => row.addTitle(2.2));
	await editor.row(null);
	expect(await startOf(afterBoth)).toBe(4.2);
});

test("one AI shot is as long as it is in a place of a set length, and what follows follows it", async ({ page }) => {
	const editor = await stage(page, "fixed");
	expect(await page.evaluate((urls) => window.__rowPreview.shots(urls), [LONG])).toEqual({ ...AUTHORED, footage: [0, 6, 0], card: [6, 1], seconds: 7 });
	const title = await page.evaluate(() => window.__rowPreview.addTitle(7.5));
	expect((await editor.row(null)).card).toEqual([4, 1]);
	expect(await page.evaluate((id) => window.__rowPreview.startOf(id), title)).toBe(5.5);
});

test("a row's own template was saved with its AI shots: others, or a file, take the place of them all, and without the row they are back", async ({ page }) => {
	const editor = await stage(page);
	const shots = (...urls: string[]) => page.evaluate((u) => window.__rowPreview.shots(u), urls);
	const pieces = async () => (await page.evaluate(() => window.__rowPreview.pieces())).map(([start, length]) => [Number(start), Number(length)]).sort(([a], [b]) => a - b);
	const scenes = () => page.evaluate(() => window.__rowPreview.scenes());
	await page.evaluate(() => window.__rowPreview.ownTemplate());
	const own = await shots(SHORT, LONG, SHORT);
	await page.evaluate(() => window.__rowPreview.leave());
	const saved = [[0, 2], [2, 6], [8, 2]];
	expect([await editor.layout(), await pieces(), await scenes()]).toEqual([own, saved, [3]]);

	for (const [show, shown, card, inScenes] of [
		[() => shots(LONG, SHORT), [[0, 6], [6, 2]], 8, [2]],
		[() => shots(SHORT, SHORT, LONG, SHORT), [[0, 2], [2, 2], [4, 6], [10, 2]], 12, [4]],
		[() => shots(LONG), [[0, 6]], 6, [1]],
		[() => editor.row(LONG), [[0, 6]], 6, [3]],
	] as const) {
		expect((await show()).card).toEqual([card, 1]);
		expect([await pieces(), await scenes()]).toEqual([shown, inScenes]);
		expect([await editor.row(null), await pieces(), await scenes()]).toEqual([own, saved, [3]]);
	}

	// Cut in two while the row's file is in their place: they are whole.
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.splitFootage(3));
	expect([await editor.row(null), await pieces()]).toEqual([own, saved]);

	// Another row is only looked at here: none of it is in a save.
	await page.evaluate((urls) => window.__rowPreview.shots(urls, "row-2"), [LONG, SHORT]);
	expect(await pieces()).toEqual([[0, 6], [6, 2]]);
	expect((await page.evaluate(() => window.__rowPreview.savedPieces())).map(([start, length]) => [start, length])).toEqual(saved);
	expect([await scenes(), await page.evaluate(() => window.__rowPreview.savedScenes())]).toEqual([[2], [3]]);
	await editor.row(null);

	// Copies of them in the same row of the timeline are no shots, one right behind the last of them neither: they stay, whatever the row has.
	await page.evaluate(async () => {
		await window.__rowPreview.copyFootage(12, 5);
		await window.__rowPreview.copyFootage(10, 9);
	});
	await shots(LONG, SHORT);
	expect(await pieces()).toEqual([[0, 6], [6, 2], [8, 2], [10, 6]]);
	await editor.row(null);
	expect(await pieces()).toEqual([...saved, [10, 2], [12, 6]]);

	// Without its first part, what is left of the row's file stands for the scene.
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.splitFootage(3));
	await page.evaluate(() => window.__rowPreview.deleteFootage());
	await editor.row(null);
	expect(await pieces()).toEqual(expect.arrayContaining([[3, 2], [5, 6], [11, 2]]));
});

test("a row's own template keeps its AI shots as they were left, in their places: looked at again, and while the row has others that do not come", async ({ page }) => {
	const editor = await stage(page);
	const shots = (...urls: string[]) => page.evaluate((u) => window.__rowPreview.shots(u), urls);
	const pieces = () => page.evaluate(() => window.__rowPreview.pieces());
	const reopened = () => page.evaluate(() => window.__rowPreview.leave());
	await page.evaluate(() => {
		window.__rowPreview.ownTemplate();
		window.__rowPreview.cardAfterFootage();
	});
	expect((await shots(SHORT, LONG, SHORT)).card, "after the last of them").toEqual([10, 1]);

	// The second one is cut, the third deleted, and the card left where it is.
	await page.evaluate(() => window.__rowPreview.workOn(5, { duration: 3 }, 9));
	await reopened();
	const saved = await pieces();
	expect(saved.map(([start, length]) => [start, length])).toEqual([[0, 2], [2, 3]]);
	for (const look of [
		() => shots(SHORT, LONG, SHORT),
		() => shots(LONG, GONE),
		() => page.evaluate((url) => window.__rowPreview.row(url, { CLIP_SRC: "" }), LONG),
	]) {
		expect((await look()).card).toEqual([10, 1]);
		expect([await pieces(), await page.evaluate(() => window.__rowPreview.scenes())]).toEqual([saved, [3]]);
		await reopened();
	}
	// Others that do come take the place of what is left of them, and the card is as far behind them as it was.
	expect([(await shots(SHORT, SHORT)).card, (await pieces()).map(([start, length]) => [start, length])]).toEqual([[9, 1], [[0, 2], [2, 2]]]);
});

test("one of a row's AI shots does not come: the first is shown in the place of the template's clip", async ({ page }) => {
	const editor = await stage(page);
	await page.evaluate((urls) => window.__rowPreview.shots(urls), [LONG, GONE]);
	expect(await editor.layout()).toEqual(await editor.row(LONG));
});

test("the cut at the front of its clip stays in a row's own template when the row is shown on it again", async ({ page }) => {
	const editor = await stage(page);
	await page.evaluate(() => window.__rowPreview.ownTemplate());
	await editor.row(LONG);
	await page.evaluate(() => {
		window.__rowPreview.dragFootage(1, true);
		window.__rowPreview.leave();
	});
	expect((await editor.layout()).footage).toEqual([1, 5, 1]);
	expect((await editor.row(LONG)).footage).toEqual([1, 5, 1]);
});

test("an intro is deleted while a row is shown, and the rest closes up: so it has in the template", async ({ page }) => {
	const editor = await stage(page);
	await page.evaluate(() => window.__rowPreview.addIntro(2));
	expect(await editor.row(LONG)).toEqual({ footage: [2, 6, 0], title: [2, 1], mark: [5, 1], card: [8, 1], seconds: 9 });
	await page.evaluate(() => window.__rowPreview.deleteIntro());
	expect(await editor.layout()).toEqual({ footage: [0, 6, 0], title: [0, 1], mark: [3, 1], card: [6, 1], seconds: 7 });
	expect(await editor.row(null)).toEqual(AUTHORED);
});

/** The late file is sent, each time it is asked for, when the spec says so. */
async function sendLate(page: Page): Promise<Array<() => void>> {
	const body = Buffer.from(await page.evaluate(() => window.__rowPreview.clipBytes(6)));
	const asked: Array<() => void> = [];
	await page.route(LATE, async (route) => {
		await new Promise<void>((send) => asked.push(send));
		await route.fulfill({ status: 200, contentType: "video/webm", headers: { "access-control-allow-origin": "*" }, body });
	});
	return asked;
}

test("a save made while a row's AI shots are measured has the template's clip, as long as it is", async ({ page }) => {
	const editor = await stage(page);
	const asked = await sendLate(page);
	await page.evaluate((urls) => window.__rowPreview.shotsCome(urls), [SHORT, LATE]);
	await expect.poll(() => asked.length).toBe(1);
	asked[0]();
	await expect.poll(() => asked.length).toBe(2);
	expect(await page.evaluate(() => window.__rowPreview.pieces().length), "both are on the timeline").toBe(2);
	expect(await page.evaluate(() => window.__rowPreview.saved())).toEqual(AUTHORED);
	expect(await editor.row(null)).toEqual(AUTHORED);
});

test("the footage is cut while a row's file is on its way, and moved while its length is measured: both stay", async ({ page }) => {
	const editor = await stage(page);
	const asked = await sendLate(page);
	await page.evaluate((url) => window.__rowPreview.rowComes(url), LATE);
	await expect.poll(() => asked.length).toBe(1);
	await page.evaluate(() => window.__rowPreview.dragFootage(1, true));
	asked[0]();
	await expect.poll(() => asked.length).toBe(2);
	await page.evaluate(() => window.__rowPreview.dragFootage(-0.5, false));
	// Whatever else it takes to read the file's length.
	const sent = setInterval(() => asked.forEach((send) => send()), 50);
	await page.evaluate(() => window.__rowPreview.arrived());
	clearInterval(sent);
	expect((await editor.layout()).footage).toEqual([0.5, 6, 0]);
	expect((await editor.row(null)).footage).toEqual([0.5, 3, 3]);
});

test("a row is picked while the last one is taken off: it is the one on the canvas, and the one the picker names", async ({ page }) => {
	const editor = await stage(page);
	const asked = await sendLate(page);
	const pick = (url: string | null) => page.evaluate((u) => window.__rowPreview.pick(u), url);
	const picked = () => page.evaluate(() => window.__rowPreview.picked());
	await page.evaluate((url) => window.__rowPreview.ownFileAt(url), LATE);
	await pick(LONG);
	await expect.poll(picked).toBe(LONG);
	// Without a row the template's own file says how long its clip is, and that is on its way.
	await pick(null);
	await expect.poll(() => asked.length).toBe(1);
	await pick(SHORT);
	await expect.poll(picked).toBe(SHORT);
	const sent = setInterval(() => asked.forEach((send) => send()), 50);
	await page.evaluate(() => window.__rowPreview.arrived());
	clearInterval(sent);
	expect(await picked()).toBe(SHORT);
	expect((await editor.layout()).footage).toEqual([0, 2, 0]);
});

test("a clip shorter than its place in the template ends the video with it, when nothing goes on after it", async ({ page }) => {
	const editor = await stage(page, "fixed", true);
	const authored = { ...AUTHORED, mark: [null, null], card: [null, null], seconds: 4 };
	expect(await editor.layout()).toEqual(authored);
	expect(await editor.row(SHORT)).toEqual({ ...authored, footage: [0, 2, 0], seconds: 2 });
	expect(await editor.row(LONG), "a longer one is cut to its place").toEqual({ ...authored, footage: [0, 4, 0] });
	expect(await editor.row(null)).toEqual(authored);
});

test("with a card after it the video keeps its length", async ({ page }) => {
	const editor = await stage(page, "fixed");
	expect(await editor.row(SHORT)).toEqual({ ...AUTHORED, footage: [0, 4, 0] });
});

test("a clip played faster lasts as long as its file does at that speed", async ({ page }) => {
	const editor = await stage(page);
	await page.evaluate(() => window.__rowPreview.speed(2));
	const footage = () => page.evaluate(() => window.__rowPreview.footage());
	expect(await footage()).toEqual([0, 2, 2, 6]);
	await editor.row(LONG);
	expect(await footage()).toEqual([0, 3, 0, 6]);
	await editor.row(null);
	expect(await footage(), "and plays all of the template's own part again").toEqual([0, 2, 2, 6]);
});
