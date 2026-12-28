"use client";

/**
 * This page's presence row, and the signed-in account's id.
 *
 * - useInternalUserId(): resolves the current internal users.id on the client
 *   (once, cached) via the GET /api/ghl/me cookie endpoint.
 *
 * - usePagePresence(): while a signed-in page is open it posts to
 *   /api/presence over HTTP: on connect, every HEARTBEAT_MS, when the page's
 *   state changes, when it goes to the background and when it closes. The
 *   server reads that row to decide whether a job can run in this tab
 *   (lib/mcp/page-runner.ts, lib/mcp/device-capability-routing.ts) and to list
 *   the account's devices.
 *
 * There is no socket: pages learn of changes made elsewhere by polling
 * (lib/hooks/use-visible-poll.ts).
 */

import { useEffect, useRef, useState } from "react";
import { getDeviceId } from "@/lib/clip/claim";
import { getEditorHost } from "@/packages/editor-host";
import { getPersistentDeviceId } from "@/lib/device/persistent-id";
import { getDeviceActivity, subscribeDeviceActivity } from "@/lib/device/activity";
import { isMobileBrowser } from "@/lib/device/mobile";
import { socialBrowserModelOk } from "@/lib/llm/backends/model-catalog";
import { isOwnModelId } from "@/lib/llm/backends/own-models";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import {
	heldSessionSavedHere,
	heldTemplateHere,
	heldUnsavedHere,
	isMcpRelayBundleStale,
	setPageStateFlusher,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";
import {
	getMcpAvailability,
	subscribeMcpAvailability,
} from "@/packages/actioneditor-editor/services/mcp-relay-availability";

// ─── Presence session manager (per tab / device) ──────────────────────────────
//
// Persists device sessions to the DB over HTTP (POST /api/presence). It is
// ref-counted per tab so that multiple hook instances in the same tab (e.g.
// clip-ideas-panel and another panel) record exactly ONE session for the
// device, not one per component.
//
// The server derives the user from the ae_session cookie, so we never send a
// user id from the client.

// Inside the 90 s presence window the relay and the pending route read
// (PRESENCE_WINDOW_MS). At 120 s a tab was "offline" for 30 s of every two
// minutes, and a hidden tab, whose timers Chrome aligns to once a minute,
// most of the time: routing then saw no device and sent tab-first work to a box.
const HEARTBEAT_MS = 60_000;

let presenceRefCount = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pagehideHandler: (() => void) | null = null;
const generatingGetters = new Set<() => boolean>();

function anyGenerating(): boolean {
	for (const fn of generatingGetters) {
		try {
			if (fn()) return true;
		} catch {
			// ignore a misbehaving getter
		}
	}
	return false;
}

/**
 * What this device can run, reported so the server can place heavy MCP jobs by
 * capability instead of handing them to whatever tab is open and learning the limit
 * from the failure. See lib/mcp/device-capability-routing.ts.
 *
 * Probed once per page through the shared device probe (lib/browser-ai/device-probe.ts),
 * which requests one real adapter per realm; that is not something to repeat on a
 * two-minute heartbeat.
 *
 * A probe that fails is not "capable". Sending nothing would leave whatever snapshot
 * the row held from an earlier page load (and an absent snapshot reads as capable),
 * so a failed probe reports `webgpu: false` plus the UA's mobile answer: GPU-heavy
 * jobs go elsewhere, everything else stays on this tab.
 */
let deviceCapabilities: Record<string, unknown> | null = null;
let capabilityProbe: Promise<void> | null = null;

/**
 * The browser AI ledger's view of this tab, merged into every heartbeat: what is
 * loaded, how much room the budget leaves, and whether the tab is under memory
 * pressure. Routing reads these to keep a transcription or an LLM job off a tab
 * that cannot hold one more model right now. Absent until the manager boots,
 * and absent means capable (see lib/mcp/device-capability-routing.ts).
 */
function liveAiCapabilities(): Record<string, unknown> {
	try {
		const snap = browserAiSnapshot?.();
		if (!snap) return {};
		const out: Record<string, unknown> = {
			loadedBytes: snap.resident.ramBytes + snap.resident.vramBytes + snap.otherRealms.ramBytes + snap.otherRealms.vramBytes,
			pressure: snap.pressure,
			ready: snap.entries
				.filter((e) => e.state === "ready")
				.map((e) => `${e.family}:${e.variant ?? ""}`)
				.slice(0, 30),
		};
		if (snap.budget) out.budgetBytes = snap.budget.ramBytes;
		const llm = snap.entries.find((e) => e.family === "llm" && e.state === "ready");
		if (llm) out.llmBytes = llm.ramBytes + llm.vramBytes;
		// A model the person added is known in this browser only, so the tab says what the server cannot look up.
		const own = llm?.variant?.split(":")[1];
		if (isOwnModelId(own)) out.llmWrites = socialBrowserModelOk(own);
		// The isolated AI window (lib/browser-ai/ai-window.ts): threads and
		// measured memory for language work while it is connected.
		out.isolated = (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
		out.aiWindow = aiWindowConnected?.() === true;
		return out;
	} catch {
		return {};
	}
}

type BrowserAiSnapshotFn = () => import("@/lib/browser-ai/model-manager").ManagerSnapshot | null;
let browserAiSnapshot: BrowserAiSnapshotFn | null = null;
let aiWindowConnected: (() => boolean) | null = null;
let browserAiUnsubscribe: (() => void) | null = null;
let pressureHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * What this page will claim, as the server needs to know it before it waits
 * for this tab (lib/mcp/page-runner.ts): whether the editor is on screen (a
 * saved-template render would load over it: lib/mcp/visible-editor.ts),
 * whether the editor session it holds is saved as it stands (a render of that
 * session's own template may then load over it), and whether the person set
 * the tab to Busy (renders are refused until Available).
 */
function pageCapabilities(): {
	editorOpen: boolean;
	busy: boolean;
	sessionSaved: boolean;
	heldTemplateId: string | null;
} {
	return {
		editorOpen: visibleEditorOpen(),
		busy: getMcpAvailability() === "busy",
		sessionSaved: heldSessionSavedHere(),
		heldTemplateId: heldTemplateHere(),
	};
}

/** How often the page state is compared with what was last posted. */
const PAGE_STATE_CHECK_MS = 3_000;
let pageStateTimer: ReturnType<typeof setInterval> | null = null;
let pageStateUnsubscribe: (() => void) | null = null;
let lastPageState = "";

/**
 * Post a heartbeat as soon as the editor opens or closes, a held session is
 * edited or saved, or Busy flips, rather than on the next 60 s one: until then
 * the server would hold a render for a tab that refuses it, or send work away
 * from a tab that just freed up. The editor host sets and deletes its save hook
 * on mount and unmount, and a session's hash has no event either, so they are
 * compared every few seconds; Busy has one.
 */
function watchPageState(): void {
	if (pageStateTimer) return;
	lastPageState = JSON.stringify(pageCapabilities());
	const check = () => {
		const now = JSON.stringify(pageCapabilities());
		if (now === lastPageState) return;
		lastPageState = now;
		scheduleCapabilityHeartbeat();
	};
	pageStateTimer = setInterval(check, PAGE_STATE_CHECK_MS);
	pageStateUnsubscribe = subscribeMcpAvailability(check);
	// A relay job that changed the page state (a session saved or edited) posts
	// it, and waits for the post, before its result goes out (mcp-relay-client.ts).
	// Whether the session holds unsaved work too, which the check above does not
	// read: an agent's edit in a background tab must not leave its last word
	// saying it has none (lib/mcp/save-first.ts).
	setPageStateFlusher(async () => {
		if (presenceRefCount === 0 || !deviceCapabilities) return;
		const now = JSON.stringify(pageCapabilities());
		if (now === lastPageState && heldUnsavedHere() === lastUnsaved) return;
		lastPageState = now;
		await postPresence("heartbeat");
	});
}

function unwatchPageState(): void {
	if (pageStateTimer) {
		clearInterval(pageStateTimer);
		pageStateTimer = null;
	}
	pageStateUnsubscribe?.();
	pageStateUnsubscribe = null;
	setPageStateFlusher(null);
}

/** Debounced extra heartbeat when pressure or the ready set changes. */
function scheduleCapabilityHeartbeat(): void {
	if (pressureHeartbeatTimer) return;
	pressureHeartbeatTimer = setTimeout(() => {
		pressureHeartbeatTimer = null;
		if (presenceRefCount > 0) postPresence("heartbeat");
	}, 2_000);
}

function watchBrowserAi(): void {
	if (browserAiUnsubscribe) return;
	void import("@/lib/browser-ai/ai-window")
		.then((aw) => {
			aiWindowConnected = aw.isAiWindowConnected;
			let was = aw.isAiWindowConnected();
			aw.subscribeAiWindow((s) => {
				const is = s.status === "connected";
				if (is !== was) {
					was = is;
					scheduleCapabilityHeartbeat();
				}
			});
		})
		.catch(() => {});
	void import("@/lib/browser-ai/model-manager")
		.then((mod) => {
			browserAiSnapshot = () => mod.getSnapshot();
			let last = "";
			browserAiUnsubscribe = mod.subscribe((snap) => {
				const key = `${snap.pressure}|${snap.entries
					.filter((e) => e.state === "ready")
					.map((e) => `${e.family}:${e.variant ?? ""}`)
					.join(",")}`;
				if (key !== last) {
					last = key;
					scheduleCapabilityHeartbeat();
				}
			});
		})
		.catch(() => {});
}

function probeCapabilities(): Promise<void> {
	if (capabilityProbe) return capabilityProbe;
	capabilityProbe = (async () => {
		try {
			// One probe for the whole app (lib/browser-ai/device-probe.ts): the
			// adapter, not `navigator.gpu`, because the property exists on machines
			// where requestAdapter then returns null, and the generative tools fail
			// on the adapter. A software adapter (SwiftShader) is a "no" as well.
			const { getDeviceProbe } = await import("@/lib/browser-ai/device-probe");
			const probe = await getDeviceProbe();
			deviceCapabilities = {
				tier: probe.tier,
				cpuCores: probe.cores,
				memoryGb: probe.deviceMemoryGb ?? 4,
				webgpu: !!probe.webgpu && !probe.webgpu.software,
				isMobile: probe.isMobile,
				// The layered estimate, so the server sees "32 GB" where deviceMemory
				// says 8. Routing treats it as an upper bound only.
				ramEstimateBytes: probe.ramEstimate.bytes,
				isolated: probe.crossOriginIsolated,
				...(probe.webgpu ? { gpuClass: probe.webgpu.gpuClass } : {}),
			};
			// Measured at 16:9 — one number, because the router compares it against a
			// requested short side, which is aspect-independent by construction. A
			// portrait frame can be *less* encodable than this at the same short side
			// (`isConfigSupported` over-reports portrait 4K), so erring here keeps
			// the work local, which is the bias this whole module is built around.
			if (probe.maxEncodeShortSide) {
				deviceCapabilities.maxEncodeShortSide = probe.maxEncodeShortSide;
			}
			watchBrowserAi();
		} catch {
			deviceCapabilities = { webgpu: false, isMobile: isMobileBrowser() };
		}
	})();
	return capabilityProbe;
}

/** What the last post said of this page's unsaved work: the flusher posts again when it changes. */
let lastUnsaved: boolean | null = null;

/**
 * What a post says this page can run and is doing: whatever the probe has
 * resolved by now (the first connect usually races it and sends nothing,
 * which is why the probe also triggers a follow-up post once it settles; the
 * server ignores an absent value rather than clearing what it already knows),
 * the browser AI ledger and the page state, and whether the page is on screen
 * and holds unsaved work. `unsaved` hashes the project, so it is read here,
 * once a post, not on the page-state check. lib/mcp/save-first.ts weighs a
 * page that stops answering by the last two.
 */
function presenceCapabilities(): Record<string, unknown> {
	lastUnsaved = heldUnsavedHere();
	return {
		...deviceCapabilities,
		...liveAiCapabilities(),
		...pageCapabilities(),
		visible: document.visibilityState === "visible",
		unsaved: lastUnsaved,
	};
}

/**
 * A page going to the background says so at once, with a beacon: Chrome may
 * freeze a hidden tab next, and a frozen tab that is then closed fires no
 * pagehide, so this is its last word on whether it holds unsaved work. It is
 * a "background" post, which never reopens the row: a tab closing sends it
 * with its pagehide disconnect, and they may land in either order. Back on
 * screen, it says so at once too, not at the next heartbeat.
 */
function onVisibilityChange(): void {
	if (presenceRefCount === 0) return;
	if (document.visibilityState === "hidden") void postPresence("background", true);
	else void postPresence("heartbeat");
}

/** Back from the back/forward cache: its pagehide closed the row, so it opens it again. */
function onPageShow(event: PageTransitionEvent): void {
	if (event.persisted && presenceRefCount > 0) void postPresence("connect");
}

/**
 * Resolves once every post is answered (or failed); callers mostly ignore it.
 * The posts start before the first await, so a disconnect at teardown still
 * goes out. `beacon`: sent with sendBeacon, which outlives the page.
 */
async function postPresence(
	action: "connect" | "heartbeat" | "background" | "disconnect",
	beacon = action === "disconnect",
): Promise<void> {
	if (typeof window === "undefined") return;
	// A tab whose bundle went stale across a deploy cannot run any browser tool,
	// so it must stop advertising itself as a place to run one: the MCP relay
	// dispatches to a browser whenever a presence row is live, and heartbeating
	// would reopen the row the relay just closed, leaving jobs pending until the
	// idle watchdog errored them. See isMcpRelayBundleStale.
	if (action !== "disconnect" && isMcpRelayBundleStale()) return;
	const posts: Promise<unknown>[] = [];
	// Durable device sessions stay keyed by the persistent (localStorage) id so
	// the same browser maps to a single Devices-panel row across tabs. MCP
	// editor pins use the per-tab `getDeviceId()` (`dev_*`) on job claims, so
	// we also heartbeat that id — otherwise `isDeviceOnline` looks up a device
	// that presence never wrote and every pinned `editor_*` 503s.
	const ids = [...new Set([getPersistentDeviceId(), getDeviceId()].filter(Boolean))];
	// Not read off a disconnect, and hashing the project would hold up the teardown.
	const capabilities = deviceCapabilities && action !== "disconnect" ? { capabilities: presenceCapabilities() } : {};
	for (const deviceId of ids) {
		const body = JSON.stringify({
			action,
			deviceId,
			userAgent: navigator.userAgent,
			isGenerating: anyGenerating(),
			activity: getDeviceActivity(),
			...capabilities,
		});

		// A disconnect runs during tab teardown, and a page going to the
		// background may be frozen next: sendBeacon survives both.
		if (beacon && typeof navigator.sendBeacon === "function") {
			try {
				navigator.sendBeacon(
					"/api/presence",
					new Blob([body], { type: "application/json" }),
				);
				continue;
			} catch {
				// fall through to keepalive fetch
			}
		}

		posts.push(
			fetch("/api/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				credentials: "include",
				keepalive: beacon,
			}).catch(() => {}),
		);
	}
	await Promise.all(posts);
}

function acquirePresenceSession() {
	presenceRefCount += 1;
	if (presenceRefCount !== 1) return;
	postPresence("connect");
	// Connect immediately, then report capability when the probe settles rather
	// than delaying presence behind a WebGPU adapter request. Only if the session
	// is still open — a page that unmounted in between must not reopen its row.
	void probeCapabilities().then(() => {
		if (presenceRefCount > 0 && deviceCapabilities) postPresence("heartbeat");
	});
	heartbeatTimer = setInterval(() => postPresence("heartbeat"), HEARTBEAT_MS);
	watchPageState();
	pagehideHandler = () => postPresence("disconnect");
	window.addEventListener("pagehide", pagehideHandler);
	window.addEventListener("pageshow", onPageShow);
	document.addEventListener("visibilitychange", onVisibilityChange);
}

/**
 * Presence for every page that runs the MCP relay (McpRelayMount). Settings,
 * uploads, activity and the other pages with no pipeline panel run the relay
 * and claim its jobs; without a row the server would read them as no open
 * tab, and a session start would go to a cloud editor or be refused
 * (lib/mcp/page-runner.ts). A session realm posts its own row, marked as one
 * (editor-session-boot.tsx), so a page opened as a realm is left out.
 */
export function useRelayPagePresence(enabled: boolean): void {
	useEffect(() => {
		if (!enabled || typeof window === "undefined") return;
		if (new URLSearchParams(window.location.search).has("__realm")) return;
		if (/\/media\/editor-session(?:\/|$)/.test(window.location.pathname)) return;
		acquirePresenceSession();
		return () => releasePresenceSession();
	}, [enabled]);
}

function releasePresenceSession() {
	presenceRefCount = Math.max(0, presenceRefCount - 1);
	if (presenceRefCount === 0) {
		if (heartbeatTimer) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = null;
		}
		unwatchPageState();
		if (pagehideHandler) {
			window.removeEventListener("pagehide", pagehideHandler);
			pagehideHandler = null;
		}
		window.removeEventListener("pageshow", onPageShow);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		postPresence("disconnect");
	}
}

// Push-on-change: when feature code reports a new activity and a session is
// open, persist it with an extra heartbeat so the DB reflects it soon instead
// of waiting up to HEARTBEAT_MS.
subscribeDeviceActivity(() => {
	if (presenceRefCount > 0) postPresence("heartbeat");
});

// ─── useInternalUserId ─────────────────────────────────────────────────────────

// ─── useInternalUserId ─────────────────────────────────────────────────────────

let cachedUserId: string | null | undefined; // undefined = not fetched yet
let userIdInflight: Promise<string | null> | null = null;

export function useInternalUserId(): string | null {
	const [userId, setUserId] = useState<string | null>(cachedUserId ?? null);

	useEffect(() => {
		// A guest has no account to look up, and asks nobody.
		if (cachedUserId === undefined && !getEditorHost().sync.account) cachedUserId = null;
		if (cachedUserId !== undefined) {
			setUserId(cachedUserId);
			return;
		}
		let cancelled = false;
		if (!userIdInflight) {
			userIdInflight = fetch("/api/ghl/me", { credentials: "include" })
				.then((r) => (r.ok ? r.json() : null))
				.then((d) => {
					cachedUserId = (d?.user?.userId as string | undefined) ?? null;
					return cachedUserId;
				})
				.catch(() => {
					cachedUserId = null;
					return null;
				});
		}
		userIdInflight.then((id) => {
			if (!cancelled) setUserId(id);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	return userId;
}

// ─── usePagePresence ─────────────────────────────────────────────────────────

export interface UsePagePresenceOptions {
	/** The signed-in account, or null (a guest, or not resolved yet): then nothing is posted. */
	userId: string | null;
	/** Latest local generating state, sampled on every post. */
	isGenerating?: () => boolean;
}

/**
 * Records this page as one of the account's open devices for as long as it is
 * mounted with a userId. Ref-counted at module scope, so one tab records a
 * single device session however many components call it.
 */
export function usePagePresence(opts: UsePagePresenceOptions): void {
	// Register this hook's generating getter into the shared set so every post
	// reflects it.
	const isGeneratingRef = useRef<(() => boolean) | undefined>(opts.isGenerating);
	isGeneratingRef.current = opts.isGenerating;
	const hasGenerating = !!opts.isGenerating;
	useEffect(() => {
		if (!hasGenerating) return;
		const getter = () => isGeneratingRef.current?.() ?? false;
		generatingGetters.add(getter);
		return () => {
			generatingGetters.delete(getter);
		};
	}, [hasGenerating]);

	const enabled = !!opts.userId;
	useEffect(() => {
		if (!enabled) return;
		acquirePresenceSession();
		return () => releasePresenceSession();
	}, [enabled]);
}
