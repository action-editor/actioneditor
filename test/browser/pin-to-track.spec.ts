import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A clip pinned to a tracked object rides on it: in the right place through the footage's own crop,
 * fit, zoom and speed, growing and turning with the object. The pin used to be written down and
 * read by nothing that draws, so the clip stayed where it was while the tool answered ok, and text
 * and shapes, the clips one pins, were refused.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "pin-to-track-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("pin-to-track"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

type Api = Window["__pins"];

/** A project with the tracked footage on it. The object goes from (480, 270) at second 1 to (1440, 810) at second 5. */
async function open(page: Page, ...args: Parameters<Api["open"]>) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__pins?.open)).toBe("function");
	await page.evaluate((a) => window.__pins.open(...a), args);
	const footage = await page.evaluate(() => window.__pins.footage());
	return {
		footage,
		add: (...a: Parameters<Api["add"]>) => page.evaluate((x) => window.__pins.add(...x), a),
		at: (clip: string, time: number) => page.evaluate(([c, t]) => window.__pins.drawnAt(c as string, t as number), [clip, time]),
		tool: (args: Record<string, unknown>) => page.evaluate((x) => window.__pins.tool(x), args),
		pin: (clip: string, options: Record<string, unknown> = {}) => page.evaluate((x) => window.__pins.tool(x), { op: "attach", clipId: footage, elementId: clip, ...options }),
		motion: (clip: string, motion: Record<string, string>) => page.evaluate(([c, m]) => window.__pins.motion(c as string, m as Record<string, string>), [clip, motion] as const),
		look: (look: "punchy") => page.evaluate((l) => window.__pins.look(l), look),
		undo: () => page.evaluate(() => window.__pins.undo()),
		redo: () => page.evaluate(() => window.__pins.redo()),
		canvas: (width: number, height: number) => page.evaluate(([w, h]) => window.__pins.canvas(w, h), [width, height] as const),
		frame: (transform: Parameters<Api["frame"]>[0]) => page.evaluate((t) => window.__pins.frame(t), transform),
		animate: (keys: Parameters<Api["animate"]>[0]) => page.evaluate((k) => window.__pins.animate(k), keys),
		cut: (time: number) => page.evaluate((t) => window.__pins.cut(t), time),
		trimStart: (seconds: number) => page.evaluate((n) => window.__pins.trimStart(n), seconds),
		drag: (...a: Parameters<Api["drag"]>) => page.evaluate((x) => window.__pins.drag(...x), a),
		drawPath: (clip: string) => page.evaluate((c) => window.__pins.drawPath(c), clip),
		volume: (to: number) => page.evaluate((v) => window.__pins.volume(v), to),
		reopenOlder: () => page.evaluate(() => window.__pins.reopenOlder()),
		readFile: () => page.evaluate(() => window.__pins.readFile()),
		reopen: () => page.evaluate(() => window.__pins.reopen()),
		frameOf: (clip: string) => page.evaluate((c) => window.__pins.frameOf(c), clip),
		keysOf: (clip: string) => page.evaluate((c) => window.__pins.keysOf(c), clip),
	};
}

for (const kind of ["text", "leftText", "shape", "picture"] as const) {
	test(`a pinned ${kind} moves, grows and turns with the object`, async ({ page }) => {
		const { add, pin, at } = await open(page, 1920, 1080);
		const clip = await add(kind);
		const rest = await at(clip, 3);

		expect(await pin(clip)).toMatchObject({ ok: true, follows: ["position", "scale", "rotation"] });

		const size = rest?.scale ?? 1;
		expect(await at(clip, 1)).toEqual({ x: 480, y: 270, scale: size, rotation: 0 });
		expect(await at(clip, 3)).toEqual({ x: 960, y: 540, scale: size * 1.5, rotation: 45 });
		// The track ends at second 5; the clip stays with where the object was last seen.
		expect(await at(clip, 5.5)).toEqual({ x: 1440, y: 810, scale: size * 2, rotation: 90 });
	});
}

test("the path is the object's on the canvas: through the footage's crop, fit, zoom and speed", async ({ page }) => {
	const place = async (width: number, height: number, transform = {}, speed = 1) => {
		const { add, pin, at } = await open(page, width, height, transform, speed);
		const clip = await add("text", 1, 4);
		await pin(clip);
		return [await at(clip, 1), await at(clip, 2)].map((p) => p && [p.x, p.y]);
	};

	// A quarter of the way at second 2: (720, 405) in the video.
	expect(await place(960, 540)).toEqual([[240, 135], [360, 202.5]]);
	// Twice the speed: half of the way.
	expect(await place(960, 540, {}, 2)).toEqual([[240, 135], [480, 270]]);
	// The whole picture in the right half, 960 x 540 in the middle of its height.
	expect(await place(1920, 1080, { fitBox: { x: 0.5, y: 0, w: 0.5, h: 1 }, fitMode: "contain" })).toEqual([[1200, 405], [1320, 472.5]]);
	// Half size, moved 100 to the right.
	expect(await place(1920, 1080, { scale: { x: 0.5, y: 0.5 }, position: { x: 100, y: 0 } })).toEqual([[820, 405], [940, 472.5]]);
	// The left upper quarter of the picture over the whole canvas.
	expect(await place(1920, 1080, { crop: { x: 0, y: 0, width: 0.5, height: 0.5 }, fitBox: { x: 0, y: 0, w: 1, h: 1 } })).toEqual([[960, 540], [1440, 810]]);
});

test("a point of the picture is where both the preview and the export draw it", async ({ page }) => {
	await open(page, 1920, 1080);
	const [wide, tall] = [[640, 360], [270, 480]] as Array<[number, number]>;
	const crop = { x: 0.1, y: 0.2, width: 0.6, height: 0.7 };
	const cases: Array<[Parameters<Api["lands"]>[0], Parameters<Api["lands"]>[1], [number, number]]> = [
		[{}, "contain", tall],
		[{}, "cover", tall],
		[{ position: { x: 20, y: -30 }, scale: { x: 0.6, y: 0.6 }, rotation: 30 }, "contain", tall],
		[{ position: { x: -15, y: 10 }, scale: { x: 1.2, y: 0.8 }, rotation: -20, anchor: { x: 0.4, y: 0.6 } }, "contain", wide],
		[{ crop }, "contain", wide],
		[{ crop }, "cover", wide],
		[{ fitBox: { x: 0.1, y: 0.1, w: 0.5, h: 0.8 }, fitMode: "contain" }, "contain", wide],
		[{ fitBox: { x: 0.1, y: 0.1, w: 0.5, h: 0.8 }, fitMode: "cover", crop, scale: { x: 0.9, y: 0.9 }, position: { x: 5, y: 5 }, rotation: 10 }, "contain", wide],
	];
	for (const [transform, fit, canvas] of cases) {
		const found = await page.evaluate((a) => window.__pins.lands(...a), [transform, fit, [640, 360], canvas, { x: 270, y: 190 }] as Parameters<Api["lands"]>);
		for (const drawn of [found?.exported, found?.previewed]) {
			const label = JSON.stringify({ transform, fit, canvas, found });
			expect(Math.abs((drawn?.x ?? Number.NaN) - (found?.mapped.x ?? 0)), label).toBeLessThan(1.5);
			expect(Math.abs((drawn?.y ?? Number.NaN) - (found?.mapped.y ?? 0)), label).toBeLessThan(1.5);
		}
	}
});

test("a clip sits beside the object when asked, and follows only what is asked", async ({ page }) => {
	const { add, pin, at } = await open(page, 1920, 1080);
	const clip = await add("text");
	expect(await pin(clip, { offsetX: 100, offsetY: -50, applyScale: false, applyRotation: false })).toMatchObject({ follows: ["position"] });
	expect(await at(clip, 3)).toEqual({ x: 1060, y: 490, scale: 1, rotation: 0 });
	// One side alone moves it along that side.
	expect(await pin(clip, { offsetX: 200, applyScale: false, applyRotation: false })).toMatchObject({ offsetX: 200, offsetY: -50 });
	expect(await at(clip, 3)).toEqual({ x: 1160, y: 490, scale: 1, rotation: 0 });
	// Pinned again without the offset, it is on the object.
	await pin(clip);
	expect(await at(clip, 3)).toEqual({ x: 960, y: 540, scale: 1.5, rotation: 45 });
});

test("unpinned or undone, a clip is where it was", async ({ page }) => {
	const { add, pin, at, tool, undo, motion } = await open(page, 1920, 1080);
	const clip = await add("text");
	const rest = await at(clip, 3);
	await pin(clip);
	expect(await at(clip, 3)).not.toEqual(rest);
	await tool({ op: "detach", elementId: clip });
	expect(await at(clip, 3)).toEqual(rest);

	await pin(clip);
	await undo();
	expect(await at(clip, 3)).toEqual(rest);
	// A motion given to it now does not bring the undone pin back.
	await motion(clip, { enter: "fade" });
	expect((await at(clip, 3))?.x).toBe((await at(clip, 4))?.x);
});

test("a pinned clip stays on the object when it is given a motion, or the look changes", async ({ page }) => {
	const { add, pin, at, motion, look } = await open(page, 1920, 1080);
	const clip = await add("text");
	await pin(clip, { applyScale: false, applyRotation: false });
	const onObject = async () => {
		const { x, y } = (await at(clip, 3)) ?? {};
		return [x, y];
	};
	await motion(clip, { enter: "slide" });
	expect(await onObject()).toEqual([960, 540]);
	await look("punchy");
	expect(await onObject()).toEqual([960, 540]);
	// Sent somewhere else, it goes there.
	await motion(clip, { rest: "lower" });
	expect(await onObject()).not.toEqual([960, 540]);
});

for (const kind of ["text", "leftText", "shape", "picture"] as const) {
	test(`a pinned ${kind} stays on the object when the canvas changes, and one undo brings both back`, async ({ page }) => {
		const { add, pin, at, canvas, undo, redo } = await open(page, 1920, 1080);
		const clip = await add(kind);
		await pin(clip, { offsetX: 100, offsetY: -50 });
		const seen = async () => [await at(clip, 1), await at(clip, 3), await at(clip, 5)];
		const wide = await seen();
		const size = wide[0]?.scale ?? 1;

		// Upright, the footage is 1080 wide in the middle of the height.
		await canvas(1080, 1920);
		const upright = await seen();
		expect(upright).toEqual([
			{ x: 370, y: 758.1, scale: size, rotation: 0 },
			{ x: 640, y: 910, scale: size * 1.5, rotation: 45 },
			{ x: 910, y: 1061.9, scale: size * 2, rotation: 90 },
		]);
		await undo();
		expect(await seen()).toEqual(wide);
		await redo();
		expect(await seen()).toEqual(upright);
		await undo();

		// Half the size, half the distance.
		await canvas(960, 540);
		expect((await seen()).map((p) => p && [p.x, p.y])).toEqual([[290, 110], [530, 245], [770, 380]]);
		await undo();
		expect(await seen()).toEqual(wide);
	});
}

test("a pinned clip stays on the object when the footage is cropped, zoomed, moved or reframed", async ({ page }) => {
	const { add, pin, at, frame, animate, undo, redo } = await open(page, 1920, 1080);
	const clip = await add("text");
	await pin(clip);
	const seen = async () => [await at(clip, 1), await at(clip, 2), await at(clip, 5)].map((p) => p && [p.x, p.y]);
	const whole = await seen();
	expect(whole).toEqual([[480, 270], [720, 405], [1440, 810]]);

	// The left upper quarter of the picture over the whole canvas.
	await frame({ crop: { x: 0, y: 0, width: 0.5, height: 0.5 }, fitBox: { x: 0, y: 0, w: 1, h: 1 } } as never);
	const cropped = await seen();
	expect(cropped).toEqual([[960, 540], [1440, 810], [2880, 1620]]);
	await undo();
	expect(await seen()).toEqual(whole);
	await redo();
	expect(await seen()).toEqual(cropped);

	// A crop that goes along with the object, as a reframe makes: the object stays in the middle.
	await animate([[0, "crop.x", 0], [4, "crop.x", 0.5], [0, "crop.y", 0], [4, "crop.y", 0.5]]);
	expect(await seen()).toEqual([[960, 540], [960, 540], [960, 540]]);
	await undo();
	expect(await seen()).toEqual(cropped);
	await undo();

	await frame({ scale: { x: 0.5, y: 0.5 }, position: { x: 100, y: 0 } });
	expect(await seen()).toEqual([[820, 405], [940, 472.5], [1300, 675]]);
	// Taken off the object, it is not brought back to it.
	const rest = await at(await add("text"), 3);
	await page.evaluate((c) => window.__pins.tool({ op: "detach", elementId: c }), clip);
	await frame({ position: { x: -100, y: 0 } });
	expect(await at(clip, 3)).toEqual(rest);
});

for (const kind of ["text", "leftText", "shape", "picture"] as const) {
	test(`a pinned ${kind} that a person moves or makes larger follows the object from there`, async ({ page }) => {
		const { add, pin, at, frame, drag, undo, redo } = await open(page, 1920, 1080);
		const clip = await add(kind);
		await pin(clip, { offsetY: -100 });
		const seen = async () => [await at(clip, 1), await at(clip, 3), await at(clip, 5)].map((p) => p && [p.x, p.y, p.scale]);
		const pinned = await seen();
		expect(pinned).toEqual([[480, 170, 1], [960, 440, 1.5], [1440, 710, 2]]);
		await drag(clip, { x: 200, y: 60 }, 3);
		const dragged = await seen();
		expect(dragged).toEqual([[680, 230, 1], [1160, 500, 1.5], [1640, 770, 2]]);

		// The footage at half its size: the object goes there, and the clip is as far from it as it was put.
		await frame({ scale: { x: 0.5, y: 0.5 } });
		const half = [[920, 365, 1], [1160, 500, 1.5], [1400, 635, 2]];
		expect(await seen()).toEqual(half);
		await undo();
		expect(await seen()).toEqual(dragged);
		await undo();
		expect(await seen()).toEqual(pinned);
		await redo();
		await redo();
		expect(await seen()).toEqual(half);

		await drag(clip, { size: 1.6 }, 1);
		const larger = (await seen()).map((p) => p?.[2]);
		expect(larger).toEqual([1.6, 2.4, 3.2]);
		await frame({ position: { x: 5, y: 0 } });
		expect((await seen()).map((p) => p?.[2])).toEqual(larger);
	});
}

test("the frame a motion draws around a pinned clip goes along when a person moves the clip", async ({ page }) => {
	const { add, pin, at, motion, frameOf, drag, frame: footage, undo } = await open(page, 1920, 1080);
	const clip = await add("text");
	await motion(clip, { enter: "fade", frame: "rounded" });
	const around = await frameOf(clip);
	await pin(clip, { applyScale: false, applyRotation: false });
	const both = async () => [await at(clip, 4), await at(around, 4)].map((p) => p && [p.x, p.y]);
	const before = await both();
	await drag(clip, { x: -120, y: 40 }, 2);
	expect(await both()).toEqual(before.map((p) => p && [p[0] - 120, p[1] + 40]));
	await footage({ position: { x: 10, y: 0 } });
	expect(await both()).toEqual(before.map((p) => p && [p[0] - 110, p[1] + 40]));
	await undo();
	await undo();
	expect(await both()).toEqual(before);
});

test("a path drawn by hand over a pin is the person's, and an edit of the footage that moves nothing moves no clip", async ({ page }) => {
	const { add, pin, keysOf, at, frame, drawPath, volume, undo } = await open(page, 1920, 1080);
	const [byHand, pinned] = [await add("text"), await add("shape")];
	await pin(byHand);
	await pin(pinned);
	await drawPath(byHand);
	const [drawn, kept] = [await keysOf(byHand), await keysOf(pinned)];
	await volume(0.3);
	await undo();
	expect([await keysOf(byHand), await keysOf(pinned)]).toEqual([drawn, kept]);
	await frame({ position: { x: 50, y: 0 } });
	expect(await keysOf(byHand)).toBe(drawn);
	expect(await at(pinned, 3)).toMatchObject({ x: 1010, y: 540 });
});

test("a project saved by an earlier version: its pins wait for the video's real size, and are then right", async ({ page }) => {
	const { add, pin, at, keysOf, frame, tool, footage, reopenOlder, readFile } = await open(page, 1080, 1920);
	const [first, second] = [await add("text"), await add("shape")];
	await pin(first);
	const saved = await keysOf(first);
	expect(await at(first, 3)).toMatchObject({ x: 540, y: 960 });
	await reopenOlder();
	expect(await keysOf(first)).toBe(saved);
	// Zoomed before the file has been read: nothing is guessed from the canvas's size.
	await frame({ scale: { x: 2, y: 2 } });
	expect(await keysOf(first)).toBe(saved);
	const refused = await tool({ op: "attach", clipId: footage, elementId: second });
	expect(refused.error ?? "").toMatch(/could not be read|never on screen/);
	await readFile();
	expect([await at(first, 1), await at(first, 5)].map((p) => p && [p.x, p.y])).toEqual([[0, 656.3], [1080, 1263.8]]);
	await pin(second);
	expect(await at(second, 5)).toMatchObject({ x: 1080, y: 1263.8 });
});

test("a pinned clip stays on the object in a canvas change after the footage was cut, or its start trimmed off", async ({ page }) => {
	for (const change of ["cut", "trimStart"] as const) {
		const { add, pin, at, canvas, ...footage } = await open(page, 1920, 1080);
		const clip = await add("text");
		await pin(clip);
		await (change === "cut" ? footage.cut(3) : footage.trimStart(1));
		expect(await at(clip, 4), change).toMatchObject({ x: 1200, y: 675 });
		await canvas(1080, 1920);
		expect([await at(clip, 2), await at(clip, 3), await at(clip, 4), await at(clip, 5)].map((p) => p && [p.x, p.y]), change).toEqual([[405, 884.1], [540, 960], [675, 1035.9], [810, 1111.9]]);
	}
});

test("opening a project changes no pin, and its first canvas change moves them", async ({ page }) => {
	const { add, pin, at, canvas, reopen, keysOf, frame } = await open(page, 1920, 1080);
	const clip = await add("text");
	await pin(clip);
	const saved = await keysOf(clip);
	await reopen();
	expect(await keysOf(clip)).toBe(saved);
	await canvas(1080, 1920);
	expect(await at(clip, 5)).toEqual({ x: 810, y: 1111.9, scale: 2, rotation: 90 });
	await reopen();
	await frame({ scale: { x: 2, y: 2 } });
	expect(await at(clip, 5)).toMatchObject({ x: 1080, y: 1263.8 });
});

test("the frame a motion draws around a pinned clip stays with it in a canvas change", async ({ page }) => {
	const { add, pin, at, canvas, motion, frameOf, undo } = await open(page, 1920, 1080);
	const clip = await add("text");
	await motion(clip, { enter: "fade", frame: "rounded" });
	const frame = await frameOf(clip);
	expect(frame).not.toBe("");
	await pin(clip, { applyScale: false, applyRotation: false });
	const apart = async () => {
		const [text, box] = [await at(clip, 4), await at(frame, 4)];
		return { text: text && [text.x, text.y], box: box && [box.x, box.y] };
	};
	const wide = await apart();
	await canvas(1080, 1920);
	const upright = await apart();
	expect(upright.text).toEqual([675, 1035.9]);
	expect(upright.box).toEqual(upright.text);
	await undo();
	expect(await apart()).toEqual(wide);
});

test("in the Inspector a person chooses the clip that follows, moves it off the object, and takes it off again", async ({ page }) => {
	const { add, at } = await open(page, 1920, 1080);
	const [label, late] = [await add("text"), await add("shape", 8, 2)];
	const rest = await at(label, 3);
	await page.evaluate(() => window.__pins.inspect());

	const choice = page.getByLabel("Clip that follows");
	const apply = page.getByRole("button", { name: "Apply Tracking to Clip" });
	await expect(choice.locator("option")).toHaveText(["Choose a clip", "Text · The car", "Shape · 00:00:08:00"]);
	await expect(apply).toBeDisabled();

	await choice.selectOption(label);
	await apply.click();
	await expect(page.getByText("Tracking Applied")).toBeVisible();
	expect(await at(label, 3)).toEqual({ x: 960, y: 540, scale: 1.5, rotation: 45 });
	await page.getByLabel("X Offset").fill("100");
	await page.getByLabel("Rotation").click();
	await expect.poll(() => at(label, 3)).toEqual({ x: 1060, y: 540, scale: 1.5, rotation: 0 });

	await page.getByRole("button", { name: "Remove Tracking" }).click();
	await expect(page.getByText("Tracking Applied")).toBeHidden();
	expect(await at(label, 3)).toEqual(rest);

	await choice.selectOption(late);
	await apply.click();
	await expect(page.getByRole("alert")).toContainText("never on screen together");
});

test("in the Inspector, tracking again opens the settings the track was made with, and runs the ones chosen", async ({ page }) => {
	await open(page, 1920, 1080);
	await page.evaluate(() => {
		window.__pins.recordRuns();
		window.__pins.inspect();
	});
	const runs = () => page.evaluate(() => window.__pins.runs());
	const again = page.getByRole("button", { name: "Re-track with Different Settings" });
	const x = page.getByLabel("X Position");
	await again.click();
	expect(await runs()).toEqual([]);
	await expect(x).toHaveValue("430");
	await expect(page.getByLabel("Height")).toHaveValue("100");
	await x.fill("500");
	await page.getByRole("button", { name: "Advanced Options" }).click();
	await page.getByRole("button", { name: "Faster and steadier" }).click();
	await page.getByRole("button", { name: "Start Tracking" }).click();
	expect(await runs()).toEqual([{ region: { x: 500, y: 220, width: 100, height: 100 }, algorithm: "face" }]);
	// The track there is stays, and the settings can be put away again.
	await expect(page.getByText("Tracking Complete")).toBeVisible();
	await again.click();
	await expect(x).toBeHidden();
});

test("says what cannot be pinned", async ({ page }) => {
	const { footage, add, pin } = await open(page, 1920, 1080);
	expect((await pin(footage)).error).toContain("its own picture");
	const late = await add("text", 8, 2);
	expect((await pin(late)).error).toContain("never on screen together");
	expect((await pin("no-such-clip")).error).toContain("no-such-clip");
	expect((await pin(late, { trackId: "no-such-track" })).error).toContain("no-such-track");
});
