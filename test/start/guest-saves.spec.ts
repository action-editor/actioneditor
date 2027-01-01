import { type Page, expect, test } from "@playwright/test";

/**
 * What a guest changes is not lost with the page: the built site's own editor, reloaded right after a change and once
 * the change was saved. Until 2027-01 the editor saved once a minute, and a reload lost what was changed since.
 * test/browser/unsaved-copy.spec.ts has an account's cases, which need its templates.
 */

/** What the editor offers an AI app on its page (lib/agent-bridge/page-tools.ts). */
interface PageTools {
	run(tool: string, args: Record<string, unknown>): Promise<{ ok: boolean }>;
	video(): Promise<{ clips: string[] }>;
}
type EditorWindow = { actionEditorTools: PageTools };

const offer = (page: Page) => page.getByTestId("unsaved-copy-banner");

/** The editor can be worked in: these tools are there. */
const ready = (page: Page) => page.waitForFunction(() => "actionEditorTools" in window, null, { timeout: 60_000 });

const clips = (page: Page): Promise<string> =>
	page.evaluate(async () => (await (window as unknown as EditorWindow).actionEditorTools.video()).clips.join("\n"));

/** Adds a title, as an AI app working on the page does. The person is asked before the first step in a tab. */
async function addTitle(page: Page, text: string): Promise<void> {
	const done = page.evaluate(
		(t) => (window as unknown as EditorWindow).actionEditorTools.run("editor_add_text", { text: t, start: 0, duration: 4 }),
		text,
	);
	done.catch(() => {});
	await page.getByRole("button", { name: "Allow", exact: true }).click();
	expect((await done).ok).toBe(true);
}

test("a guest's change is offered after a reload that came before the save, and is kept once it was saved", async ({ page }) => {
	await page.goto("/guest");
	await page.getByRole("button", { name: "Continue as guest" }).click();
	await ready(page);
	await addTitle(page, "Typed just before");
	await page.reload();

	await expect(offer(page)).toBeVisible({ timeout: 60_000 });
	await ready(page);
	expect(await clips(page)).not.toContain("Typed just before");
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await clips(page)).toContain("Typed just before");

	// Saved on this device a few seconds after it came back: the next opening has it, and asks nothing.
	await page.waitForTimeout(7_000);
	await page.reload();
	await ready(page);
	await expect.poll(() => clips(page)).toContain("Typed just before");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
});
