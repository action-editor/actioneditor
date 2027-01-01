import { type Page, expect, test } from "@playwright/test";

/**
 * What a guest changes is not lost with the page: the built site's own editor, reloaded right after a change and once
 * the change was saved. Until 2027-01 the editor saved once a minute, and a reload lost what was changed since.
 * test/browser/unsaved-copy.spec.ts has an account's cases, which need its templates.
 *
 * The change is made with the editor's own buttons. An AI app's tools need files the site is not built with here
 * (public/generated, written by `pnpm assets`).
 */

/** What the editor offers an AI app on its page (lib/agent-bridge/page-tools.ts). It is there once the editor can be worked in. */
interface PageTools {
	video(): Promise<{ clips: string[] }>;
}
type EditorWindow = { actionEditorTools: PageTools };

const offer = (page: Page) => page.getByTestId("unsaved-copy-banner");

const ready = (page: Page) => page.waitForFunction(() => "actionEditorTools" in window, null, { timeout: 60_000 });

const clips = (page: Page): Promise<string> =>
	page.evaluate(async () => (await (window as unknown as EditorWindow).actionEditorTools.video()).clips.join("\n"));

/** Puts a title on a row of its own. It says "New title". */
async function addTitle(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Add Track" }).click();
	await page.getByRole("menuitem", { name: "Text Track" }).click();
	await page.getByRole("button", { name: "Add to Text 1" }).first().click();
	await page.getByRole("menuitem", { name: "Add title" }).click();
	await expect.poll(() => clips(page)).toContain("New title");
}

test("a guest's change is offered after a reload that came before the save, and is kept once it was saved", async ({ page }) => {
	await page.goto("/guest");
	await page.getByRole("button", { name: "Continue as guest" }).click();
	await ready(page);
	await addTitle(page);
	await page.reload();

	await expect(offer(page)).toBeVisible({ timeout: 60_000 });
	await ready(page);
	expect(await clips(page)).not.toContain("New title");
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await clips(page)).toContain("New title");

	// Saved on this device a few seconds after it came back: the next opening has it, and asks nothing.
	await page.waitForTimeout(7_000);
	await page.reload();
	await ready(page);
	await expect.poll(() => clips(page)).toContain("New title");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});
