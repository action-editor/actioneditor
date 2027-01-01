import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, appCss, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/** A visitor of a room tour walks to where they look, and looks around with a finger on a phone. */

let bundle: SpecBundle;
let css: string;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "set-tour-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("set-tour"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

type View = { x: number; z: number; toX: number; toZ: number };
const view = (page: Page) => page.evaluate(() => window.__tour.view()) as Promise<View>;

async function open(page: Page) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await page.addStyleTag({ content: css });
	await page.evaluate(() => window.__tour.open());
	await expect.poll(() => view(page)).toMatchObject({ x: 10, z: 10 });
}

/** How far a walk went ahead and to the right of where the visitor looks. */
function walked(from: View, to: View) {
	const [x, z] = [to.x - from.x, to.z - from.z];
	return { ahead: x * from.toX + z * from.toZ, right: -x * from.toZ + z * from.toX };
}

async function hold(page: Page, press: () => Promise<void>, release: () => Promise<void>) {
	const from = await view(page);
	await press();
	await expect.poll(async () => Math.hypot((await view(page)).x - from.x, (await view(page)).z - from.z)).toBeGreaterThan(0.3);
	await release();
	return walked(from, await view(page));
}

test("the keys walk to where the visitor looks", async ({ page }) => {
	await open(page);
	const key = (code: string) => hold(page, () => page.keyboard.down(code), () => page.keyboard.up(code));
	expect((await key("KeyW")).ahead).toBeGreaterThan(0.25);
	expect((await key("KeyS")).ahead).toBeLessThan(-0.25);
	expect((await key("KeyD")).right).toBeGreaterThan(0.25);
	expect((await key("KeyA")).right).toBeLessThan(-0.25);
});

test.describe("on a phone", () => {
	test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

	test("a finger turns the view, and the buttons walk that way", async ({ page }) => {
		await open(page);
		await expect(page.getByText("Drag to look", { exact: false })).toBeVisible();
		const touch = await page.context().newCDPSession(page);
		const finger = (type: "touchStart" | "touchMove" | "touchEnd", x?: number, y = 300) =>
			touch.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y }] });
		const before = await view(page);
		await finger("touchStart", 80);
		for (let x = 100; x <= 280; x += 20) await finger("touchMove", x);
		await finger("touchEnd");
		const after = await view(page);
		// Dragged to the right: what was on the left is in front now.
		expect(before.toX * after.toZ - before.toZ * after.toX).toBeLessThan(-0.5);

		const press = async (name: string) => {
			const box = await page.getByRole("button", { name }).boundingBox();
			if (!box) throw new Error(`no ${name}`);
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(390);
			return hold(page, async () => void (await finger("touchStart", box.x + box.width / 2, box.y + box.height / 2)), async () => void (await finger("touchEnd")));
		};
		expect((await press("Walk forward")).ahead).toBeGreaterThan(0.25);
		expect((await press("Walk back")).ahead).toBeLessThan(-0.25);
		expect((await press("Step right")).right).toBeGreaterThan(0.25);
		expect((await press("Step left")).right).toBeLessThan(-0.25);
		await page.screenshot({ path: test.info().outputPath("phone.png") });
	});
});
