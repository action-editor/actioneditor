import path from "node:path";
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
	expect(made.clips).toEqual([expect.objectContaining({ start: 2, duration: 3, type: "video/webm", width: 512, empty: false })]);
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
