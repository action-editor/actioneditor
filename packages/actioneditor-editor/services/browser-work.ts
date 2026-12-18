"use client";

/**
 * browser-work.ts — the work of every tab of this browser, for the bars in the
 * bottom-right corner (a guest's components/guest-editor/guest-work-bar.tsx,
 * an account's app/(workspace)/workspace/automation-status-bar.tsx).
 *
 * This tab's own list is local-work.ts plus the tasks it runs for other tabs
 * on a model it holds (lib/browser-ai/shared-models/remote-tasks.ts).
 * lib/browser-ai/work-share.ts shares it with the other tabs over a
 * BroadcastChannel and merges theirs in, each marked with its tab; an X on
 * another tab's row is passed to that tab. Nothing leaves this browser.
 *
 * Starts with the first bar that shows the list. A hidden editor-session
 * iframe or a box's page lists its own work and shares nothing: its jobs are
 * the account's job rows, and nobody looks at it.
 */

import { useSyncExternalStore } from "react";
import { getSharedHost } from "@/lib/browser-ai/model-manager";
import { realmId } from "@/lib/browser-ai/realm-sync";
import type { ChannelLike } from "@/lib/browser-ai/shared-models/host";
import { browserLocks } from "@/lib/browser-ai/shared-models/locks";
import { listRemoteTasks, subscribeRemoteTasks } from "@/lib/browser-ai/shared-models/remote-tasks";
import {
	type BrowserWorkItem,
	mergeBrowserWork,
	type OwnWorkRow,
	RemoteTaskRows,
	toSharedRow,
	WORK_LIST_CHANNEL,
	WorkShare,
	type WorkShareStats,
} from "@/lib/browser-ai/work-share";
import { useProjectStore } from "../stores/project-store";
import { listLocalWork, subscribeLocalWork } from "./local-work";

export type { BrowserWorkItem };
export { countedWork } from "@/lib/browser-ai/work-share";

interface Runtime {
	share: WorkShare | null;
	remote: RemoteTaskRows;
	stop: () => void;
}

let rt: Runtime | null = null;
let cache: BrowserWorkItem[] | null = null;
let viewers = 0;
const listeners = new Set<() => void>();
const EMPTY: BrowserWorkItem[] = [];
/** A hot reload evaluates this module again: the old copy's channel is closed first, so a tab is never listed twice. */
const HMR_KEY = "__ecBrowserWorkStop";

function emit(): void {
	cache = null;
	for (const fn of listeners) {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

/** Something in this tab's own list changed. */
function changedHere(): void {
	rt?.share?.localChanged();
	emit();
}

/** A hidden editor-session iframe, or a box's page. */
function quietRealm(): boolean {
	const w = window as unknown as { __editorRealmRole?: string; __isSaladWorker?: boolean };
	return w.__editorRealmRole === "session" || w.__isSaladWorker === true || /\/media\/editor-session(\/|$)/.test(location.pathname);
}

/** The project's name on an editor page, for the other tabs to say which tab a row is in. */
function tabTitle(): string | null {
	// Elsewhere the project store holds an empty default project with a made-up name.
	if (!/\/media\/editor\/|^\/guest(\/|$)|^\/wp\/editor|^\/$/.test(location.pathname)) return null;
	try {
		const name = useProjectStore.getState().project?.name?.trim();
		if (!name || /^untitled( template| project)?$/i.test(name)) return null;
		return name.slice(0, 80);
	} catch {
		return null;
	}
}

function ownRows(): OwnWorkRow[] {
	const rows: OwnWorkRow[] = listLocalWork();
	return rt ? rows.concat(rt.remote.rows()) : rows;
}

/** Another tab's X on one of this tab's rows: that row's own cancel. */
function cancelOwn(key: string): boolean {
	const row = ownRows().find((r) => r.key === key);
	if (!row?.cancellable) return false;
	row.cancel();
	return true;
}

function start(): Runtime | null {
	if (rt) return rt;
	if (typeof window === "undefined") return null;
	const g = globalThis as unknown as Record<string, (() => void) | undefined>;
	g[HMR_KEY]?.();
	const remote = new RemoteTaskRows({ list: listRemoteTasks, holder: () => realmId, onChange: changedHere });
	const offs: Array<() => void> = [];
	const runtime: Runtime = {
		share: null,
		remote,
		stop: () => {
			for (const off of offs.splice(0)) off();
			remote.dispose();
			runtime.share?.stop();
			runtime.share = null;
			if (rt === runtime) rt = null;
			emit();
		},
	};
	rt = runtime;
	g[HMR_KEY] = runtime.stop;
	offs.push(subscribeLocalWork(changedHere), subscribeRemoteTasks(() => remote.update()));
	if (typeof BroadcastChannel !== "undefined" && !quietRealm()) {
		try {
			const channel = new BroadcastChannel(WORK_LIST_CHANNEL) as unknown as ChannelLike;
			const share = new WorkShare({
				tabId: realmId,
				channel,
				rows: () => ownRows().map(toSharedRow),
				cancelOwn,
				title: tabTitle,
				holdsPresence: () => {
					const host = getSharedHost();
					return !!host?.active && host.tabId === realmId;
				},
				locks: browserLocks(),
				visible: () => document.visibilityState === "visible",
			});
			runtime.share = share;
			offs.push(share.subscribe(emit));
			const onFreeze = () => share.setFrozen(true);
			const onResume = () => share.setFrozen(false);
			const onPagehide = () => share.pageHidden();
			const onPageshow = (ev: PageTransitionEvent) => {
				if (ev.persisted) share.pageShown();
			};
			const onVisibility = () => {
				if (document.visibilityState === "visible") share.check();
			};
			document.addEventListener("freeze", onFreeze);
			document.addEventListener("resume", onResume);
			document.addEventListener("visibilitychange", onVisibility);
			window.addEventListener("pagehide", onPagehide);
			window.addEventListener("pageshow", onPageshow);
			offs.push(() => {
				document.removeEventListener("freeze", onFreeze);
				document.removeEventListener("resume", onResume);
				document.removeEventListener("visibilitychange", onVisibility);
				window.removeEventListener("pagehide", onPagehide);
				window.removeEventListener("pageshow", onPageshow);
			});
			share.start();
			if (viewers > 0) share.setViewing(true);
		} catch {
			runtime.share = null;
		}
	}
	remote.update();
	// A snapshot taken before the start (the first render) is not kept.
	cache = null;
	return runtime;
}

function subscribe(fn: () => void): () => void {
	const runtime = start();
	listeners.add(fn);
	viewers += 1;
	runtime?.share?.setViewing(true);
	return () => {
		listeners.delete(fn);
		viewers = Math.max(0, viewers - 1);
		if (viewers === 0) rt?.share?.setViewing(false);
	};
}

function snapshot(): BrowserWorkItem[] {
	if (!cache) {
		const share = rt?.share ?? null;
		cache = mergeBrowserWork({
			self: realmId,
			own: ownRows(),
			peers: share?.livePeers() ?? [],
			titleOf: (id) => share?.titleOf(id) ?? null,
			cancel: (tab, key) => share?.cancel(tab, key),
		});
	}
	return cache;
}

/**
 * The work of every tab of this browser: this tab's first, then the others',
 * each row marked with its tab. The same array until something changes.
 */
export function useBrowserWork(): BrowserWorkItem[] {
	return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/** Start sharing this tab's work without a bar showing it. Idempotent. */
export function startBrowserWork(): void {
	start();
}

/** The list as a bar would show it now (probes and tests). */
export function browserWorkSnapshot(): BrowserWorkItem[] {
	return snapshot();
}

/** Messages this tab sent and received on the work list's channel, by type. */
export function browserWorkStats(): WorkShareStats | null {
	return rt?.share?.getStats() ?? null;
}
