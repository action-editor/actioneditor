/**
 * The installed artifact's floating window and global shortcuts
 * (page-bridge.ts starts this once the Claude desktop API is there).
 *
 * Neither needs access to the computer, so the shared copy has them too:
 *
 * - Global shortcuts ("shortcuts" permission): play/pause and five-second
 *   jumps from any app, and a chord that floats the window or brings the
 *   editor back.
 * - The floating window ("overlay" permission): the app's one window made
 *   small, frameless and always on top, showing the editor's preview with a
 *   few playback buttons. An artifact has a single window, so the editor is
 *   still running behind the floating view: its preview canvas is copied
 *   onto a canvas here, and the buttons run the editor's own shortcut actions
 *   by name (packages/actioneditor-editor/services/keyboard-shortcuts.ts).
 *
 * Changing a window's frame rebuilds the window and reloads the page, so
 * which of the two the window is has to be known when the page loads: it is
 * kept in this app's storage, and the same options are passed on every load.
 *
 * Nothing here records: an artifact is given no camera, microphone or screen.
 */
import { STANDALONE_DARK as D, STANDALONE_FONT } from "../../../lib/theme/standalone-page";

type WindowOptions = Record<string, unknown>;

/** The parts of the Claude desktop API used here (desktop.d.ts). Each may be missing on an older app. */
export interface FloatingDesktop {
	permissions: { state(name: string): Promise<string>; request(names?: string[]): Promise<Record<string, string>> };
	window: {
		setOptions(o: WindowOptions): Promise<{ applied: string; reloading?: boolean }>;
		show(): Promise<void>;
		setVisibleOnAllWorkspaces?(visible: boolean): Promise<void>;
	};
	globalShortcut?: { register(accelerator: string, callback: () => void): Promise<boolean> };
	Menu?: { setApplicationMenu(template: unknown[] | null): Promise<void> };
}

type Action = { label: string; run: () => void };
type Show = (text: string, action?: Action | Action[], progress?: number, dismiss?: boolean) => void;

const FLOATING_KEY = "ae.artifact.floating";
/** The editor's shortcut actions, run by name. */
const RUN = "actioneditor:run-shortcut";

/** Two modifiers and a key, as a global shortcut must be, and chords Windows accepts too. */
const CHORDS = {
	playPause: "Alt+Shift+P",
	back: "Alt+Shift+Left",
	forward: "Alt+Shift+Right",
	float: "Alt+Shift+F",
} as const;

const EDITOR_WINDOW: WindowOptions = { width: 1440, height: 900, minWidth: 960, minHeight: 600, backgroundColor: D.page };
const FLOATING_WINDOW: WindowOptions = {
	frame: false,
	alwaysOnTop: true,
	width: 480,
	height: 298,
	minWidth: 260,
	minHeight: 170,
	backgroundColor: "#000000",
};

function wantsFloating(): boolean {
	try {
		return localStorage.getItem(FLOATING_KEY) === "1";
	} catch {
		return false;
	}
}
function keepFloating(on: boolean): void {
	try {
		if (on) localStorage.setItem(FLOATING_KEY, "1");
		else localStorage.removeItem(FLOATING_KEY);
	} catch {
		/* not kept: the next load opens the editor */
	}
}

function run(action: string): void {
	window.dispatchEvent(new CustomEvent(RUN, { detail: action }));
}

export interface Floating {
	/** A button for the status strip while global shortcuts have not been allowed yet. */
	offer: Action | undefined;
	/** Whether this load is the floating view. */
	active: boolean;
}

/**
 * Sets the window up as the editor or the floating view, puts the app's menu
 * up and registers the global shortcuts already allowed. Resolves once the
 * window's options are settled, so the caller makes no setOptions of its own.
 */
export async function startFloating(desktop: FloatingDesktop, show: Show): Promise<Floating> {
	let floating = wantsFloating();
	// An Allow lasts until a newer version of the artifact loads; asking again
	// needs the person at the window, so a load in floating view falls back.
	if (floating && (await permission(desktop, "overlay")) !== "granted") {
		floating = false;
		keepFloating(false);
	}
	try {
		await desktop.window.setOptions(floating ? FLOATING_WINDOW : EDITOR_WINDOW);
	} catch {
		if (floating) {
			floating = false;
			keepFloating(false);
			await desktop.window.setOptions(EDITOR_WINDOW).catch(() => {});
		}
	}
	if (floating) {
		void desktop.window.setVisibleOnAllWorkspaces?.(true).catch(() => {});
		whenBody(() => view.mount(() => void toggle()));
	}

	let busy = false;
	async function toggle(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			const next = !wantsFloating();
			if (next) {
				let state = await permission(desktop, "overlay");
				if (state === "prompt") state = (await desktop.permissions.request(["overlay"]).catch(() => ({}) as Record<string, string>)).overlay ?? "prompt";
				if (state !== "granted") {
					show(
						state === "denied"
							? "Floating windows are turned off for Action Editor. Turn them on under Permissions in the app's menu."
							: "This copy of Claude cannot float an app's window.",
						undefined,
						undefined,
						true,
					);
					return;
				}
			}
			keepFloating(next);
			const res = await desktop.window.setOptions(next ? FLOATING_WINDOW : EDITOR_WINDOW).catch((err: unknown) => {
				keepFloating(!next);
				show(`The window could not be changed: ${err instanceof Error ? err.message : String(err)}`, undefined, undefined, true);
				return null;
			});
			if (!res) return;
			if (res.applied === "next_open") {
				show(next ? "Action Editor will float the next time it opens." : "The editor's window comes back the next time Action Editor opens.", undefined, undefined, true);
				return;
			}
			// A changed frame rebuilds the window and loads the page again; if this app did not, do it here.
			if (!res.reloading) location.reload();
		} finally {
			busy = false;
		}
	}

	let registered = false;
	async function register(): Promise<boolean> {
		if (registered || !desktop.globalShortcut) return registered;
		const on = await Promise.all([
			desktop.globalShortcut.register(CHORDS.playPause, () => run("playback.playPause")).catch(() => false),
			desktop.globalShortcut.register(CHORDS.back, () => run("playback.jump5Back")).catch(() => false),
			desktop.globalShortcut.register(CHORDS.forward, () => run("playback.jump5Forward")).catch(() => false),
			desktop.globalShortcut.register(CHORDS.float, () => void toggle()).catch(() => false),
		]);
		registered = on.some(Boolean);
		return registered;
	}
	async function turnOnShortcuts(): Promise<void> {
		let state = await permission(desktop, "shortcuts");
		if (state === "prompt") state = (await desktop.permissions.request(["shortcuts"]).catch(() => ({}) as Record<string, string>)).shortcuts ?? "prompt";
		if (state === "granted" && (await register())) {
			show(`Shortcuts are on in every app: ${keys(CHORDS.playPause)} plays or pauses, ${keys(CHORDS.back)} and ${keys(CHORDS.forward)} jump five seconds, ${keys(CHORDS.float)} floats the preview.`, undefined, undefined, true);
			setMenu();
			return;
		}
		show(
			state === "denied"
				? "Global shortcuts are turned off for Action Editor. Turn them on under Permissions in the app's menu."
				: "Global shortcuts are not available in this copy of Claude.",
			undefined,
			undefined,
			true,
		);
	}

	function setMenu(): void {
		void desktop.Menu?.setApplicationMenu([
			{ role: "editMenu" },
			{
				label: "Playback",
				submenu: [
					{ label: "Play or Pause", click: () => run("playback.playPause") },
					{ label: "Back 5 Seconds", click: () => run("playback.jump5Back") },
					{ label: "Forward 5 Seconds", click: () => run("playback.jump5Forward") },
					{ type: "separator" },
					registered
						? { label: `Shortcuts in Every App Are On (${keys(CHORDS.playPause)} Plays)`, enabled: false }
						: { label: "Turn On Shortcuts in Every App…", click: () => void turnOnShortcuts() },
				],
			},
			{
				label: "Window",
				submenu: [{ label: floating ? "Back to the Editor" : "Float Preview on Top", click: () => void toggle() }, { type: "separator" }, { role: "minimize" }, { role: "zoom" }],
			},
		]).catch(() => {});
	}

	const shortcuts = desktop.globalShortcut ? await permission(desktop, "shortcuts") : "unavailable";
	if (shortcuts === "granted") await register();
	setMenu();
	return { active: floating, offer: shortcuts === "prompt" ? { label: "Turn on shortcuts", run: () => void turnOnShortcuts() } : undefined };
}

function permission(desktop: FloatingDesktop, name: string): Promise<string> {
	return desktop.permissions.state(name).catch(() => "unavailable");
}

/** "Alt+Shift+P" as this system writes it. */
function keys(chord: string): string {
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const arrows: Record<string, string> = { Left: "←", Right: "→" };
	const parts = chord.split("+").map((part) => arrows[part] ?? part);
	if (!mac) return parts.join("+");
	return parts.map((part) => (part === "Alt" ? "⌥" : part === "Shift" ? "⇧" : part)).join("");
}

function whenBody(then: () => void): void {
	if (document.body) then();
	else document.addEventListener("DOMContentLoaded", then, { once: true });
}

/* ------------------------------------------------------------------ */
/* The floating view                                                   */
/* ------------------------------------------------------------------ */

const view = (() => {
	const css = `
:host{all:initial}
.view{position:fixed;inset:0;z-index:2147483640;background:#000;color:${D.text};font:13px/1.4 ${STANDALONE_FONT};display:grid;grid-template-rows:28px 1fr auto}
.top{app-region:drag;-webkit-app-region:drag;display:flex;align-items:center;padding:0 10px;color:${D.muted};font-weight:600;letter-spacing:.02em;user-select:none}
.stage{min-height:0;display:grid;place-items:center;overflow:hidden}
canvas{width:100%;height:100%;object-fit:contain;background:#000}
.empty{padding:0 16px;text-align:center;color:${D.muted}}
.bar{display:flex;gap:6px;justify-content:center;align-items:center;padding:8px;background:${D.surface};border-top:1px solid ${D.border}}
button{app-region:no-drag;-webkit-app-region:no-drag;font:600 13px ${STANDALONE_FONT};min-height:30px;min-width:44px;padding:0 10px;border-radius:8px;border:1px solid ${D.borderStrong};background:transparent;color:${D.text};cursor:pointer}
button.main{background:${D.accent};color:${D.onAccent};border-color:transparent;min-width:84px}
button:focus-visible{outline:2px solid ${D.accent};outline-offset:2px}
.gap{flex:1}`;

	function mount(backToEditor: () => void): void {
		const host = document.createElement("action-editor-floating");
		const root = host.attachShadow({ mode: "open" }); // open, so scripts/artifact/check.mjs can look at the picture
		const style = document.createElement("style");
		style.textContent = css;
		const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
			const node = document.createElement(tag);
			if (className) node.className = className;
			if (text) node.textContent = text;
			return node;
		};
		const box = el("div", "view");
		const top = el("div", "top", "Action Editor");
		const stage = el("div", "stage");
		const empty = el("p", "empty", "Opening your project…");
		const picture = el("canvas");
		picture.hidden = true;
		stage.append(empty, picture);
		const bar = el("div", "bar");
		const button = (label: string, name: string, onClick: () => void, className?: string) => {
			const b = el("button", className, label);
			b.type = "button";
			b.setAttribute("aria-label", name);
			b.addEventListener("click", onClick);
			return b;
		};
		bar.append(
			button("−5s", "Back 5 seconds", () => run("playback.jump5Back")),
			button("Play / Pause", "Play or pause", () => run("playback.playPause"), "main"),
			button("+5s", "Forward 5 seconds", () => run("playback.jump5Forward")),
			el("span", "gap"),
			button("Editor", "Back to the editor", backToEditor),
		);
		box.append(top, stage, bar);
		root.append(style, box);
		document.body.append(host);
		// The editor behind keeps a full-size layout: in a window this small it
		// would give its preview no room, and a preview with no size is not drawn.
		// (Only the outermost element of that name: the editor nests others inside.)
		const behind = document.createElement("style");
		behind.textContent =
			"html,body{overflow:hidden!important}.openreel-editor:not(.openreel-editor .openreel-editor){width:1440px!important;height:900px!important;min-height:900px!important;flex:none!important}";
		document.head.append(behind);

		// The editor's preview, copied here frame by frame. (A stream of the
		// canvas would carry no frame while the editor is paused and draws nothing.)
		// The canvas is replaced when a project opens, so it is looked up each time.
		const pen = picture.getContext("2d");
		let waited = 0;
		const draw = () => {
			const source = document.querySelector<HTMLCanvasElement>("canvas[data-ae-preview-canvas]");
			if (source?.width && source.height && pen) {
				if (picture.width !== source.width || picture.height !== source.height) {
					picture.width = source.width;
					picture.height = source.height;
				}
				pen.drawImage(source, 0, 0);
				picture.hidden = false;
				empty.hidden = true;
				waited = 0;
			} else {
				picture.hidden = true;
				empty.hidden = false;
				waited += 1;
				if (waited > 300) empty.textContent = "No project is open. Go back to the editor to open one.";
			}
		};
		draw();
		// A timer, not requestAnimationFrame, which stops while another app covers the window.
		setInterval(draw, 1000 / 30);
	}
	return { mount };
})();
