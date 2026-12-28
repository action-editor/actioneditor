import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A local AI scene is a camera move over a still, drawn on a canvas and encoded by the processor.
 *
 * The tool still asked for a graphics card, which the model it once used had needed: on a person's own
 * Hugging Face machine it answered "ok, pending" with a stand-in picture, and no scene was ever made
 * (2026-12-26). A failed draw was answered "ok, running" with no job to follow.
 */

let bundle: SpecBundle;

test.describe.configure({ timeout: 60_000 });

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "local-scene-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("local-scene"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
	"base64",
);

/** A still of one light colour: any black in a clip made from it is an edge that shows. */
function paleStill(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(width, 0);
	head.writeUInt32BE(height, 4);
	head.set([8, 2], 8);
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 230)]);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", head),
		chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A machine's page: no graphics card, and the site's addresses answered here. */
async function stage(page: Page): Promise<string[]> {
	const asked: string[] = [];
	await page.addInitScript(() => {
		Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => undefined });
		(window as unknown as { __isSaladWorker: boolean }).__isSaladWorker = true;
	});
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/**`, async (route) => {
		const { pathname } = new URL(route.request().url());
		if (!pathname.startsWith("/api/") && !pathname.startsWith("/stills/")) return route.fallback();
		asked.push(pathname);
		if (pathname === "/stills/room.png") return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
		const pale = /^\/stills\/pale-(\d+)x(\d+)\.png$/.exec(pathname);
		if (pale) return route.fulfill({ status: 200, contentType: "image/png", body: paleStill(Number(pale[1]), Number(pale[2])) });
		return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
	});
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__localScene?.scene)).toBe("function");
	await page.evaluate(() => window.__localScene.newProject());
	return asked;
}

const STILL = `${HARNESS_ORIGIN}/stills/room.png`;

test("a page with no graphics card draws the scene and answers when it is on the clip", async ({ page }) => {
	const asked = await stage(page);
	const stills = () => asked.filter((p) => p === "/stills/room.png").length;
	const made = await page.evaluate(async (still) => {
		const t = window.__localScene;
		const created = await t.scene({ op: "create", mode: "local", start: 2, durationSec: 3, startFrameUrl: still, motionPrompt: "slow zoom in" });
		const drawn = await t.scene({ op: "generate", sceneId: created.sceneId });
		return { sceneId: created.sceneId as string, drawn, clips: t.clips() };
	}, STILL);
	expect(made.drawn).toMatchObject({ ok: true, status: "done" });
	expect(made.drawn).not.toHaveProperty("jobs");
	expect(made.clips).toEqual([expect.objectContaining({ start: 2, duration: 3, type: "video/webm", width: 854, height: 480, empty: false })]);
	expect(made.clips[0].bytes).toBeGreaterThan(500);
	expect(stills()).toBe(1);

	// Asked again, a drawn segment stays as it is; a new one is the only one drawn.
	const again = await page.evaluate(async (sceneId) => window.__localScene.scene({ op: "generate", sceneId }), made.sceneId);
	expect(String(again.nextStep)).toMatch(/already has video/);
	const longer = await page.evaluate(
		async ({ sceneId, still }) => {
			const t = window.__localScene;
			await t.scene({ op: "add_hop", sceneId, startFrameUrl: still, durationSec: 2 });
			const drawn = await t.scene({ op: "generate", sceneId });
			return { status: drawn.status, segments: t.segments(), clips: t.clips() };
		},
		{ sceneId: made.sceneId, still: STILL },
	);
	expect(longer).toMatchObject({ status: "done", segments: ["done", "done"] });
	expect(longer.clips.map((c) => [c.start, c.duration, c.empty])).toEqual([
		[2, 3, false],
		[5, 2, false],
	]);
	expect(stills()).toBe(2);
	expect(asked.filter((p) => p.startsWith("/api/ai-content"))).toEqual([]);
});

test("a scene is drawn in the canvas's shape, and its picture fills every frame", async ({ page }) => {
	await stage(page);
	for (const [canvas, size] of [
		[{ width: 1920, height: 1080 }, { width: 854, height: 480 }],
		[{ width: 1080, height: 1920 }, { width: 480, height: 854 }],
		[{ width: 1080, height: 1080 }, { width: 640, height: 640 }],
	]) {
		const clips = await page.evaluate(
			async ({ canvas, still }) => {
				const t = window.__localScene;
				await t.newProject(canvas);
				// A camera move, and the drift that any other prompt gets.
				for (const [start, motionPrompt] of [[0, "slow pan right"], [2, "leaves in the wind"]] as const) {
					const scene = await t.scene({ op: "create", mode: "local", start, durationSec: 1, startFrameUrl: still, motionPrompt });
					await t.scene({ op: "generate", sceneId: scene.sceneId });
				}
				return t.lookAtClips();
			},
			{ canvas, still: `${HARNESS_ORIGIN}/stills/pale-640x400.png` },
		);
		expect(clips, `on a ${canvas.width} x ${canvas.height} canvas`).toHaveLength(2);
		for (const clip of clips) {
			expect(clip).toMatchObject(size);
			for (const darkest of clip.edges) expect(darkest, "no black edge").toBeGreaterThan(200);
		}
	}
});

test("a clip made from a still alone keeps the still's shape, whichever way it drifts", async ({ page }) => {
	await stage(page);
	const made = await page.evaluate(async (origin) => {
		const t = window.__localScene;
		const tall = `${origin}/stills/pale-300x500.png`;
		return [
			await t.animate(`${origin}/stills/pale-800x400.png`, { motionPrompt: "zoom in slowly" }),
			await t.animate(tall, { strengthX: 40, strengthY: 40 }),
			await t.animate(tall, { strengthX: -40, strengthY: 0 }),
			await t.animate(tall, { strengthX: 0, strengthY: 0, shape: 16 / 9 }),
		];
	}, HARNESS_ORIGIN);
	expect(made.map((m) => [m.width, m.height])).toEqual([[904, 452], [496, 826], [496, 826], [854, 480]]);
	for (const { edges } of made) for (const darkest of edges) expect(darkest, "no black edge").toBeGreaterThan(200);
});

test("a scene that could not be drawn is answered as a failure, with the reason", async ({ page }) => {
	await stage(page);
	const out = await page.evaluate(async (still) => {
		const t = window.__localScene;
		const created = await t.scene({ op: "create", mode: "local", startFrameUrl: still });
		const said = await t.scene({ op: "generate", sceneId: created.sceneId }).then(
			(r) => `answered ${JSON.stringify(r)}`,
			(e: Error) => e.message,
		);
		return { said, segments: t.segments() };
	}, `${HARNESS_ORIGIN}/stills/gone.png`);
	expect(out.said).toMatch(/^Segment 1 has no video: The start still could not be read: .*404/);
	expect(out.segments).toEqual(["error"]);
});

test("with videos on this device turned off, the tool says no scene was added", async ({ page }) => {
	await stage(page);
	const out = await page.evaluate(async (still) => {
		const t = window.__localScene;
		t.turnLocalVideosOff();
		const said = await t.scene({ op: "create", mode: "local", startFrameUrl: still }).then(
			(r) => `answered ${JSON.stringify(r)}`,
			(e: Error) => e.message,
		);
		return { said, clips: t.clips().length };
	}, STILL);
	expect(out.said).toMatch(/^No scene was added: .*turned off \(Settings → AI Models\)/);
	expect(out.clips).toBe(0);
});
