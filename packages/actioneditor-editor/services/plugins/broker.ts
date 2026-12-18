/**
 * The plugin broker: the editor's side of desktop plugins.
 *
 * It runs in the editor bundled into the desktop app and nowhere else: it
 * needs `window.actionEditorDesktop.plugins`, which the app gives to that
 * page's top frame only. In the online window, the web app and the hidden
 * session frames `startPluginBroker` does nothing.
 *
 * For every plugin that is switched on and has a page it keeps one hidden
 * `<iframe sandbox="allow-scripts">`, loaded from the address the app hands
 * out (`plugins.frameUrl`). When the frame loads, the broker gives it one
 * MessagePort. That port is the plugin's identity: plain `message` events on
 * the window are never listened to, since any frame can send those.
 *
 * - Calls are checked and answered by ./line.ts against ./call-table.ts.
 * - Each running frame is pinged. One that stops answering is marked
 *   stopped, its process is ended by the app (nothing else brings a hung
 *   frame back) and its frame is made again; a second hang soon after and it
 *   waits for the user to restart it.
 * - When the app says the list changed (`plugins.onChanged`), frames are made
 *   and removed to match.
 * - What each plugin is doing is written to ./status.ts for the Plugins tab.
 * - A plugin with the `ui.panel` grant can ask for its page to be shown in
 *   the editor's side panel (./panel.ts). Its frame is not moved there, which
 *   would load it again: it is laid over the panel's slot and kept in step
 *   with it. One panel is open at a time.
 * - A plugin with the `ui.builtins` grant can hide built-in parts of the
 *   editor, or have its panel take the place of one (./builtins.ts). The
 *   broker says which parts are hidden now (`syncHiddenBuiltins`); the layout
 *   leaves them out. A panel that replaces a built-in one opens by itself
 *   when its page is ready, and closing it brings the built-in one back.
 * - A plugin with the `editor.presets` grant adds data to the editor's menus
 *   from its plugin.json alone: caption looks, animations, transitions,
 *   fonts, presets, stream destinations (./contributions.ts). The broker
 *   hands that file the list each time it reads it (`syncPluginContributions`);
 *   it needs no frame, so the data is there before the plugin's page starts
 *   and goes when the plugin is switched off, blocked or loses the grant.
 * - A plugin with the `ai.backend` grant offers AI models in the model picker
 *   (`contributes.llmBackends`, ./llm-backends.ts). The broker hands that file
 *   the list too (`syncPluginLLMBackends`): the backends are registered while
 *   the plugin is on and holds the grant, and a request for one of its models
 *   goes to that plugin's page and no other. Never in a livestream player.
 *
 * The broker reads two seams and owns neither (docs/PLUGGABLE-SEAMS.md):
 * what a plugin declared comes from its checked manifest
 * (lib/desktop/plugin-manifest.ts: `info.contributes`, `info.grants`), and
 * what it may call comes from ./call-table.ts. A new `contributes` key or a
 * new call is added there, with the files their headers list; nothing here
 * should test for one plugin's id or accept a field the validator does not.
 */
import { type DesktopBridge, type DesktopPluginInfo, type DesktopPlugins, desktopBridge } from "@/lib/desktop/bridge";
import { browserPlugins, PLUGIN_HOLDER_POLICY, selectPlayerPluginStore } from "@/lib/desktop/browser-plugins";
import { browserPluginsOnSite, cloudRenderPluginsPage } from "@/lib/desktop/browser-plugins-switch";
import { isSessionOnlyRealm } from "../editor-session-realm";
import { PLUGIN_PRESETS_PERMISSION, pluginAddsData, pluginHiddenParts } from "@/lib/desktop/plugin-manifest";
import { PLUGIN_STATUS_TEXT } from "@/lib/desktop/plugin-status-text";
import { setHiddenBuiltins } from "./builtins";
import { clearPluginContributions, PLAYER_DATA_CONTRIBUTIONS, syncPluginContributions } from "./contributions";
import { PluginCallQueue } from "./editor-tools";
import { makePluginHandlers } from "./handlers";
import { PluginLine } from "./line";
import { clearPluginLLMBackends, syncPluginLLMBackends } from "./llm-backends";
import { startPluginOpening } from "./opened";
import { getPluginPanel, getPluginPanelSlot, setPluginPanel, setPluginPanelActions } from "./panel";
import { PLUGIN_HEALTH, type PluginCommand, type PluginWanted, pingMissed, planFrames, restartAfterHang } from "./rules";
import { appendPluginLog, clearPluginStatuses, dropPluginStatus, getPluginStatus, pluginStatusIds, setPluginActions, updatePluginStatus } from "./status";
import { clearToolServers, syncToolServers } from "./tool-servers";
import { rememberPluginClipKindNames } from "./clip-kind-names";

/** How long a command's function may run before the person is told it did not finish. */
const COMMAND_MS = 60_000;
/** Refusals that are counted but not written down (a flood) reach the status this often. */
const REFUSED_FLUSH_MS = 500;

interface Frame {
	id: string;
	base: string;
	el: HTMLIFrameElement;
	/**
	 * In a browser page: the plugin's own frame, inside `el` (a holder, see
	 * `mountHeld`). Null in the desktop app, where `el` is the plugin's frame.
	 */
	inner: HTMLIFrameElement | null;
	port: MessagePort | null;
	line: PluginLine | null;
	ready: boolean;
	startTimer: ReturnType<typeof setTimeout> | null;
	pingTimer: ReturnType<typeof setInterval> | null;
	misses: number;
	pinging: boolean;
	/** Its page is showing in the editor's side panel. */
	shown: boolean;
	cleanups: Array<() => void>;
}

interface Running {
	bridge: Pick<DesktopBridge, "version" | "platform">;
	plugins: DesktopPlugins;
	container: HTMLDivElement;
	/** The keyboard's way out of the shown frame, backwards and forwards (`panelEdges`). */
	edges: PanelEdges;
	stopListening: () => void;
	/** A livestream player's broker (`clipKindsOnly`): it registers only the data a saved template can name. */
	player: boolean;
}

let running: Running | null = null;
let starts = 0;
const frames = new Map<string, Frame>();
const infos = new Map<string, DesktopPluginInfo>();
/** Plugins stopped for good after hanging twice, with the address they had: see `planFrames`. */
const held = new Map<string, string>();
/** When each plugin last hung. */
const hangs = new Map<string, number[]>();
/**
 * What to keep showing for a plugin that hung and was started again by itself:
 * without it the tab says "running" a moment later and nothing tells the
 * person why their command stopped. Kept until it is restarted or switched off.
 */
const hangNotes = new Map<string, string>();
/** `editor.call` and `media.add` from every plugin wait in this one line: they all write the one open project. */
const editorCalls = new PluginCallQueue();
const refusedWaiting = new Map<string, number>();
let refusedTimer: ReturnType<typeof setTimeout> | null = null;

function words(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------- the log

function flushRefused(): void {
	refusedTimer = null;
	for (const [id, count] of refusedWaiting) {
		const status = getPluginStatus(id);
		if (status) updatePluginStatus(id, { refusedCalls: status.refusedCalls + count });
	}
	refusedWaiting.clear();
}

function noteRefused(id: string, text: string | null): void {
	if (text) {
		appendPluginLog(id, "warn", text, { refused: true });
		return;
	}
	refusedWaiting.set(id, (refusedWaiting.get(id) ?? 0) + 1);
	if (!refusedTimer) refusedTimer = setTimeout(flushRefused, REFUSED_FLUSH_MS);
}

// ---------------------------------------------------------------- the side panel

/** A frame that is not in the panel: no size, not seen, not reachable by pointer, keyboard or screen reader. */
const HIDDEN_FRAME = "position:fixed;left:0;top:0;width:0;height:0;border:0;visibility:hidden;pointer-events:none;";

let stopWatchingSlot: (() => void) | null = null;
let watchedSlot: HTMLElement | null = null;

function hideFrame(frame: Frame): void {
	// The keyboard must not stay inside a page nobody can see.
	if (document.activeElement === frame.el) frame.el.blur();
	frame.el.style.cssText = HIDDEN_FRAME;
	frame.el.setAttribute("aria-hidden", "true");
	frame.el.setAttribute("tabindex", "-1");
	if (!frame.shown) return;
	frame.shown = false;
	frame.line?.emit("panel", { shown: false });
}

/** Keep the frame over the slot as the slot's size and place change. */
function watchSlot(slot: HTMLElement | null): void {
	if (slot === watchedSlot) return;
	stopWatchingSlot?.();
	stopWatchingSlot = null;
	watchedSlot = slot;
	if (!slot) return;
	const again = () => placePanel();
	const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(again);
	observer?.observe(slot);
	// The slot moves without changing size when the window does, or when the layout around it changes.
	observer?.observe(document.documentElement);
	if (slot.parentElement?.parentElement) observer?.observe(slot.parentElement.parentElement);
	window.addEventListener("resize", again);
	window.addEventListener("scroll", again, true);
	stopWatchingSlot = () => {
		observer?.disconnect();
		window.removeEventListener("resize", again);
		window.removeEventListener("scroll", again, true);
	};
}

/**
 * Lay the open panel's frame over the slot the editor's layout made for it,
 * and hide every other frame. The frame is never moved in the document.
 */
function placePanel(): void {
	const open = running ? getPluginPanel() : null;
	const slot = open ? getPluginPanelSlot() : null;
	const frame = open ? frames.get(open.id) : undefined;
	const show = frame?.ready && slot?.isConnected ? frame : null;
	for (const other of frames.values()) if (other !== show && other.shown) hideFrame(other);
	watchSlot(show ? slot : null);
	setEdges(Boolean(show));
	if (!show || !slot) return;
	const rect = slot.getBoundingClientRect();
	const style = show.el.style;
	style.position = "fixed";
	style.left = `${rect.left}px`;
	style.top = `${rect.top}px`;
	style.width = `${rect.width}px`;
	style.height = `${rect.height}px`;
	style.visibility = "visible";
	style.pointerEvents = "auto";
	// Above the editor's own layout (its workspace is z-10), under its floating panels, dialogs and menus
	// (--layer-* in app/theme/tokens.css start at 60).
	style.zIndex = "50";
	if (show.shown) return;
	show.shown = true;
	show.el.removeAttribute("aria-hidden");
	show.el.removeAttribute("tabindex");
	show.line?.emit("panel", { shown: true });
}

/**
 * The keyboard's way in and out of the shown frame.
 *
 * The frame is not inside the panel in the document (it is only laid over
 * it), so Tab would leave it for wherever the frames are kept: the end of the
 * page. Two elements that take focus stand either side of the frames. When
 * focus lands on one coming out of the frame it is passed to the panel's own
 * buttons, from where Tab goes on through the editor in the order it is seen;
 * when it lands on one from the page, it is passed into the frame.
 */
interface PanelEdges {
	before: HTMLSpanElement;
	after: HTMLSpanElement;
	stop(): void;
}

function panelEdges(): PanelEdges {
	// Whether the keyboard was last inside the shown frame: the window loses focus to it, and gets it back on leaving.
	let wasInFrame = false;
	const shown = () => [...frames.values()].find((frame) => frame.shown) ?? null;
	const shownFrame = () => shown()?.el ?? null;
	const onBlur = () => {
		const el = shownFrame();
		wasInFrame = Boolean(el) && document.activeElement === el;
	};
	const make = (to: "data-plugin-panel-focus" | "data-plugin-panel-close") => {
		const edge = document.createElement("span");
		edge.dataset.pluginPanelEdge = "";
		edge.tabIndex = -1;
		edge.setAttribute("aria-hidden", "true");
		edge.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;outline:none;";
		edge.addEventListener("focus", () => {
			const frame = shown();
			if (!frame) return;
			if (!wasInFrame) {
				focusFrame(frame);
				return;
			}
			wasInFrame = false;
			const panel = getPluginPanelSlot()?.parentElement;
			(panel?.querySelector<HTMLElement>(`[${to}]`) ?? panel?.querySelector<HTMLElement>("[data-plugin-panel-close]"))?.focus();
		});
		return edge;
	};
	const edges: PanelEdges = {
		before: make("data-plugin-panel-focus"),
		after: make("data-plugin-panel-close"),
		stop: () => window.removeEventListener("blur", onBlur),
	};
	window.addEventListener("blur", onBlur);
	return edges;
}

/** The edges take the keyboard only while a frame is shown. */
function setEdges(on: boolean): void {
	if (!running) return;
	for (const edge of [running.edges.before, running.edges.after]) edge.tabIndex = on ? 0 : -1;
}

/**
 * Tell the layout which built-in parts are hidden now (./builtins.ts): every
 * part a plugin that is on and holds `ui.builtins` hides, and the one panel
 * the open plugin panel replaces. Called whenever the list is read (a grant
 * given or taken back changes the list) and whenever the plugin panel opens
 * or closes.
 */
function syncHiddenBuiltins(): void {
	// Which parts a plugin hides is `pluginHiddenParts` (lib/desktop/plugin-manifest.ts): the grant, the
	// switch and the open panel are weighed there. A new rule belongs there, not in this loop.
	if (!running) {
		setHiddenBuiltins([]);
		return;
	}
	const open = getPluginPanel()?.id ?? null;
	const parts: string[] = [];
	for (const info of infos.values()) parts.push(...pluginHiddenParts(info, info.id === open));
	setHiddenBuiltins(parts);
}

/** Whether this plugin's panel stands in for a built-in one, and it is on with both grants for that. */
function replacesBuiltinPanel(id: string): boolean {
	const info = infos.get(id);
	return Boolean(info && pluginHiddenParts({ ...info, contributes: { panel: info.contributes?.panel } }, true).length > 0);
}

/**
 * Plugins whose replacing panel was already opened by itself: after the
 * person (or the plugin) closes it, it is not opened again until the plugin
 * is restarted or switched off and on, or its page asks with `ui.showPanel`.
 */
const autoPanelDone = new Set<string>();

function showPanel(id: string): void {
	const info = infos.get(id);
	setPluginPanel({ id, name: info?.name ?? id, label: info?.contributes.panel?.label ?? null });
	placePanel();
	syncHiddenBuiltins();
}

function closePanel(id?: string): void {
	const open = getPluginPanel();
	if (!open || (id !== undefined && open.id !== id)) return;
	setPluginPanel(null);
	placePanel();
	syncHiddenBuiltins();
}

function focusPanel(): void {
	const open = getPluginPanel();
	const frame = open ? frames.get(open.id) : undefined;
	if (frame?.shown) focusFrame(frame);
}

/** The keyboard into a frame: through the holder to the plugin's own frame in a browser page. */
function focusFrame(frame: Frame): void {
	frame.el.focus();
	frame.inner?.focus();
}

// ---------------------------------------------------------------- one frame

function closeLine(frame: Frame): void {
	if (frame.startTimer) clearTimeout(frame.startTimer);
	if (frame.pingTimer) clearInterval(frame.pingTimer);
	frame.startTimer = null;
	frame.pingTimer = null;
	frame.ready = false;
	frame.misses = 0;
	frame.pinging = false;
	// A page that is loading again is not shown until its script answers.
	if (frame.shown) hideFrame(frame);
	for (const cleanup of frame.cleanups.splice(0)) {
		try {
			cleanup();
		} catch {
			/* nothing to do about a cleanup that fails */
		}
	}
	frame.line?.close();
	frame.line = null;
	if (frame.port) {
		frame.port.onmessage = null;
		frame.port.close();
		frame.port = null;
	}
}

/** Remove a plugin's frame. Its status is left for the caller to set. */
function unmount(id: string): void {
	const frame = frames.get(id);
	if (!frame) return;
	frames.delete(id);
	closeLine(frame);
	frame.el.remove();
	updatePluginStatus(id, { commands: [] });
	placePanel();
}

function ping(frame: Frame): void {
	if (!frame.line || frame.pinging) return;
	frame.pinging = true;
	const sentAt = Date.now();
	const line = frame.line;
	line.request("ping", null, PLUGIN_HEALTH.pingTimeoutMs).then(
		() => {
			frame.pinging = false;
			frame.misses = 0;
		},
		() => {
			frame.pinging = false;
			// The line was closed, or another frame of this plugin took over: not this frame's miss.
			if (frames.get(frame.id) !== frame || frame.line !== line) return;
			if (!pingMissed({ sentAt, now: Date.now(), timeoutMs: PLUGIN_HEALTH.pingTimeoutMs })) return;
			frame.misses++;
			if (frame.misses >= PLUGIN_HEALTH.missesToStop) void hung(frame.id);
		},
	);
}

/** The frame loaded (again): give it a new port and wait for its script to answer on it. */
function handOver(frame: Frame): void {
	if (!running || frames.get(frame.id) !== frame) return;
	const { bridge, plugins } = running;
	const id = frame.id;
	closeLine(frame);
	updatePluginStatus(id, { state: "starting", commands: [] });
	const channel = new MessageChannel();
	const port = channel.port1;
	let commands: PluginCommand[] = [];
	const line: PluginLine = new PluginLine({
		grants: () => infos.get(id)?.grants ?? [],
		post: (message) => port.postMessage(message),
		refused: (text) => noteRefused(id, text),
		note: (text) => appendPluginLog(id, "warn", text),
		ready: () => {
			if (frame.line !== line || frame.ready) return;
			frame.ready = true;
			if (frame.startTimer) clearTimeout(frame.startTimer);
			frame.startTimer = null;
			updatePluginStatus(id, { state: "running", lastError: hangNotes.get(id) ?? null });
			frame.pingTimer = setInterval(() => ping(frame), PLUGIN_HEALTH.pingEveryMs);
			// A panel that takes the place of a built-in one opens by itself, once: the same path as `ui.showPanel`.
			// Not over another plugin's open panel, and not again after it was closed.
			if (replacesBuiltinPanel(id) && !autoPanelDone.has(id) && !getPluginPanel()) {
				autoPanelDone.add(id);
				showPanel(id);
			}
			// Its panel was open when it stopped or was reloaded: the new page takes its place.
			placePanel();
		},
		handlers: makePluginHandlers({
			id,
			info: () => infos.get(id) ?? null,
			bridge,
			plugins,
			commands: () => commands,
			setCommands: (next) => {
				commands = next;
				if (frame.line === line) updatePluginStatus(id, { commands: next });
			},
			emit: (event, params) => line.emit(event, params),
			log: (level, text) => appendPluginLog(id, level, text),
			onClose: (cleanup) => frame.cleanups.push(cleanup),
			request: (event, params, timeoutMs, onPart) => line.request(event, params, timeoutMs, onPart),
			showPanel: () => {
				if (frame.line === line) showPanel(id);
			},
			hidePanel: () => closePanel(id),
			calls: editorCalls,
		}),
	});
	frame.line = line;
	frame.port = port;
	port.onmessage = (event) => line.receive(event.data);
	frame.startTimer = setTimeout(() => void neverStarted(frame), PLUGIN_HEALTH.startMs);
	try {
		// "*": a sandboxed frame has no origin to name. The message holds nothing but the port.
		// In a holder, the plugin's page takes the line only from its own parent: the holder passes it on.
		if (frame.inner) frame.el.contentWindow?.postMessage({ type: HOLDER_INIT }, location.origin, [channel.port2]);
		else frame.el.contentWindow?.postMessage({ type: "init" }, "*", [channel.port2]);
	} catch (err) {
		appendPluginLog(id, "error", `could not reach the plugin's frame: ${words(err)}`);
	}
}

function mount(want: PluginWanted): void {
	if (!running || want.base === null) return;
	unmount(want.id);
	const el = document.createElement("iframe");
	const held = browserPluginsOnSite();
	// No allow-same-origin: the frame has no origin, so no cookies, no storage and no way into this page.
	// A holder (`mountHeld`) has no sandbox of its own: the page builds the plugin's frame inside it,
	// a nested frame takes every rule of the frames around it, and the holder runs nothing.
	if (!held) el.setAttribute("sandbox", "allow-scripts");
	el.setAttribute("aria-hidden", "true");
	el.setAttribute("tabindex", "-1");
	el.title = infos.get(want.id)?.name ?? want.id;
	el.dataset.pluginId = want.id;
	el.style.cssText = HIDDEN_FRAME;
	const frame: Frame = {
		id: want.id,
		base: want.base,
		el,
		inner: null,
		port: null,
		line: null,
		ready: false,
		startTimer: null,
		pingTimer: null,
		misses: 0,
		pinging: false,
		shown: false,
		cleanups: [],
	};
	frames.set(want.id, frame);
	updatePluginStatus(want.id, { state: "starting", lastError: hangNotes.get(want.id) ?? null, commands: [] });
	// If the frame never loads at all (its process is stuck), this is the only thing that notices.
	frame.startTimer = setTimeout(() => void neverStarted(frame), PLUGIN_HEALTH.startMs);
	// A site's page (the artifact's editor sits under Claude's own page policy, which already keeps its frames home).
	if (held) mountHeld(frame, want.base + want.main);
	else {
		// Every load: the plugin may reload its own page, and each document gets its own port.
		el.addEventListener("load", () => handOver(frame));
		el.src = want.base + want.main;
	}
	// Between the two edges, so that the keyboard leaves a shown frame onto one of them.
	running.container.insertBefore(el, running.edges.after);
}

/**
 * A plugin's frame in a browser page (lib/desktop/browser-plugins.ts) sits in
 * a holder: an empty page of this site whose only rule is that a frame in it
 * may show `blob:` pages. In the desktop app the main process keeps a plugin's
 * frame on its own page; in a browser nothing else would stop the plugin from
 * sending its frame to another site, with what it read in the address, and
 * that page would then be handed the plugin's line. The holder's `frame-src`
 * refuses that navigation. The plugin's own page keeps its own policy (no
 * network) and its sandbox (no origin, no forms, no pop-ups). The SDK takes
 * its line only from its parent, so the holder's one script passes it on.
 */
function mountHeld(frame: Frame, src: string): void {
	const holder = frame.el;
	// Its one script: the line from this page, passed on to the plugin's frame.
	const relay = `addEventListener("message",function(e){if(e.source!==parent||!e.data||e.data.type!=="${HOLDER_INIT}"||!e.ports||!e.ports[0])return;var f=document.querySelector("iframe");if(f&&f.contentWindow)f.contentWindow.postMessage({type:"init"},"*",[e.ports[0]]);});`;
	holder.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${PLUGIN_HOLDER_POLICY}"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style><script>${relay}</script></head><body></body></html>`;
	holder.addEventListener(
		"load",
		() => {
			if (frames.get(frame.id) !== frame) return;
			const doc = holder.contentDocument;
			if (!doc?.body) {
				appendPluginLog(frame.id, "error", "the plugin's frame could not be made");
				return;
			}
			const inner = doc.createElement("iframe");
			inner.setAttribute("sandbox", "allow-scripts");
			inner.title = holder.title;
			// Every load: the plugin may reload its own page, and each document gets its own port.
			inner.addEventListener("load", () => handOver(frame));
			inner.src = src;
			frame.inner = inner;
			doc.body.append(inner);
		},
		{ once: true },
	);
}

const HOLDER_INIT = "ae-holder-init";

/** End the plugin's process in the app, and make again the frames of any other plugin that shared it. */
async function endProcess(id: string): Promise<void> {
	if (!running) return;
	const { plugins } = running;
	try {
		const ended = await plugins.endProcess(id);
		for (const other of ended.plugins) {
			if (other === id || !frames.has(other)) continue;
			unmount(other);
			appendPluginLog(other, "warn", "started again: it shared a process that was ended");
		}
	} catch (err) {
		appendPluginLog(id, "error", `its process could not be ended: ${words(err)}`);
	}
}

/** The frame was made and its script never answered: no SDK in its page, or it is stuck from its first line. */
async function neverStarted(frame: Frame): Promise<void> {
	if (frames.get(frame.id) !== frame || frame.ready) return;
	const id = frame.id;
	const error = PLUGIN_STATUS_TEXT.pageDidNotStart;
	unmount(id);
	held.set(id, frame.base);
	updatePluginStatus(id, { state: "failed", lastError: error });
	appendPluginLog(id, "error", error);
	// A page that is stuck would otherwise keep a processor busy for as long as the app is open.
	await endProcess(id);
	await sync();
}

/** A running plugin stopped answering. */
async function hung(id: string): Promise<void> {
	const frame = frames.get(id);
	if (!frame) return;
	const now = Date.now();
	const earlier = hangs.get(id) ?? [];
	const again = restartAfterHang({ earlier, now });
	hangs.set(id, [...earlier.filter((at) => now - at <= PLUGIN_HEALTH.hangWindowMs), now]);
	unmount(id);
	if (again) hangNotes.set(id, PLUGIN_STATUS_TEXT.hungRestarted);
	else {
		held.set(id, frame.base);
		hangNotes.delete(id);
	}
	const error = again ? PLUGIN_STATUS_TEXT.hungRestarted : PLUGIN_STATUS_TEXT.hungTwice;
	updatePluginStatus(id, { state: "stopped", lastError: error });
	appendPluginLog(id, "error", error);
	await endProcess(id);
	await sync();
}

// ---------------------------------------------------------------- matching the list

let syncing: Promise<void> | null = null;
let syncAgain = false;

async function syncOnce(): Promise<void> {
	const now = running;
	if (!now) return;
	const list = await now.plugins.list();
	if (running !== now) return;
	infos.clear();
	for (const info of list) infos.set(info.id, info);
	// A clip whose plugin is off keeps its kind's own name (./clip-kind-names.ts).
	rememberPluginClipKindNames(list);
	// What plugins add as data (./contributions.ts): registered for those that are on and hold the grant,
	// taken out for the rest. Not waited for: it needs no frame, and a refusal is a line in the plugin's log.
	void syncPluginContributions(list, { player: now.player, log: appendPluginLog });
	// The AI models plugins answer (./llm-backends.ts): offered for those that are on and hold `ai.backend`,
	// taken out for the rest. A player registers none, whatever its list holds.
	syncPluginLLMBackends(list, { player: now.player, log: appendPluginLog });

	const wanted: PluginWanted[] = [];
	for (const info of list) {
		if (!info.enabled || !info.hasPage) continue;
		const url = await now.plugins.frameUrl(info.id);
		wanted.push(url.ok ? { id: info.id, base: url.base, main: url.main } : { id: info.id, base: null, main: "", error: url.error });
	}
	if (running !== now) return;

	const plan = planFrames({ wanted, mounted: new Map([...frames].map(([id, frame]) => [id, frame.base])), held });
	for (const id of plan.release) held.delete(id);
	for (const id of plan.unmount) unmount(id);
	// A plugin that left the list is forgotten; one that is off, or has no page, is shown as off.
	for (const id of pluginStatusIds()) {
		if (!infos.has(id)) {
			dropPluginStatus(id);
			hangs.delete(id);
			hangNotes.delete(id);
		}
	}
	// Tool servers have no frame: their tools are folded in from what the app listed (./tool-servers.ts).
	void syncToolServers(list, now.plugins);
	const wantedIds = new Set(wanted.map((want) => want.id));
	for (const info of list) {
		if (!wantedIds.has(info.id)) {
			hangNotes.delete(info.id);
			updatePluginStatus(info.id, { state: "off", lastError: null, commands: [] });
		}
	}
	// A panel belongs to a plugin that is switched on: it closes with it, and keeps its name.
	const panel = getPluginPanel();
	if (panel && !wantedIds.has(panel.id)) closePanel(panel.id);
	else if (panel) setPluginPanel({ id: panel.id, name: infos.get(panel.id)?.name ?? panel.name, label: infos.get(panel.id)?.contributes.panel?.label ?? null });
	// A plugin that is off (or gone) may open its replacing panel by itself the next time it is switched on.
	for (const id of [...autoPanelDone]) if (!wantedIds.has(id)) autoPanelDone.delete(id);
	// The list, a grant or the open panel may have changed what is hidden.
	syncHiddenBuiltins();
	for (const failed of plan.failed) updatePluginStatus(failed.id, { state: "failed", lastError: failed.error, commands: [] });
	for (const want of plan.mount) mount(want);
}

/** Make and remove frames to match the app's list. Calls while one is under way are folded into one more pass. */
function sync(): Promise<void> {
	if (syncing) {
		syncAgain = true;
		return syncing;
	}
	syncing = (async () => {
		do {
			syncAgain = false;
			try {
				await syncOnce();
			} catch (err) {
				console.warn("[plugins] could not read the plugin list:", err);
			}
		} while (syncAgain && running);
		syncing = null;
	})();
	return syncing;
}

// ---------------------------------------------------------------- the tab's two actions

/** Restart: end its process (a frame made again without that lands in the same, possibly stuck, process), read its files again, make its frame. */
async function restart(id: string): Promise<void> {
	if (!running) return;
	const { plugins } = running;
	held.delete(id);
	hangs.delete(id);
	hangNotes.delete(id);
	autoPanelDone.delete(id);
	unmount(id);
	// A tool server has no frame and no process: Reload asks the app to list its tools again.
	const hasPage = infos.get(id)?.hasPage !== false;
	if (infos.get(id)?.enabled && hasPage) updatePluginStatus(id, { state: "starting", lastError: null });
	if (hasPage) await endProcess(id);
	try {
		const result = await plugins.reload(id);
		if (!result.ok) {
			updatePluginStatus(id, { state: "failed", lastError: result.error });
			appendPluginLog(id, "error", result.error);
		}
	} catch (err) {
		updatePluginStatus(id, { state: "failed", lastError: words(err) });
	}
	await sync();
}

async function runCommand(id: string, commandId: string): Promise<void> {
	const frame = frames.get(id);
	const name = infos.get(id)?.name ?? id;
	try {
		if (!frame?.line || !frame.ready) throw new Error(PLUGIN_STATUS_TEXT.notRunning);
		await frame.line.request("command", { id: commandId }, COMMAND_MS);
	} catch (err) {
		// Told here, so the tab's button needs no error handling of its own.
		appendPluginLog(id, "error", `command "${commandId}" failed: ${words(err)}`);
		const [{ toast }, { pluginStatusPageText }] = await Promise.all([import("../../stores/notification-store"), import("@/lib/i18n/plugin-status-page-text")]);
		// The log stays English; the toast is in the page's language when the sentence is one of the app's own.
		toast.error(name, pluginStatusPageText(words(err)));
	}
}

// ---------------------------------------------------------------- start and stop

function tearDown(): void {
	const was = running;
	if (!was) return;
	running = null;
	setPluginActions(null);
	setPluginPanel(null);
	setHiddenBuiltins([]);
	autoPanelDone.clear();
	was.stopListening();
	for (const id of [...frames.keys()]) unmount(id);
	clearToolServers();
	void clearPluginContributions();
	clearPluginLLMBackends();
	watchSlot(null);
	setPluginPanelActions(null);
	was.edges.stop();
	was.container.remove();
	infos.clear();
	held.clear();
	hangs.clear();
	hangNotes.clear();
	refusedWaiting.clear();
	if (refusedTimer) clearTimeout(refusedTimer);
	refusedTimer = null;
	clearPluginStatuses();
}

/**
 * The plugins as a livestream player has them (./player.ts): those that draw
 * clips, each with the `clips.kinds` grant, and those that add data a saved
 * template can name, each with `editor.presets`; never anything else,
 * whatever the person approved for the editor. Every other call such a
 * plugin makes is refused as not granted, so its page can draw and do nothing
 * more: no panel, no commands, no tools, no reading of what is open, no
 * requests.
 *
 * Why the data is safe to pass on where nobody can answer a prompt: it is not
 * a new thing the plugin may do. `editor.presets` opens no call (no row of
 * ./call-table.ts names it), and a caption look, an animation, a transition
 * or a font is JSON the host itself reads and draws with; no code of the
 * plugin runs for it, in the editor or here. A player registers it only for a
 * plugin that already holds the grant: one the person approved in the app,
 * or one the site's owner approved into its directory with that permission
 * (`installForClipKinds`). A plugin that only adds data is given no frame at
 * all here (`hasPage: false`), so its page does not run in a player.
 *
 * A cloud render (./cloud-render.ts) runs this same narrowed broker, over a
 * list that already holds only the plugins the site's owner approved, with
 * the grants of CLOUD_RENDER_PLUGIN_PERMISSIONS
 * (lib/desktop/plugin-permission-sets.ts): the same two as here.
 *
 * `contributes.llmBackends` and the `ai.backend` grant are never passed on:
 * a player has nobody to pick a model, and a plugin that answers AI requests
 * is sent what a person typed. The copy below drops both, and
 * `syncPluginLLMBackends` registers nothing when `player` is set, so a list
 * that carried them anyway would still add no backend.
 */
function clipKindsOnly(plugins: DesktopPlugins): DesktopPlugins {
	// Names the `contributes` keys and the grants a player passes on. A key a player should
	// also have is added to this copy; every other key is dropped here on purpose.
	return {
		...plugins,
		list: async () =>
			(await plugins.list())
				.map((info) => {
					const draws = (info.contributes?.clipKinds?.length ?? 0) > 0 && info.grants.includes("clips.kinds");
					const data = pluginAddsData(info) ? Object.fromEntries(PLAYER_DATA_CONTRIBUTIONS.map((key) => [key, info.contributes[key]]).filter(([, value]) => value !== undefined)) : {};
					const adds = Object.keys(data).length > 0;
					if (!draws && !adds) return null;
					return {
						...info,
						grants: [...(draws ? ["clips.kinds"] : []), ...(adds ? [PLUGIN_PRESETS_PERMISSION] : [])],
						contributes: { ...(draws ? { clipKinds: info.contributes.clipKinds } : {}), ...data },
						hasPage: draws && info.hasPage,
					};
				})
				.filter((info): info is DesktopPluginInfo => info !== null),
	};
}

/** True in a frame whose parent page is this page's own origin (a frame inside the editor). */
function parentIsSameOrigin(): boolean {
	if (window.parent === window) return false;
	try {
		return window.parent.location.origin === window.location.origin;
	} catch {
		return false;
	}
}

/**
 * Start the broker when the editor opens. Returns the function that stops it
 * (the editor closed). Safe to call anywhere and more than once: it does
 * nothing outside the desktop app's bundled editor, and a second start shares
 * the first one's frames.
 */
export function startPluginBroker(options: { clipKindsOnly?: boolean; cloudRender?: boolean } = {}): () => void {
	if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
	// A player keeps what it adds by itself apart from the editor's plugins. Before the first read.
	if (options.clipKindsOnly) selectPlayerPluginStore();
	// The editor published as a Claude artifact keeps its plugins in the browser (lib/desktop/browser-plugins.ts).
	const inBrowser = browserPlugins();
	const desktop = desktopBridge();
	const bridge = inBrowser ? { version: desktop?.version ?? "artifact", platform: "browser" } : desktop;
	const all = inBrowser ?? desktop?.plugins;
	const plugins = all && options.clipKindsOnly ? clipKindsOnly(all) : all;
	// A frame inside the editor (a hidden session realm) is never given the bridge; asked anyway, in case.
	// The artifact's editor is itself a frame, in Claude's page: what rules a realm out there
	// is a parent the editor can read, which only a frame inside the editor has.
	// A cloud render machine's page (./cloud-render.ts) may be one that holds a single editor session.
	// It is a page of its own, never a frame inside an editor, and its broker only draws (`clipKindsOnly`),
	// so the session-realm rule, which keeps hidden frames in a person's tab from running plugins, is not asked there.
	const cloudRender = options.cloudRender === true && options.clipKindsOnly === true && cloudRenderPluginsPage() && window.top === window.self;
	if (!bridge || !plugins || (isSessionOnlyRealm() && !cloudRender) || (inBrowser ? parentIsSameOrigin() : window.top !== window.self)) {
		return () => undefined;
	}

	starts++;
	if (!running) {
		const container = document.createElement("div");
		container.dataset.pluginFrames = "";
		// No size and nothing clipped: a frame in the panel is laid out from here over the panel's slot.
		// Each hidden frame is hidden by itself (`HIDDEN_FRAME`, `aria-hidden`), not by this element.
		container.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;";
		const edges = panelEdges();
		container.append(edges.before, edges.after);
		document.body.appendChild(container);
		// An app from before the change notice has no `onChanged`: the frames are then matched once, at start.
		const stopChanged = typeof plugins.onChanged === "function" ? plugins.onChanged(() => void sync()) : () => undefined;
		// Plugin files opened from outside the app or dropped on the window (./opened.ts). Not in a player.
		const stopOpening = options.clipKindsOnly ? () => undefined : startPluginOpening(plugins);
		const stopListening = () => {
			stopChanged();
			stopOpening();
		};
		running = { bridge, plugins, container, edges, stopListening, player: options.clipKindsOnly === true };
		setPluginActions({ restart, runCommand });
		setPluginPanelActions({ close: () => closePanel(), focus: focusPanel, place: placePanel });
		void sync();
	}

	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		starts--;
		// Not at once: React's development double-mount stops and starts in the same tick.
		setTimeout(() => {
			if (starts === 0) tearDown();
		}, 0);
	};
}
