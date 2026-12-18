import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, net, type IpcMainInvokeEvent } from "electron";
import {
	DEFAULT_SITE_ORIGIN,
	looksLikeActionEditorSite,
	SITE_DESCRIPTOR_PATH,
	savedSiteOrigin,
	siteLabel,
	siteOriginFrom,
} from "../../lib/desktop/site-choice";
import { log } from "./log";
import { liveOrigin, setLiveOrigin } from "./origins";

/**
 * The site the app signs in to (lib/desktop/site-choice.ts): Action Editor's
 * own, or another install the person named on the sign-in screen. Kept in
 * `site.json` in the app's settings folder. A new choice restarts the app, so
 * every part of it (the window's guard, plugins' site policy, the bridge)
 * starts on the same site.
 */

/** The account's job link (comfy-fleet.ts `linkFile`), named here so this file does not load that one. */
const ACCOUNT_LINK_FILE = "local-ai-account.json";

/** Started by a new choice: open that site's sign-in page first. */
export const SIGN_IN_AFTER_SWITCH_ARG = "--ae-sign-in";

function choiceFile(): string {
	return path.join(app.getPath("userData"), "site.json");
}

/** At start, before any window: the saved site, else the default. `AE_DESKTOP_SITE` wins (tests, another install). */
export function loadSiteChoice(): void {
	const forced = siteOriginFrom(process.env.AE_DESKTOP_SITE);
	let saved: string | null = null;
	try {
		saved = savedSiteOrigin(JSON.parse(fs.readFileSync(choiceFile(), "utf8")));
	} catch {
		/* none saved */
	}
	setLiveOrigin(forced ?? saved ?? DEFAULT_SITE_ORIGIN);
	if (liveOrigin() !== DEFAULT_SITE_ORIGIN) log("site", `signing in to ${siteLabel(liveOrigin())}${forced ? " (AE_DESKTOP_SITE)" : ""}`);
}

export function siteInfo(): { current: string; default: string } {
	return { current: liveOrigin(), default: DEFAULT_SITE_ORIGIN };
}

type ChooseResult = { ok: true } | { ok: false; error: "address" | "unreachable" | "not-action-editor" | "cancelled" | "same" };

/** Whether the address answers as an Action Editor install. */
async function isActionEditorSite(origin: string): Promise<boolean | null> {
	try {
		const res = await net.fetch(`${origin}${SITE_DESCRIPTOR_PATH}`, {
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) return false;
		return looksLikeActionEditorSite(await res.json().catch(() => null), origin);
	} catch {
		return null;
	}
}

async function chooseSite(event: IpcMainInvokeEvent, address: unknown): Promise<ChooseResult> {
	const origin = siteOriginFrom(address);
	if (!origin) return { ok: false, error: "address" };
	if (origin === liveOrigin()) return { ok: false, error: "same" };
	const isDefault = origin === DEFAULT_SITE_ORIGIN;
	if (!isDefault) {
		const answer = await isActionEditorSite(origin);
		if (answer === null) return { ok: false, error: "unreachable" };
		if (!answer) return { ok: false, error: "not-action-editor" };
	}
	const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
	const options = {
		type: "question" as const,
		buttons: [`Sign In to ${siteLabel(origin)}`, "Cancel"],
		defaultId: 0,
		cancelId: 1,
		message: `Sign in to ${siteLabel(origin)}?`,
		detail: isDefault
			? "The app restarts on Action Editor's sign-in page."
			: `The app restarts on that site's sign-in page. Its pages can then use what the app offers on this computer, as Action Editor's own do: files you open in the editor, the AI that runs here, and your plugins. Choose only a site you trust.\n\nYou can go back to ${siteLabel(DEFAULT_SITE_ORIGIN)} on the sign-in screen.`,
	};
	const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
	if (response !== 0) return { ok: false, error: "cancelled" };
	try {
		// The account's job link (comfy-fleet.ts) and its worker token are the old site's: dropped
		// here, so the app never polls that site again. comfy-fleet.ts also drops a link for any
		// site but the chosen one when it reads it.
		fs.rmSync(path.join(app.getPath("userData"), ACCOUNT_LINK_FILE), { force: true });
		const file = choiceFile();
		if (isDefault) fs.rmSync(file, { force: true });
		else fs.writeFileSync(file, `${JSON.stringify({ site: origin })}\n`, { mode: 0o600 });
	} catch (err) {
		log("site", `could not save the site: ${err instanceof Error ? err.message : String(err)}`);
		return { ok: false, error: "unreachable" };
	}
	log("site", `switching to ${siteLabel(origin)}; restarting`);
	const args = process.argv.slice(1).filter((a) => a !== SIGN_IN_AFTER_SWITCH_ARG);
	app.relaunch({ args: [...args, SIGN_IN_AFTER_SWITCH_ARG] });
	app.quit();
	return { ok: true };
}

export function registerSiteIpc(trustedSender: (event: IpcMainInvokeEvent) => boolean): void {
	ipcMain.handle("desktop:site-choose", async (event, address: unknown) => {
		if (!trustedSender(event)) return { ok: false, error: "address" };
		return chooseSite(event, address);
	});
}
