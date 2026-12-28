/**
 * AI apps driving the editor in this app's window.
 *
 * The app itself is the MCP server: an AI app on this computer calls
 * http://127.0.0.1:<port>/<secret>/mcp, the main process passes each call to
 * the editor page over the bridge, and the page runs it as its own AI chat
 * would. No program to install beside the app, no browser question, and no
 * server of ours. It is off until the person switches it on in the editor
 * (Settings → Connect AI apps).
 *
 * "Share with an AI on the web" starts a Cloudflare quick tunnel to the same
 * address for claude.ai, ChatGPT and other apps that cannot reach this
 * computer (lib/desktop/node/quick-tunnel.ts). It ends when it is switched
 * off or the app closes, and its first request waits for a yes here.
 */
import fs from "node:fs";
import path from "node:path";
import { app, type BrowserWindow, dialog, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, type WebContents } from "electron";
import { AgentBridgeCore, type TabLine } from "../../lib/agent-bridge/bridge-core";
import { type HttpMcp, newMcpSecret, startHttpMcp } from "../../lib/agent-bridge/node/http-mcp";
import type { TabToBridge } from "../../lib/agent-bridge/protocol";
import { ensureCloudflared, type QuickTunnel, startQuickTunnel } from "../../lib/desktop/node/quick-tunnel";
import { log } from "./log";

/** Next to the editor's own port (47615) and the browser bridge's (47631). */
const AGENT_PORT = 47632;

/** How the person reloads the editor in this app, for an AI to pass on when the editor is stuck. */
const RELOAD_HINT =
	process.platform === "darwin"
		? "in the Action Editor app, press Cmd+R or choose View, then Reload (the project is kept)"
		: "in the Action Editor app, press Ctrl+R or choose View, then Reload (the project is kept)";

const INSTRUCTIONS =
	"This drives the Action Editor video editor in the Action Editor app on the person's own computer. Every tool runs in the app's editor window. Call editor_connect first, then editor_state to see the open project. A tool that answers { status: \"running\", jobId } is still working: call editor_job with the jobId to wait for it. If a tool needs an AI model that is not on the computer, the answer has askUser: put that question to the person before calling again. If the editor stops answering or a tool never finishes, tell the person how to reload it: " +
	RELOAD_HINT +
	".";

type TunnelState = { state: "off" } | { state: "starting" } | { state: "on"; url: string } | { state: "error"; error: string };

export interface AgentStatus {
	enabled: boolean;
	/** The address for an AI app on this computer, when enabled. */
	url: string | null;
	/** Whether the editor page is attached and answering. */
	attached: boolean;
	tunnel: TunnelState;
	/** The address for an AI on the web, when the tunnel is on. */
	publicUrl: string | null;
}

interface Saved {
	enabled: boolean;
	secret: string;
}

interface Deps {
	trustedSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
	window: () => BrowserWindow | null;
	offline: boolean;
}

let deps: Deps | null = null;
let saved: Saved = { enabled: false, secret: "" };
let http: HttpMcp | null = null;
let tunnel: QuickTunnel | null = null;
let tunnelState: TunnelState = { state: "off" };
let attached: { contents: WebContents; line: TabLine } | null = null;

const core = new AgentBridgeCore({
	pairingLink: () => "",
	notAttached: () =>
		`The Action Editor app is open but its editor is not ready to take calls. Ask the person to reload it (${RELOAD_HINT}), then tell you.`,
});

function file(): string {
	return path.join(app.getPath("userData"), "agent.json");
}

function load(): void {
	try {
		const raw = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<Saved>;
		saved = { enabled: raw.enabled === true, secret: typeof raw.secret === "string" && raw.secret.length >= 24 ? raw.secret : "" };
	} catch {
		// First run.
	}
	if (!saved.secret) saved.secret = newMcpSecret();
}

function save(): void {
	try {
		fs.writeFileSync(file(), `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
	} catch (err) {
		log("agent", `could not save the setting: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function status(): AgentStatus {
	return {
		enabled: saved.enabled && http !== null,
		url: http ? http.localUrl : null,
		attached: core.isPaired(),
		tunnel: tunnelState,
		publicUrl: tunnelState.state === "on" && http ? `${tunnelState.url}${http.path}` : null,
	};
}

function tell(): void {
	const win = deps?.window();
	// While the window closes its page is gone before the window is: there is no one to tell.
	if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
	try {
		win.webContents.send("desktop:agent-status", status());
	} catch {
		// Closing.
	}
}

function stopTunnel(next: TunnelState = { state: "off" }): void {
	tunnel?.stop();
	tunnel = null;
	tunnelState = next;
}

/** The first request through a new tunnel: the person says whether an AI on the web may come in. */
async function approveRemote(): Promise<boolean> {
	const win = deps?.window();
	const options = {
		type: "question" as const,
		message: "Let an AI on the web edit here?",
		detail:
			"An AI app outside this computer just used the address you shared. It will be able to read and change the project open in Action Editor, use the files you added, and export. Allow this only if you gave the address to your own AI app just now.",
		buttons: ["Don't Allow", "Allow"],
		defaultId: 0,
		cancelId: 0,
	};
	const answer = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
	log("agent", answer.response === 1 ? "a remote AI app was allowed" : "a remote AI app was refused");
	return answer.response === 1;
}

async function start(): Promise<void> {
	if (http) return;
	http = await startHttpMcp(core, {
		port: AGENT_PORT,
		secret: saved.secret,
		version: app.getVersion(),
		server: { name: "action-editor-desktop", instructions: INSTRUCTIONS },
		reloadHint: RELOAD_HINT,
		approveRemote: process.env.AE_DESKTOP_AGENT_APPROVE === "1" ? async () => true : approveRemote,
		log: (line) => log("agent", line),
	});
}

async function stop(): Promise<void> {
	stopTunnel();
	const was = http;
	http = null;
	await was?.close().catch(() => undefined);
}

async function setEnabled(on: boolean): Promise<AgentStatus> {
	saved.enabled = on;
	save();
	if (on) await start();
	else await stop();
	tell();
	return status();
}

async function setTunnel(on: boolean): Promise<AgentStatus> {
	if (!on) {
		stopTunnel();
		tell();
		return status();
	}
	if (!http) return status();
	if (tunnelState.state === "on" || tunnelState.state === "starting") return status();
	if (deps?.offline) {
		tunnelState = { state: "error", error: "This computer is offline." };
		tell();
		return status();
	}
	tunnelState = { state: "starting" };
	tell();
	const port = http.port;
	try {
		const program = await ensureCloudflared({ dir: path.join(app.getPath("userData"), "bin", "cloudflared"), log: (line) => log("tunnel", line) });
		const started = await startQuickTunnel({
			program,
			port,
			home: path.join(app.getPath("userData"), "bin", "cloudflared", "home"),
			log: (line) => log("tunnel", line),
			onExit: (reason) => {
				tunnel = null;
				tunnelState = { state: "error", error: `${reason} Switch sharing on again for a new address.` };
				tell();
			},
		});
		// Switched off, or the endpoint closed, while Cloudflare was answering.
		if (tunnelState.state !== "starting" || !http) {
			started.stop();
			return status();
		}
		tunnel = started;
		http.resetRemoteApproval();
		tunnelState = { state: "on", url: started.url };
		log("agent", "shared with an AI on the web");
	} catch (err) {
		tunnelState = { state: "error", error: err instanceof Error ? err.message : String(err) };
	}
	tell();
	return status();
}

function detach(contents: WebContents): void {
	if (attached?.contents !== contents) return;
	core.detachTab(attached.line);
	attached = null;
	tell();
}

export function registerAgentIpc(d: Deps): void {
	deps = d;
	load();
	core.onToolsChanged(() => tell());

	ipcMain.handle("desktop:agent-status", (event) => (d.trustedSender(event) ? status() : null));
	ipcMain.handle("desktop:agent-enable", async (event, on: unknown) => {
		if (!d.trustedSender(event)) return null;
		try {
			return await setEnabled(on === true);
		} catch (err) {
			log("agent", `could not start: ${err instanceof Error ? err.message : String(err)}`);
			saved.enabled = false;
			save();
			return status();
		}
	});
	ipcMain.handle("desktop:agent-tunnel", (event, on: unknown) => (d.trustedSender(event) ? setTunnel(on === true) : null));
	// A new secret: every address given out before stops working.
	ipcMain.handle("desktop:agent-new-address", async (event) => {
		if (!d.trustedSender(event)) return null;
		const on = http !== null;
		await stop();
		saved.secret = newMcpSecret();
		save();
		if (on) await start();
		tell();
		return status();
	});
	// The editor page says it is ready to take calls. One page at a time: the last to attach has the line.
	ipcMain.on("desktop:agent-attach", (event) => {
		if (!d.trustedSender(event)) return;
		const contents = event.sender;
		if (attached?.contents === contents) core.detachTab(attached.line);
		const line: TabLine = {
			send: (message) => {
				try {
					if (!contents.isDestroyed()) contents.send("desktop:agent-to-page", message);
				} catch {
					// The page is closing.
				}
			},
			close: () => {},
		};
		attached = { contents, line };
		core.attachTab(line);
		contents.once("destroyed", () => detach(contents));
		// A reload or a move to another page: the page that attached is gone.
		// A change of address inside the same page (saving a template does one) leaves the page where it is.
		const onNavigation = (_e: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
			if (!isMainFrame || inPlace) return;
			contents.off("did-start-navigation", onNavigation);
			detach(contents);
		};
		contents.on("did-start-navigation", onNavigation);
	});
	ipcMain.on("desktop:agent-from-page", (event, message: unknown) => {
		if (!d.trustedSender(event) || attached?.contents !== event.sender) return;
		if (!message || typeof message !== "object") return;
		core.tabMessage(attached.line, message as TabToBridge);
		if ((message as { type?: unknown }).type === "hello") tell();
	});
}

/** Start the endpoint if it was on when the app last closed. */
export async function startAgentIfEnabled(): Promise<void> {
	if (!saved.enabled) return;
	try {
		await start();
	} catch (err) {
		log("agent", `could not start: ${err instanceof Error ? err.message : String(err)}`);
	}
}

export function stopAgent(): void {
	core.shutdown("Action Editor is closing.");
	void stop();
}
