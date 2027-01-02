/**
 * This site's answer to "who sees the site's own cloud as a place this work can run" (lib/site/
 * site-gpu.ts), for AI images and video (`comfy`) and transcription (`transcribe`), read once per
 * page from the site's manifest (`backend.cloud`). Until it arrives, and when it cannot be read,
 * accounts with cloud processing see it and others do not.
 */

import { useEffect, useState } from "react";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { parseSiteCloudOffers, parseSiteGpuOffer, type SiteCloudLane, type SiteCloudOffers, type SiteGpuOffer } from "@/lib/site/site-gpu";

const SITE_MANIFEST_PATH = "/.well-known/action-editor";
const UNTIL_READ: SiteCloudOffers = parseSiteCloudOffers(null);

let known: SiteCloudOffers | null = null;
let loading: Promise<SiteCloudOffers> | null = null;
const listeners = new Set<() => void>();

/** What a manifest says; a server from before `backend.cloud` gives only `backend.siteGpu`. */
function offersFrom(manifest: { backend?: { cloud?: unknown; siteGpu?: unknown } } | null): SiteCloudOffers {
	const offers = parseSiteCloudOffers(manifest?.backend?.cloud);
	if (!manifest?.backend?.cloud) offers.comfy = parseSiteGpuOffer(manifest?.backend?.siteGpu) ?? offers.comfy;
	return offers;
}

/** The site's offers, read from its manifest once per page. */
export function loadSiteCloudOffers(): Promise<SiteCloudOffers> {
	if (known) return Promise.resolve(known);
	loading ??= fetch(SITE_MANIFEST_PATH, { cache: "no-store" })
		.then((r) => (r.ok ? r.json() : null))
		.then(offersFrom)
		.catch(() => UNTIL_READ)
		.then((offers) => {
			known = offers;
			for (const fn of listeners) fn();
			return offers;
		});
	return loading;
}

/** Whether the site's cloud, for any work, is open to a free account: what a guest may be told about it. As known now, no until read. */
export function siteCloudForEveryoneKnown(): boolean {
	return Object.values(known ?? UNTIL_READ).includes("everyone");
}

/** The cloud GPU's offer, read once per page. */
export function loadSiteGpuOffer(): Promise<SiteGpuOffer> {
	return loadSiteCloudOffers().then((o) => o.comfy);
}

/** One lane's offer as known now (before the manifest is read: "entitled"). */
export function siteCloudOfferKnown(lane: SiteCloudLane): SiteGpuOffer {
	return (known ?? UNTIL_READ)[lane];
}

export function siteGpuOfferKnown(): SiteGpuOffer {
	return siteCloudOfferKnown("comfy");
}

/** One lane's offer, kept current. */
export function useSiteCloudOffer(lane: SiteCloudLane): SiteGpuOffer {
	const [offer, setOffer] = useState<SiteGpuOffer>(() => siteCloudOfferKnown(lane));
	useEffect(() => {
		const update = () => setOffer(siteCloudOfferKnown(lane));
		listeners.add(update);
		void loadSiteCloudOffers().then(update);
		return () => {
			listeners.delete(update);
		};
	}, [lane]);
	return offer;
}

/** The cloud GPU's offer, kept current. */
export function useSiteGpuOffer(): SiteGpuOffer {
	return useSiteCloudOffer("comfy");
}

/** For tests: forget what was read, or pretend the cloud GPU's offer (and transcription's) was read. */
export function _resetSiteGpuOfferForTests(offer: SiteGpuOffer | null = null, transcribe: SiteGpuOffer = UNTIL_READ.transcribe): void {
	known = offer ? { ...UNTIL_READ, comfy: offer, transcribe } : null;
	loading = null;
}

/**
 * Whether this account's work may go to the site's cloud GPU: the site's offer, and its plan for
 * "entitled". For routing (services/gpu-machine.ts routedMachine); on any failure, yes, as before.
 */
export function siteGpuForMe(): Promise<boolean> {
	return siteCloudForMe("comfy");
}

/** This page is on a machine that runs only the steps of HighLevel workflows (worker-boot.tsx says which machine it is). */
function onWorkflowMachine(): boolean {
	return typeof window !== "undefined" && isWorkflowMachineId((window as unknown as { __workerInstanceId?: string }).__workerInstanceId);
}

/** {@link siteGpuForMe} for one lane: whether work that failed here may be offered, or sent to, the site's cloud. Never a workflow's: it runs where its step says. */
export async function siteCloudForMe(lane: SiteCloudLane): Promise<boolean> {
	if (onWorkflowMachine()) return false;
	try {
		const offer = (await loadSiteCloudOffers())[lane];
		if (offer !== "entitled") return offer === "everyone";
		const [{ useUIStore }, { cloudFromCapabilities }, { siteGpuShown }] = await Promise.all([
			import("../stores/ui-store"),
			import("@/lib/browser-ai/run-on"),
			import("@/lib/site/site-gpu"),
		]);
		const ui = useUIStore.getState();
		return siteGpuShown(offer, cloudFromCapabilities(ui.sessionMode === "guest", ui.capabilities));
	} catch {
		return true;
	}
}
