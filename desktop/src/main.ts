/**
 * Action Editor desktop app: the main process.
 *
 * One window that shows the editor in one of two places:
 *   - the copy bundled into the app (a local Next server on 127.0.0.1), which
 *     needs no network and no account;
 *   - the live site, for a signed-in account.
 * Both get the same small bridge from preload.ts. Anything else a page tries
 * to open goes to the system browser.
 */
import path from "node:path";
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	type MenuItemConstructorOptions,
	net,
	session,
	shell,
	type IpcMainEvent,
	type IpcMainInvokeEvent,
	type Session,
} from "electron";
import { startAgentIfEnabled, stopAgent } from "./agent";
import { registerNodeHostIpc, startNodeHostIfEnabled, stopNodeHost } from "./node-host";
import { registerBridge } from "./bridge";
import { localUrlFor, startAssetServer } from "./assets";
import { registerLocalAiIpc } from "./comfy";
import { registerAccountJobsIpc, startAccountJobs } from "./comfy-fleet";
import { closePlayer, stopLive } from "./live";
import { ensureOpenH264, openH264Status, setOpenH264Enabled } from "./native/openh264";
import { OPENH264_CREDIT, OPENH264_LICENSE_URL } from "../../lib/desktop/node/openh264";
import { exportDiagnostics } from "./diagnostics";
import { finishGoogleSignIn, startGoogleSignInInBrowser } from "./google-sign-in";
import { loadSiteChoice, registerSiteIpc, SIGN_IN_AFTER_SWITCH_ARG } from "./site";
import { initLog, log, logDir } from "./log";
import { initPlugins, lockPluginFrames, openPluginFile, openPluginLink, pluginRequestCheck, registerPluginIpc, registerPluginScheme } from "./plugins";
import { pluginFilesFromArgv } from "../../lib/desktop/plugin-open";
import { PLUGIN_LINK_SCHEME, pluginLinksFromArgv } from "../../lib/desktop/plugin-link";
import { urlForLog } from "../../lib/desktop/plugin-frames";
import { PROJECT_REPOSITORY } from "../../lib/site/project-home";
import {
	isAppOrigin,
	isExternalWebLink,
	isLocalRequest,
	liveOrigin,
	LOCAL_ORIGIN,
	LOCAL_PORT,
	originOf,
} from "./origins";
import { portInUse, startServer, stopServer } from "./server";
import { STANDALONE_DARK } from "../../lib/theme/standalone-page";

/** `AE_DESKTOP_OFFLINE=1`: refuse every request that leaves this computer, and log each. */
const OFFLINE_TEST = process.env.AE_DESKTOP_OFFLINE === "1";
const SHOW_DEVTOOLS = process.env.AE_DESKTOP_DEVTOOLS === "1";

/**
 * One storage area for the app, kept between launches. The name is fixed: a
 * rename would start an empty one.
 */
const PARTITION = "persist:action-editor";

/** What a page of the app may be granted. Everything else is refused. */
const ALLOWED_PERMISSIONS = new Set([
	"media",
	"display-capture",
	"persistent-storage",
	"fileSystem",
	"clipboard-read",
	"clipboard-sanitized-write",
	"fullscreen",
	"notifications",
]);

let mainWindow: BrowserWindow | null = null;

// The data folder keeps this name whatever the product is called later:
// projects and sign-in live in it.
app.setName("Action Editor");
// `AE_DESKTOP_USER_DATA`: a folder of its own for a test run, so it leaves the real one alone.
app.setPath("userData", process.env.AE_DESKTOP_USER_DATA || path.join(app.getPath("appData"), "ActionEditor"));

// Before the app is ready, or Chromium will not take it: the scheme plugin files are served from.
registerPluginScheme();

// A plugin file opened from outside (Finder, `open x.aeplugin`): macOS hands it over here, before the app is
// ready when the app was started by it. It is added switched off, like "Add plugin…" (plugins.ts, `openPluginFile`).
app.on("open-file", (event, file) => {
	event.preventDefault();
	openPluginFile(file);
});

// An install link (`actioneditor://plugin/install?…`, lib/desktop/plugin-link.ts, D38). macOS hands an opened
// link here; Windows and Linux pass it among a start's arguments, below. The app answers the scheme only once
// it is registered: in a packaged build by electron-builder.yml `protocols`, in a dev run by this call.
if (process.defaultApp) {
	if (process.argv.length >= 2) app.setAsDefaultProtocolClient(PLUGIN_LINK_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
} else {
	app.setAsDefaultProtocolClient(PLUGIN_LINK_SCHEME);
}
app.on("open-url", (event, url) => {
	event.preventDefault();
	openAppLink(url);
});

/** An opened `actioneditor://` link: Google sign-in coming back from the browser, or a plugin install. */
function openAppLink(url: string): void {
	if (!finishGoogleSignIn(url, mainWindow)) openPluginLink(url);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", (_event, argv, workingDirectory) => {
		// Windows and Linux: a plugin file double-clicked while the app runs arrives as a second start's arguments.
		for (const file of pluginFilesFromArgv(argv.slice(1), workingDirectory, path.resolve)) openPluginFile(file);
		for (const link of pluginLinksFromArgv(argv.slice(1))) openAppLink(link);
		if (!mainWindow) return;
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.focus();
	});
	// Windows and Linux: the app started by a double-click on a plugin file has it among its arguments.
	for (const file of pluginFilesFromArgv(process.argv.slice(1), process.cwd(), path.resolve)) openPluginFile(file);
	for (const link of pluginLinksFromArgv(process.argv.slice(1))) openAppLink(link);
	void app.whenReady().then(boot);
}

function appSession(): Session {
	return session.fromPartition(PARTITION);
}

/** The top frame of one of the app's two origins, and nothing else, may call the bridge. */
/**
 * Sign-in windows a page may open with window.open, by the name it gives them: Hugging Face's
 * OAuth popup (lib/compute/hf-oauth.ts). Every other window.open is denied (a web link goes to
 * the system browser). The popup shares the window's session, so its callback page can hand the
 * code back (postMessage, BroadcastChannel), and it never gets the bridge (trustedSender).
 */
const SIGN_IN_POPUPS = new Set(["ae-hf-oauth"]);
/** The webContents ids of the sign-in popups open now. */
const signInPopups = new Set<number>();

function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
	const frame = event.senderFrame;
	if (!frame || frame.parent !== null) return false;
	// A sign-in popup shows the site's own callback page at the end: that is still not the editor.
	if (signInPopups.has(event.sender.id)) return false;
	return isAppOrigin(frame.url);
}

function startUrl(): string {
	// Restarted by a new site choice (site.ts): straight to that site's sign-in page.
	if (process.argv.includes(SIGN_IN_AFTER_SWITCH_ARG)) return `${liveOrigin()}/login`;
	return process.env.AE_DESKTOP_START === "live" ? `${liveOrigin()}/app` : `${LOCAL_ORIGIN}/guest`;
}

function configureSession(ses: Session): void {
	ses.setPermissionRequestHandler((contents, permission, callback, details) => {
		const url = details.requestingUrl || contents?.getURL() || "";
		callback(isAppOrigin(url) && ALLOWED_PERMISSIONS.has(permission));
	});
	ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
		return isAppOrigin(requestingOrigin) && ALLOWED_PERMISSIONS.has(permission);
	});

	if (OFFLINE_TEST) log("offline-test", "on: requests that leave this computer are refused");
	ses.webRequest.onBeforeRequest((details, callback) => {
		// First, before anything is waved through as local: a plugin's frame gets its
		// own files and nothing else, this computer's servers included.
		const plugin = pluginRequestCheck(details);
		if (plugin) {
			callback(plugin.cancel ? { cancel: true } : {});
			return;
		}
		if (isLocalRequest(details.url)) {
			callback({});
			return;
		}
		// A model or a font the app holds: answered from this computer.
		if (details.method === "GET" || details.method === "HEAD") {
			const local = localUrlFor(details.url);
			if (local) {
				callback({ redirectURL: local });
				return;
			}
		}
		if (OFFLINE_TEST) {
			log("offline-test", `refused ${details.method} ${urlForLog(details.url, 300)}`);
			callback({ cancel: true });
			return;
		}
		callback({});
	});
	ses.webRequest.onErrorOccurred((details) => {
		// A refused request is logged above; an aborted one is the page changing its mind.
		if (details.error === "net::ERR_BLOCKED_BY_CLIENT" || details.error === "net::ERR_ABORTED") return;
		// Without the query: a library address carries its per-launch key there, and this log is what the diagnostics export ships.
		log("request", `${details.error} ${details.method} ${urlForLog(details.url, 300)}`);
	});
}

function createWindow(): BrowserWindow {
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 960,
		minHeight: 600,
		backgroundColor: STANDALONE_DARK.page,
		title: "Action Editor",
		show: false,
		webPreferences: {
			preload: path.join(__dirname, "preload.cjs"),
			partition: PARTITION,
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			// The preload also runs in frames inside the page, where it does one thing: it takes
			// WebRTC away from a plugin's frame (preload.ts). No frame gets Node, and no frame but
			// the top one gets the bridge.
			nodeIntegrationInSubFrames: true,
			webSecurity: true,
			// An export or a transcription keeps running with the window behind another.
			backgroundThrottling: false,
		},
	});
	win.once("ready-to-show", () => win.show());
	lockPluginFrames(win);

	// The window stays on the app's two origins. A link anywhere else is the system browser's.
	win.webContents.on("will-navigate", (event, url) => {
		// "Continue with Google": Google refuses this window, so the browser
		// does that step and hands the sign-in back (google-sign-in.ts).
		if (startGoogleSignInInBrowser(url)) {
			event.preventDefault();
			return;
		}
		// From the bundled editor to the live site (a sign-in or sign-up link):
		// only once the site answers. Leaving first would unload the open
		// project for a page that cannot load.
		if (originOf(url) === liveOrigin() && originOf(win.webContents.getURL()) === LOCAL_ORIGIN) {
			event.preventDefault();
			void openLiveWhenReachable(win, url);
			return;
		}
		if (isAppOrigin(url)) return;
		event.preventDefault();
		if (isExternalWebLink(url)) void shell.openExternal(url);
		log("window", `opened outside the app: ${urlForLog(url)}`);
	});
	win.webContents.setWindowOpenHandler(({ url, frameName }) => {
		// A sign-in popup opens blank, straight from a click, and the page then sends it to the sign-in.
		if (url === "about:blank" && SIGN_IN_POPUPS.has(frameName) && isAppOrigin(win.webContents.getURL())) {
			return {
				action: "allow",
				overrideBrowserWindowOptions: {
					width: 520,
					height: 720,
					parent: win,
					autoHideMenuBar: true,
					title: "Sign in",
					webPreferences: { nodeIntegrationInSubFrames: false },
				},
			};
		}
		if (isExternalWebLink(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	win.webContents.on("did-create-window", (child, { frameName }) => {
		if (!SIGN_IN_POPUPS.has(frameName)) return;
		const id = child.webContents.id;
		signInPopups.add(id);
		child.on("closed", () => signInPopups.delete(id));
		// The popup opens nothing more, and leaves https only for the system browser.
		child.webContents.setWindowOpenHandler(({ url }) => {
			if (isExternalWebLink(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
		child.webContents.on("will-navigate", (event, url) => {
			if (url.startsWith("https://")) return;
			event.preventDefault();
			log("window", `sign-in window kept from ${urlForLog(url)}`);
		});
	});
	win.webContents.on("render-process-gone", (_event, details) => {
		log("window", `page process gone: ${details.reason}`);
	});
	win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
		if (isMainFrame) log("window", `failed to load ${urlForLog(url)}: ${description} (${code})`);
	});
	win.on("closed", () => {
		if (mainWindow === win) mainWindow = null;
		closePlayer();
	});
	if (SHOW_DEVTOOLS) win.webContents.openDevTools({ mode: "detach" });
	return win;
}

/** Whether the live site answers right now. `OFFLINE_TEST` counts as no connection. */
async function liveSiteReachable(): Promise<boolean> {
	if (OFFLINE_TEST || !net.isOnline()) return false;
	try {
		const res = await net.fetch(`${liveOrigin()}/favicon.ico`, {
			method: "HEAD",
			cache: "no-store",
			signal: AbortSignal.timeout(5000),
		});
		return res.status < 500;
	} catch {
		return false;
	}
}

/** Load a page of the live site, or say why not and leave the window where it is. */
async function openLiveWhenReachable(win: BrowserWindow, url: string): Promise<void> {
	if (await liveSiteReachable()) {
		if (!win.isDestroyed()) void win.loadURL(url);
		return;
	}
	log("window", "live site not reachable; staying on the bundled editor");
	if (win.isDestroyed()) return;
	void dialog.showMessageBox(win, {
		type: "info",
		message: "No internet connection",
		detail:
			"Signing in and your online account need a connection. You can keep editing on this computer, and sign in when you are back online.",
		buttons: ["OK"],
	});
}

/**
 * Cisco's OpenH264 (Windows and Linux): the switch its licence asks for,
 * with Cisco's credit line on it. Off removes the file; on downloads it again
 * when this computer has no H.264 encoder of its own.
 */
function openH264MenuItems(): MenuItemConstructorOptions[] {
	const status = openH264Status();
	if (!status.applies) return [];
	return [
		{ type: "separator" },
		{
			label: `H.264 Video: ${OPENH264_CREDIT}`,
			type: "checkbox",
			checked: status.enabled,
			click: (item) => {
				void setOpenH264Enabled(item.checked)
					.catch((err) => log("media", `OpenH264 switch failed: ${err instanceof Error ? err.message : String(err)}`))
					.finally(buildMenu);
			},
		},
		{ label: "About OpenH264 and Its Licence…", click: () => void shell.openExternal(OPENH264_LICENSE_URL) },
		{ type: "separator" },
	];
}

function buildMenu(): void {
	const isMac = process.platform === "darwin";
	const template: MenuItemConstructorOptions[] = [
		...(isMac ? [{ role: "appMenu" as const }] : []),
		{ role: "fileMenu" },
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				{
					label: "Editor on This Computer",
					click: () => void mainWindow?.loadURL(`${LOCAL_ORIGIN}/guest`),
				},
				{
					label: "Editor Online",
					click: () => {
						if (mainWindow) void openLiveWhenReachable(mainWindow, `${liveOrigin()}/app`);
					},
				},
				{ type: "separator" },
				{ role: "reload" },
				{ role: "togglefullscreen" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "toggleDevTools" },
			],
		},
		{ role: "windowMenu" },
		{
			role: "help",
			submenu: [
				{ label: "Action Editor Website", click: () => void shell.openExternal(liveOrigin()) },
				// The project's own repository, whichever site the app is set to open.
				{ label: "Open Source: Star on GitHub", click: () => void shell.openExternal(PROJECT_REPOSITORY) },
				{
					label: "Open Source Licenses",
					click: () => void mainWindow?.loadURL(`${LOCAL_ORIGIN}/licenses`),
				},
				{
					label: "Show Logs",
					click: () => {
						const dir = logDir();
						if (dir) void shell.openPath(dir);
					},
				},
				...openH264MenuItems(),
				{
					label: "Export Diagnostics…",
					click: () => {
						const url = mainWindow?.webContents.getURL() ?? "";
						const mode = url.startsWith(LOCAL_ORIGIN) ? "the editor on this computer" : url.startsWith(liveOrigin()) ? "the editor online" : "nothing";
						void exportDiagnostics(mainWindow, mode);
					},
				},
			],
		},
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function boot(): Promise<void> {
	const file = initLog(path.join(app.getPath("userData"), "logs"));
	log("app", `Action Editor ${app.getVersion()} on ${process.platform} ${process.arch}, log at ${file}`);
	// The site to sign in to, before anything reads it (site.ts).
	loadSiteChoice();

	// Something else on the port: say so and stop. Another port would be another
	// address, and the editor would open with none of the user's projects.
	if (await portInUse(LOCAL_PORT)) {
		log("app", `port ${LOCAL_PORT} is taken`);
		dialog.showErrorBox(
			"Action Editor cannot start",
			`Another program on this computer is using port ${LOCAL_PORT}, which Action Editor needs. Close that program and open Action Editor again.`,
		);
		app.quit();
		return;
	}

	await startAssetServer();
	configureSession(appSession());
	registerSiteIpc(trustedSender);
	registerBridge({
		trustedSender,
		offline: OFFLINE_TEST,
		window: () => mainWindow,
		live: { session: appSession(), partition: PARTITION, preloadDir: __dirname },
		open: (where) => {
			if (where === "live") {
				if (mainWindow) void openLiveWhenReachable(mainWindow, `${liveOrigin()}/app`);
			} else void mainWindow?.loadURL(`${LOCAL_ORIGIN}/guest`);
			return true;
		},
	});
	registerPluginIpc({ trustedSender, window: () => mainWindow });
	registerLocalAiIpc(trustedSender);
	registerAccountJobsIpc(trustedSender);
	// Jobs from the person's linked browsers (node-host.ts), off until switched on in the editor.
	const nodeHostDeps = registerNodeHostIpc({
		trustedSender,
		window: () => mainWindow,
		editorOrigin: LOCAL_ORIGIN,
		siteOrigin: () => liveOrigin(),
		offline: OFFLINE_TEST,
	});
	// Available when the app last closed: take the account's jobs again (stage 5).
	startAccountJobs();
	await initPlugins(appSession());
	buildMenu();

	try {
		await startServer();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log("app", `server failed: ${message}`);
		dialog.showErrorBox("Action Editor cannot start", `${message}\n\nThe log is in ${logDir() ?? "the app's data folder"}.`);
		app.quit();
		return;
	}

	await startAgentIfEnabled();
	await startNodeHostIfEnabled(nodeHostDeps);

	mainWindow = createWindow();
	await mainWindow.loadURL(startUrl());

	// Cisco's H.264 codec, where this computer has no encoder of its own: in the background, after the window is up.
	void ensureOpenH264().finally(buildMenu);

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length > 0) return;
		mainWindow = createWindow();
		void mainWindow.loadURL(startUrl());
	});
}

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => {
	stopAgent();
	void stopNodeHost();
	stopLive();
	stopServer();
});

// No page of the app, and nothing it loads, gets a second window or a webview.
app.on("web-contents-created", (_event, contents) => {
	contents.on("will-attach-webview", (event) => event.preventDefault());
});
