/**
 * The free trial credits left, as the browser knows them. Read once from
 * `/api/entitlements/trial`, then counted down from every response that spent
 * one ({@link TRIAL_USED_EVENT}, raised by the upgrade listener), and re-read
 * on focus and after an upgrade. Browser-safe: the editor bundle imports it.
 */

import { useSyncExternalStore } from "react";
import { getEditorHost } from "@/packages/editor-host";
import type { TrialBucket } from "@/lib/job/requirements";
import {
	BACKGROUND_REQUEST_HEADER,
	ENTITLEMENTS_CHANGED_EVENT,
	TRIAL_USED_EVENT,
	type TrialNote,
} from "@/lib/plan/upgrade-offers";

type Meter = Partial<Record<TrialBucket, { limit: number; remaining: number; resetsAt?: string | null; free?: boolean } | null>>;

/** Null until the first read lands. */
let meter: Meter | null = null;
let loading: Promise<void> | null = null;
let loadedAt = 0;
const listeners = new Set<() => void>();
const REREAD_AFTER_MS = 60_000;

function emit(): void {
	for (const listener of listeners) listener();
}

export function refreshTrialMeter(): Promise<void> {
	if (loading) return loading;
	// No plan (a guest) means no credits to read; the sign-up copy names what an account gets.
	if (!getEditorHost().billing.hasPlan) return Promise.resolve();
	loading = fetch("/api/entitlements/trial", {
		credentials: "include",
		headers: { [BACKGROUND_REQUEST_HEADER]: "1" },
	})
		.then((res) => (res.ok ? res.json() : null))
		.then((body: { buckets?: Meter } | null) => {
			if (body?.buckets && typeof body.buckets === "object") {
				meter = body.buckets;
				emit();
			}
		})
		.catch(() => {})
		.finally(() => {
			loading = null;
			loadedAt = Date.now();
		});
	return loading;
}

let installed = false;

function install(): void {
	if (installed || typeof window === "undefined") return;
	installed = true;
	window.addEventListener(TRIAL_USED_EVENT, (event) => {
		const note = (event as CustomEvent<TrialNote>).detail;
		if (!note?.bucket) return;
		const known = meter?.[note.bucket];
		meter = {
			...(meter ?? {}),
			[note.bucket]: {
				limit: note.limit || known?.limit || 0,
				remaining: note.remaining,
				resetsAt: note.resetsAt ?? known?.resetsAt ?? null,
				...(known?.free === false ? { free: false } : {}),
			},
		};
		emit();
	});
	window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, () => void refreshTrialMeter());
	window.addEventListener("focus", () => {
		if (Date.now() - loadedAt > REREAD_AFTER_MS) void refreshTrialMeter();
	});
	void refreshTrialMeter();
}

function subscribe(listener: () => void): () => void {
	install();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * Free credits left in `bucket`: a number while this account spends credits
 * on it, null when its plan covers it (no count to show), undefined before the
 * first read. Director revisions are per video, so the list never knows them.
 */
export function trialLeft(bucket: TrialBucket): number | null | undefined {
	if (meter === null) return undefined;
	return meter[bucket]?.remaining ?? null;
}

/** False when the credits left in `bucket` were bought, not the month's free ones; true otherwise and before the first read. */
export function trialFree(bucket: TrialBucket): boolean {
	return meter?.[bucket]?.free !== false;
}

export function useTrialLeft(bucket: TrialBucket | undefined): number | null | undefined {
	return useSyncExternalStore(
		subscribe,
		() => (bucket ? trialLeft(bucket) : null),
		() => undefined,
	);
}
