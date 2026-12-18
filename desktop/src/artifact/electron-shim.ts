/**
 * What the helper gives the main-process code in place of Electron.
 *
 * The artifact helper (sidecar.ts) runs the desktop app's own handlers under
 * Node: the copied app's Electron binary with ELECTRON_RUN_AS_NODE=1, where
 * `require("electron")` is only a path. The build aliases "electron" to this
 * file. Only what those handlers use is here; anything a window would do is
 * asked of the editor page instead (`page`, set by the helper).
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** The helper's line to the editor page: calls it answers, events it is sent. */
export interface PageLine {
	ask(kind: string, payload: unknown): Promise<unknown>;
	event(channel: string, args: unknown[]): void;
}

let page: PageLine | null = null;
export function setPageLine(line: PageLine): void {
	page = line;
}

const env = process.env;
const home = os.homedir();
const paths: Record<string, string> = {
	home,
	appData: path.join(home, "Library", "Application Support"),
	userData: path.join(home, "Library", "Application Support", "ActionEditor"),
	documents: path.join(home, "Documents"),
	desktop: path.join(home, "Desktop"),
	downloads: path.join(home, "Downloads"),
	temp: os.tmpdir(),
	logs: path.join(home, "Library", "Logs", "ActionEditor"),
};
if (process.platform === "win32") {
	paths.appData = env.APPDATA || path.join(home, "AppData", "Roaming");
	paths.userData = path.join(paths.appData, "ActionEditor");
}

// The packaged app's Resources folder: the main-process code looks for bin/, models/ and fonts/ there.
// Electron sets it already, to the Resources of the binary this runs as (and
// may not let it be written); plain Node gets it from AE_RESOURCES.
if (!(process as unknown as { resourcesPath?: string }).resourcesPath && env.AE_RESOURCES) {
	try {
		Object.defineProperty(process, "resourcesPath", { value: env.AE_RESOURCES, configurable: true });
	} catch {
		/* left as Electron set it */
	}
}

const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

export const app = {
	isPackaged: true,
	getVersion: () => env.AE_APP_VERSION || "0.0.0",
	getName: () => "Action Editor",
	setName: () => {},
	getPath: (name: string) => paths[name] ?? paths.userData,
	setPath: (name: string, value: string) => {
		paths[name] = value;
	},
	getGPUInfo: async () => ({ gpuDevice: [] }),
	on: (name: string, fn: (...args: unknown[]) => void) => {
		listeners.set(name, [...(listeners.get(name) ?? []), fn]);
		return app;
	},
	emit: (name: string, ...args: unknown[]) => {
		for (const fn of listeners.get(name) ?? []) fn(...args);
	},
	quit: () => process.exit(0),
};

/** The one sender the helper has: the editor page at the other end of stdin/stdout. */
export const pageContents = {
	id: 1,
	isDestroyed: () => false,
	send: (channel: string, ...args: unknown[]) => page?.event(channel, args),
	once: () => pageContents,
	on: () => pageContents,
	off: () => pageContents,
	getURL: () => "artifact://action-editor/",
};

type Handler = (event: unknown, ...args: unknown[]) => unknown;
export const handlers = new Map<string, Handler>();
export const sendHandlers = new Map<string, Handler[]>();

export const ipcMain = {
	handle: (channel: string, fn: Handler) => {
		handlers.set(channel, fn);
	},
	removeHandler: (channel: string) => {
		handlers.delete(channel);
	},
	on: (channel: string, fn: Handler) => {
		sendHandlers.set(channel, [...(sendHandlers.get(channel) ?? []), fn]);
	},
};

/** The event a handler is given: the page is the sender, and it is trusted (only it can reach stdin). */
export function eventFor(): { sender: typeof pageContents; senderFrame: { url: string; parent: null }; returnValue?: unknown } {
	return { sender: pageContents, senderFrame: { url: pageContents.getURL(), parent: null } };
}

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (c: Buffer) => (out += c.toString()));
		child.on("close", (code) => resolve({ code, out: out.trim() }));
		child.on("error", () => resolve({ code: -1, out: "" }));
	});
}

const appleString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

interface MessageBoxOptions {
	type?: string;
	message?: string;
	detail?: string;
	buttons?: string[];
	defaultId?: number;
	cancelId?: number;
}

export const dialog = {
	/** Shown by the editor page, which answers with the button pressed. */
	showMessageBox: async (a: unknown, b?: unknown) => {
		const options = (b ?? a) as MessageBoxOptions;
		const answer = page ? ((await page.ask("dialog", options)) as { response?: number } | null) : null;
		return { response: typeof answer?.response === "number" ? answer.response : (options.cancelId ?? 0), checkboxChecked: false };
	},
	showErrorBox: (title: string, content: string) => {
		void page?.ask("dialog", { type: "error", message: title, detail: content, buttons: ["OK"] });
	},
	/** The system's own file picker, by AppleScript: the editor page cannot name a path. */
	showOpenDialog: async (a: unknown, b?: unknown) => {
		const o = (b ?? a) as { title?: string; defaultPath?: string };
		if (process.platform !== "darwin") return { canceled: true, filePaths: [] };
		const where = o.defaultPath ? ` default location (POSIX file ${appleString(path.dirname(o.defaultPath))})` : "";
		const r = await run("osascript", ["-e", `POSIX path of (choose file with prompt ${appleString(o.title || "Choose a file")}${where})`]);
		return r.code === 0 && r.out ? { canceled: false, filePaths: [r.out] } : { canceled: true, filePaths: [] };
	},
	showSaveDialog: async (a: unknown, b?: unknown) => {
		const o = (b ?? a) as { title?: string; defaultPath?: string };
		if (process.platform !== "darwin") return { canceled: true, filePath: undefined };
		const name = o.defaultPath ? path.basename(o.defaultPath) : "Untitled";
		const where = o.defaultPath ? ` default location (POSIX file ${appleString(path.dirname(o.defaultPath))})` : "";
		const r = await run("osascript", ["-e", `POSIX path of (choose file name with prompt ${appleString(o.title || "Save as")} default name ${appleString(name)}${where})`]);
		return r.code === 0 && r.out ? { canceled: false, filePath: r.out } : { canceled: true, filePath: undefined };
	},
};

export const shell = {
	openExternal: async (url: string) => {
		if (/^https?:\/\//i.test(url)) await run(process.platform === "win32" ? "explorer" : "open", [url]);
	},
	openPath: async (p: string) => {
		const r = await run(process.platform === "win32" ? "explorer" : "open", [p]);
		return r.code === 0 ? "" : "could not open";
	},
	showItemInFolder: (p: string) => {
		void run("open", ["-R", p]);
	},
};

export const net = {
	fetch: (input: string, init?: RequestInit) => fetch(input, init),
	isOnline: () => true,
};

/** No windows here: the editor page is the only one, and it is not this process's. */
export class BrowserWindow {
	static fromWebContents(): null {
		return null;
	}
	static getAllWindows(): BrowserWindow[] {
		return [];
	}
	isDestroyed(): boolean {
		return true;
	}
}

/**
 * No system key store under plain Node: desktop/src/secrets.ts refuses to keep
 * a secret here and says so, and never writes one as plain text.
 */
export const safeStorage = {
	isEncryptionAvailable: () => false,
	getSelectedStorageBackend: () => "unknown",
	encryptString: (_plain: string): Buffer => {
		throw new Error("no key store in the artifact helper");
	},
	decryptString: (_cipher: Buffer): string => {
		throw new Error("no key store in the artifact helper");
	},
};

export const webUtils = { getPathForFile: () => "" };
export const session = { fromPartition: () => ({}) };
export const utilityProcess = {};
export const Menu = { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) };
export const contextBridge = {};
export const ipcRenderer = {};
export const desktopCapturer = {};
// Imported by the plugin code (desktop/src/plugins.ts, secret-prompt.ts), which
// the helper carries and never runs: plugins live in the page here
// (lib/desktop/browser-plugins.ts). Each answers as an app with no windows.
export const protocol = { registerSchemesAsPrivileged: (_schemes: unknown[]): void => {} };
export const webContents = { getAllWebContents: (): never[] => [] };
export const nativeTheme = { shouldUseDarkColors: false };

export type BrowserWindowType = BrowserWindow;
export type IpcMainEvent = ReturnType<typeof eventFor>;
export type IpcMainInvokeEvent = ReturnType<typeof eventFor>;
export type WebContents = typeof pageContents;
export type Session = Record<string, unknown>;
export type MenuItemConstructorOptions = Record<string, unknown>;
export type UtilityProcess = Record<string, unknown>;

export default { app, ipcMain, dialog, shell, net, BrowserWindow, webUtils, session, utilityProcess, Menu };
