"use client";

import dynamic from "@/src/web/dynamic";
import { useCallback, useEffect, useState } from "react";
import { TRIAL_BUCKET_FEATURE } from "@/lib/job/requirements";
import { trialFree } from "@/lib/plan/trial-meter";
import {
	announceTrialUsed,
	BACKGROUND_REQUEST_HEADER,
	guestFromBody,
	logUpgradeEvent,
	parseTrialNote,
	requestUpgrade,
	TRIAL_NOTE_HEADER,
	TRIAL_USED_EVENT,
	type TrialNote,
	trialNoteCopy,
	UPGRADE_REQUIRED_EVENT,
	type UpgradeRequest,
	upgradeFromBody,
	upgradeOffersForFeature,
} from "@/lib/plan/upgrade-offers";

// The dialog pulls in the editor UI kit; every page mounts this listener.
const FeatureUpgradeDialog = dynamic(() => import("@/components/feature-upgrade-dialog"), {
	ssr: false,
});

const PATCHED = Symbol.for("ec.upgradeFetch");

function isBackgroundRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
	const headers = new Headers(
		init?.headers ?? (input instanceof Request ? input.headers : undefined),
	);
	return headers.get(BACKGROUND_REQUEST_HEADER) === "1";
}

/**
 * Watch every fetch for a 402 upgrade body, and for a response that spent a
 * free credit, and announce them. Installed once per window; the response is
 * handed back untouched, so callers still see the 402.
 */
function installUpgradeFetchWatch(): void {
	const current = window.fetch as typeof window.fetch & { [PATCHED]?: true };
	if (current[PATCHED]) return;
	const original = current.bind(window);
	const watched = (async (...args: Parameters<typeof fetch>) => {
		const res = await original(...args);
		const note = parseTrialNote(res.headers.get(TRIAL_NOTE_HEADER));
		if (note) announceTrialUsed(note);
		// 402: a plan feature is locked. 413: storage is full (only when it says so).
		// 401 with `guest: true`: the guest fetch guard stopped a call a guest clicked for.
		if (
			(res.status === 402 || res.status === 413 || res.status === 401) &&
			!isBackgroundRequest(args[0], args[1])
		) {
			res
				.clone()
				.json()
				.then((body: unknown) => {
					if (res.status === 401) {
						if (guestFromBody(body)) {
							const detail: UpgradeRequest = { feature: "cloud_compute", signup: { reason: "cloud" } };
							window.dispatchEvent(new CustomEvent(UPGRADE_REQUIRED_EVENT, { detail }));
						}
						return;
					}
					const upgrade = upgradeFromBody(body);
					if (upgrade && (res.status === 402 || upgrade.storage)) {
						window.dispatchEvent(new CustomEvent(UPGRADE_REQUIRED_EVENT, { detail: upgrade }));
					}
				})
				.catch(() => {});
		}
		return res;
	}) as typeof window.fetch & { [PATCHED]?: true };
	watched[PATCHED] = true;
	window.fetch = watched;
}

const NOTE_MS = 8_000;
const URGENT_NOTE_MS = 15_000;

/** "That used 1 of your 10 free generations", with the plan on sale that lifts the limit, if any. */
function TrialNoteCard({ note, onClose }: { note: TrialNote; onClose: () => void }) {
	const copy = trialNoteCopy(note, trialFree(note.bucket));
	const feature = TRIAL_BUCKET_FEATURE[note.bucket];
	// "See plans" only while a plan for this is on sale (lib/plan/tiers.ts UPGRADE_TIERS).
	const plans = upgradeOffersForFeature(feature).length > 0;

	useEffect(() => {
		logUpgradeEvent("trial_note_shown", { feature, bucket: note.bucket });
		const timer = window.setTimeout(onClose, copy.urgent ? URGENT_NOTE_MS : NOTE_MS);
		return () => window.clearTimeout(timer);
	}, [note, feature, copy.urgent, onClose]);

	return (
		<div
			role="status"
			data-trial-note={note.bucket}
			className={`fixed bottom-20 right-4 z-(--layer-float) w-[min(22rem,calc(100vw-2rem))] rounded-lg border p-3 shadow-lg text-2 ${
				copy.urgent ? "border-amber-8/60 bg-gray-2 text-gray-12" : "border-gray-6 bg-gray-2 text-gray-12"
			}`}
		>
			<p className="font-medium">{copy.title}</p>
			<p className="mt-1 text-1 text-gray-11">{copy.body}</p>
			<div className="mt-2 flex items-center gap-3 text-1">
				{plans ? (
					<button
						type="button"
						onClick={() => {
							logUpgradeEvent("trial_note_clicked", { feature, bucket: note.bucket });
							onClose();
							requestUpgrade(
								feature,
								note.remaining === 0
									? { bucket: note.bucket, remaining: 0, ...(note.resetsAt ? { resetsAt: note.resetsAt } : {}) }
									: undefined,
							);
						}}
						className={`rounded px-2 py-1 font-medium ${
							copy.urgent ? "bg-amber-9 text-black hover:bg-amber-10" : "bg-gray-4 hover:bg-gray-5"
						}`}
					>
						See plans
					</button>
				) : null}
				<button type="button" onClick={onClose} className="text-gray-11 hover:text-gray-12">
					Dismiss
				</button>
			</div>
		</div>
	);
}

/**
 * Opens the upgrade prompt for a locked feature, and shows a short note each
 * time a free credit is used. Mounted once in the root shell, so a 402 from
 * any page (editor, pipelines, social) lands here.
 */
export function UpgradeRequiredListener() {
	const [upgrade, setUpgrade] = useState<UpgradeRequest | null>(null);
	const [note, setNote] = useState<TrialNote | null>(null);
	const closeNote = useCallback(() => setNote(null), []);

	useEffect(() => {
		installUpgradeFetchWatch();
		const onUpgrade = (event: Event) => {
			const next = (event as CustomEvent<Partial<UpgradeRequest>>).detail;
			if (next?.feature) {
				const request: UpgradeRequest = {
					feature: next.feature,
					...(next.trial ? { trial: next.trial } : {}),
					...(next.storage ? { storage: next.storage } : {}),
					...(next.social ? { social: next.social } : {}),
					...(next.signup ? { signup: next.signup } : {}),
				};
				setUpgrade((open) => open ?? request);
			}
		};
		const onTrialUsed = (event: Event) => {
			const next = (event as CustomEvent<TrialNote>).detail;
			if (next?.bucket) setNote(next);
		};
		window.addEventListener(UPGRADE_REQUIRED_EVENT, onUpgrade);
		window.addEventListener(TRIAL_USED_EVENT, onTrialUsed);
		return () => {
			window.removeEventListener(UPGRADE_REQUIRED_EVENT, onUpgrade);
			window.removeEventListener(TRIAL_USED_EVENT, onTrialUsed);
		};
	}, []);

	return (
		<>
			{note && !upgrade ? <TrialNoteCard note={note} onClose={closeNote} /> : null}
			{upgrade ? (
				<FeatureUpgradeDialog
					feature={upgrade.feature}
					trial={upgrade.trial}
					storage={upgrade.storage}
					social={upgrade.social}
					signup={upgrade.signup}
					onClose={() => setUpgrade(null)}
				/>
			) : null}
		</>
	);
}
