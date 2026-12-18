/**
 * The parts of Electron the desktop app's main-process modules use, for the
 * AWS editor server (plain Node, no window). desktop/src/{library,assets,
 * native/*}.ts run unchanged on top of this: esbuild points `electron` here
 * (workers/aws/editor/build.mjs).
 *
 * ipcMain handlers are kept in a table that the server's /__ae/rpc route calls
 * (workers/aws/editor/server.ts), so the bridge a page sees is the same one the
 * desktop app gives it, carried over HTTPS instead of IPC.
 */
import { type ChildProcess, execFileSync, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

const DATA = process.env.AE_EDITOR_DATA || "/var/lib/ae-editor";
const RESOURCES = process.env.AE_EDITOR_RESOURCES || "/opt/ae-editor/resources";

// Electron sets this; the desktop modules read it when `app.isPackaged`.
(process as unknown as { resourcesPath: string }).resourcesPath = RESOURCES;

const emitter = new EventEmitter();

const paths: Record<string, string> = {
	userData: path.join(DATA, "app"),
	appData: DATA,
	documents: path.join(DATA, "projects"),
	temp: "/tmp",
	home: DATA,
	logs: path.join(DATA, "logs"),
};

let gpuVendors: number[] | null = null;

/**
 * NVIDIA's PCI vendor id when nvidia-smi sees a card, so hardwareReport() counts it as discrete graphics.
 * The first nvidia-smi after a boot can take many seconds (the card wakes up, and a new
 * volume still reads from its snapshot), so it gets 30, and only "no nvidia-smi at all" is
 * remembered as no card: a timeout is asked again next time.
 */
function readGpus(): number[] {
	if (gpuVendors) return gpuVendors;
	try {
		const out = execFileSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { encoding: "utf8", timeout: 30_000 });
		gpuVendors = out.trim() ? [0x10de] : [];
		return gpuVendors;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") gpuVendors = [];
		return [];
	}
}

export const app = {
	isPackaged: true,
	getVersion: () => process.env.AE_EDITOR_VERSION || "0.1.0",
	getName: () => "Action Editor",
	setName: (_name: string) => {},
	getPath: (name: string) => {
		const dir = paths[name] || path.join(DATA, name);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	},
	setPath: (name: string, value: string) => {
		paths[name] = value;
	},
	getGPUInfo: async (_level: string) => ({ gpuDevice: readGpus().map((vendorId) => ({ vendorId, active: true })) }),
	requestSingleInstanceLock: () => true,
	whenReady: () => Promise.resolve(),
	quit: () => process.exit(0),
	on: (event: string, fn: (...args: unknown[]) => void) => {
		emitter.on(event, fn);
		return app;
	},
	emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args),
};

export type IpcMainInvokeEvent = { senderFrame: { url: string; parent: null } | null; sender?: unknown };
export type IpcMainEvent = IpcMainInvokeEvent & { returnValue?: unknown };

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

/** Every `ipcMain.handle` the desktop modules register, by channel. */
export const handlers = new Map<string, Handler>();

export const ipcMain = {
	handle: (channel: string, fn: Handler) => {
		handlers.set(channel, fn);
	},
	on: (_channel: string, _fn: Handler) => {},
	removeHandler: (channel: string) => {
		handlers.delete(channel);
	},
};

/** The server has no window to ask the user in; a dialog is always cancelled. */
export const dialog = {
	showOpenDialog: async () => ({ canceled: true, filePaths: [] as string[] }),
	showMessageBox: async () => ({ response: 0 }),
};

export const BrowserWindow = {
	fromWebContents: (_contents: unknown) => null,
	getAllWindows: () => [] as unknown[],
};

export const shell = {
	openExternal: async (_url: string) => {},
	openPath: async (_path: string) => "",
};

/** `utilityProcess.fork` as a plain Node child process. */
export const utilityProcess = {
	fork: (modulePath: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: unknown }): ChildProcess =>
		fork(modulePath, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe", "ipc"] }),
};

export const net = { isOnline: () => true, fetch: (input: string, init?: RequestInit) => fetch(input, init) };
export const session = { fromPartition: () => ({}) };
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => {} };
export const webUtils = { getPathForFile: () => "" };
export const contextBridge = { exposeInMainWorld: () => {} };
export const ipcRenderer = {};

export default { app, ipcMain, dialog, BrowserWindow, shell, utilityProcess, net, session, Menu, webUtils, contextBridge, ipcRenderer };
