/**
 * The app's own window for typing a key in (`secrets.ask`).
 *
 * A small window of the main process's making, modal over the editor. It is
 * not the editor's page and not a plugin's frame: neither can draw over it,
 * script it or read what is typed. Its page is one document built here
 * (lib/desktop/secret-prompt-page.ts) with no script of its own; this file
 * attaches the buttons and gets the value back as the answer of the script
 * it runs. The window has a session of its own, kept in memory, that loads
 * nothing and has no preload and no bridge.
 *
 * The value is returned to the caller in this process and goes nowhere else:
 * not to a page, not to the log.
 */
import { app, BrowserWindow, nativeTheme, type Session, session } from "electron";
import type { SecretPromptText } from "../../lib/desktop/plugin-prompt";
import { SECRET_PROMPT_SCRIPT, SECRET_PROMPT_SIZE, secretPromptHtml } from "../../lib/desktop/secret-prompt-page";

/** No `persist:`: nothing typed here is ever written to the disk by Chromium. */
const PARTITION = "secret-prompt";

let promptSession: Session | null = null;

function ownSession(): Session {
	if (promptSession) return promptSession;
	const ses = session.fromPartition(PARTITION);
	// The page is a `data:` document that needs nothing. Anything it could ask for is refused.
	ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith("data:") }));
	ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
	ses.setPermissionCheckHandler(() => false);
	promptSession = ses;
	return ses;
}

/**
 * Show the window and wait. Resolves with what was typed, or null when the
 * person cancelled or closed it.
 */
export async function askForSecret(input: { parent: BrowserWindow | null; text: SecretPromptText; lang: string }): Promise<string | null> {
	const parent = input.parent && !input.parent.isDestroyed() ? input.parent : null;
	const dark = nativeTheme.shouldUseDarkColors;
	const win = new BrowserWindow({
		...(parent ? { parent, modal: true } : {}),
		width: SECRET_PROMPT_SIZE.width,
		height: SECRET_PROMPT_SIZE.height,
		useContentSize: true,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		show: false,
		title: input.text.windowTitle,
		backgroundColor: dark ? "#1c1c1f" : "#f6f6f7",
		webPreferences: {
			session: ownSession(),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			devTools: false,
			spellcheck: false,
		},
	});
	win.setMenuBarVisibility(false);
	// A key is not for a screen recording or a shared screen.
	win.setContentProtection(true);
	win.webContents.on("will-navigate", (event) => event.preventDefault());
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	const closed = new Promise<null>((resolve) => win.once("closed", () => resolve(null)));
	try {
		await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(secretPromptHtml(input.text, { dark, lang: input.lang }))}`);
		if (win.isDestroyed()) return null;
		// A plugin can ask while the app is behind another one: bring the app forward, or the window waits unseen.
		if (parent) {
			if (parent.isMinimized()) parent.restore();
			parent.show();
		}
		app.focus({ steal: true });
		win.show();
		win.focus();
		const typed = win.webContents.executeJavaScript(SECRET_PROMPT_SCRIPT, true).then(
			(value: unknown) => (typeof value === "string" && value ? value : null),
			() => null,
		);
		return await Promise.race([typed, closed]);
	} catch {
		return null;
	} finally {
		if (!win.isDestroyed()) win.destroy();
	}
}
