import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Accessibility floor for the editor chrome, in light and dark: axe-core
 * against WCAG 2.2 A/AA with the app's own stylesheet, so colour contrast is
 * measured on the real theme tokens.
 *
 * A baseline scan of actioneditor.com/guest on 2026-12-01 found unnamed rail
 * buttons, muted text and green buttons under 4.5:1, and view toggles under
 * 24 px. This keeps them from coming back. Only critical and serious findings
 * fail; moderate ones (landmarks, heading order) are printed.
 *
 * Automated checks find a minority of WCAG problems. Keyboard use and screen
 * readers still need a person.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const PARTS = [
	"toolbar",
	"pipeline-rail",
	"inspector",
	"timeline",
	"account-panel",
	"work-bar",
	"settings-plugins",
	"settings-plugins-elsewhere",
	"own-ai-keys",
	"clip-settings",
];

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
		entryPoints: [path.join(import.meta.dirname, "a11y-entry.ts")],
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
		...specBundleOutput("a11y"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

for (const theme of ["light", "dark"] as const) {
	test(`editor chrome has no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 1400 });
		await gotoHarness(page);
		// Whatever the parts ask the server for answers empty, so nothing waits.
		await page.route(`${HARNESS_ORIGIN}/api/**`, (route) =>
			route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
		);
		// Settings → AI Keys reads each working key's models; registered after the catch-all, so it answers first.
		await page.route(`${HARNESS_ORIGIN}/api/user/ai-keys/models**`, (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ models: [{ id: "claude-test-model", label: "Claude Test" }, { id: "claude-test-small", label: "Claude Test Small" }] }),
			}),
		);
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await expect.poll(() => page.evaluate(() => typeof window.__a11y?.mount)).toBe("function");

		const { failed } = await page.evaluate((t) => window.__a11y.mount(t), theme);
		expect(failed, "every part renders").toEqual({});
		for (const name of PARTS) {
			await expect(page.locator(`[data-a11y-part='${name}']`), `${name} is on the page`).toHaveCount(1);
		}
		await expect(page.locator("[data-account-panel='guest']")).toBeVisible({ timeout: 5_000 });
		await expect(page.getByRole("gridcell")).toHaveCount(11);
		// Settings → Plugins: the plugins listed, the running one with its command, its log and a permission to take back.
		await expect(page.locator("[data-plugin]")).toHaveCount(3);
		// A tool server: its address, a tool with its switch, and one it listed that cannot be switched on.
		await expect(page.locator("[data-plugin='toolserver.u1abcdef.example'] [data-plugin-server-address]")).toHaveText("https://mcp.example.com/mcp");
		await expect(page.getByRole("switch", { name: "Let the AI use search_docs from Example tools" })).toBeVisible();
		await expect(page.getByRole("switch", { name: "by_reference from Example tools cannot be switched on" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Add tool server…" })).toBeVisible();
		await expect(page.locator("[data-plugin='com.example.webhook'][data-plugin-state='running']")).toHaveCount(1);
		await expect(page.getByRole("button", { name: "Run Send the last export" })).toBeVisible();
		await expect(page.getByRole("log", { name: "Log of Webhook Export" })).toBeVisible();
		await expect(page.getByRole("switch", { name: "Switch Hello on" })).toBeVisible();
		await expect(page.locator("[data-plugins-elsewhere]")).toBeVisible();
		// AI Keys: a working key, a refused one and one not connected, and the working key's models in a select.
		const ownKeys = page.locator("[data-a11y-part='own-ai-keys']");
		const onAccount = ownKeys.locator("[data-own-ai-keys-place='account']");
		await expect(onAccount.locator("[data-own-key-status='connected']")).toHaveCount(1);
		await expect(onAccount.locator("[data-own-key-status='refused']")).toHaveCount(1);
		await expect(onAccount.locator("[data-own-key-status='none']")).toHaveCount(1);
		// Keys kept on this device: a locked vault holding one key, and the choice it answers here.
		const onDevice = ownKeys.locator("[data-own-ai-keys-place='device']");
		await expect(onDevice.locator("[data-device-vault='locked']")).toHaveCount(1);
		await expect(onDevice.locator("[data-own-key-status='locked']")).toHaveCount(1);
		await expect(onDevice.locator("[data-own-key-status='none']")).toHaveCount(2);
		await expect(ownKeys.locator("[data-own-key-use='clipping'][data-own-key-use-place='device']")).toHaveCount(1);
		await expect(ownKeys.locator("#own-ai-key-use-director option", { hasText: "Claude Test Small" })).toHaveCount(1);
		// A countdown's settings: every field named, and the see-through background's opacity slider.
		const clipSettings = page.locator("[data-a11y-part='clip-settings']");
		await expect(clipSettings.getByRole("spinbutton", { name: "Seconds" })).toBeVisible();
		await expect(clipSettings.getByRole("slider", { name: "Background opacity" })).toHaveValue("60");
		// Contrast measured mid-fade is a blend of two colours: wait for the panels to settle.
		await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"), null, {
			timeout: 10_000,
		});

		const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
		const shot = test.info().outputPath(`a11y-${theme}.png`);
		await page.screenshot({ path: shot, fullPage: true });
		await test.info().attach(`a11y-${theme}`, { path: shot, contentType: "image/png" });
		const report = (impacts: string[]) =>
			results.violations
				.filter((v) => impacts.includes(v.impact ?? ""))
				.map(
					(v) =>
						`[${v.impact}] ${v.id}: ${v.help}\n${v.nodes
							.slice(0, 5)
							.map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("").trim() ?? ""}`)
							.join("\n")}`,
				);

		const minor = report(["moderate", "minor"]);
		if (minor.length) console.log(`a11y (${theme}) moderate/minor:\n${minor.join("\n")}`);
		expect(report(["critical", "serious"]), `critical/serious axe findings in ${theme}`).toEqual([]);
	});
}
