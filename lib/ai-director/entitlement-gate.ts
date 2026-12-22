/**
 * Entitlement-aware guidance for the Director. One read of the account's plan,
 * then pure decisions: may the chat promise an AI shot, a box render, another
 * hosted account? When not, the turn carries an Upgrade chip
 * with the plan copy and the free alternative, instead of a failed tool call.
 * Advisory only: the server tools enforce.
 */

import { getEditorHost } from "@/packages/editor-host";
import type { Feature } from "@/lib/plan/grants";
import type { TrialBucket } from "@/lib/job/requirements";
import {
	FEATURE_COPY,
	trialResetSentence,
	type UpgradeOffer,
	type UpgradeRequest,
	upgradeOffersForFeature,
	upgradeOffersForSocial,
	upgradeOffersForStorage,
} from "@/lib/plan/upgrade-offers";

export interface DirectorEntitlements {
	enforced: boolean;
	features: Feature[];
	maxStorageBytes: number;
	maxHostedSocialAccounts: number | null;
	uploadsBlocked: boolean;
	trialEligible: boolean;
	trial: Partial<Record<TrialBucket, { limit: number; remaining: number } | null>> | null;
	social: { used: number; limit: number | null } | null;
}

/** What the chat shows when a plan is needed. */
export interface DirectorUpgrade {
	feature: Feature;
	/** "AI image and video generation" */
	title: string;
	body: string;
	offers: UpgradeOffer[];
	/** What still works on this plan, in one sentence. */
	alternative?: string;
	/** Present when the free trial for this ran out. */
	trial?: { bucket: TrialBucket; remaining: number };
}

/** The things the Director wants to promise. */
export type DirectorNeed = "ai_video" | "ai_image_box" | "cloud" | "hosted_account" | "storage";

const NEED_FEATURE: Record<DirectorNeed, Feature> = {
	ai_video: "comfy",
	ai_image_box: "comfy",
	cloud: "cloud_compute",
	hosted_account: "cloud_compute",
	storage: "cloud_compute",
};

const NEED_TRIAL: Partial<Record<DirectorNeed, TrialBucket>> = {
	ai_video: "comfy_generation",
	ai_image_box: "comfy_generation",
	cloud: "director_video",
};

const ALTERNATIVE: Record<DirectorNeed, string> = {
	ai_video: "I can make that slide an AI picture on your device instead, or use a file.",
	ai_image_box: "The picture is made on your device with the local model instead.",
	cloud: "It renders in this tab instead; keep it open until it finishes.",
	hosted_account: "Posting to the accounts already connected still works.",
	storage: "Files on your own device and the free 500 MB still work.",
};

let cached: { at: number; value: DirectorEntitlements | null } | null = null;
const TTL_MS = 60_000;

/** Nobody signed in: nothing hosted, nothing on a box, no trial. */
export const GUEST_ENTITLEMENTS: DirectorEntitlements = Object.freeze({
	enforced: true,
	features: [],
	maxStorageBytes: 0,
	maxHostedSocialAccounts: 0,
	uploadsBlocked: true,
	trialEligible: false,
	trial: null,
	social: null,
});

/** Read once a minute. Null when the route is unavailable: the gate then allows. */
export async function loadDirectorEntitlements(force = false): Promise<DirectorEntitlements | null> {
	if (!force && cached && Date.now() - cached.at < TTL_MS) return cached.value;
	// No plan (a guest) asks no server: every cloud need is gated, so the chat
	// offers the on-device alternative instead of a failed tool call.
	if (!getEditorHost().billing.hasPlan) return GUEST_ENTITLEMENTS;
	let value: DirectorEntitlements | null = null;
	try {
		const res = await fetch("/api/ai-director/entitlements", { credentials: "include" });
		const body = (await res.json().catch(() => null)) as Partial<DirectorEntitlements> | null;
		if (res.ok && body && Array.isArray(body.features)) {
			value = {
				enforced: body.enforced === true,
				features: body.features as Feature[],
				maxStorageBytes: Number(body.maxStorageBytes) || 0,
				maxHostedSocialAccounts: typeof body.maxHostedSocialAccounts === "number" ? body.maxHostedSocialAccounts : null,
				uploadsBlocked: body.uploadsBlocked === true,
				trialEligible: body.trialEligible === true,
				trial: body.trial ?? null,
				social: body.social ?? null,
			};
		}
	} catch {
		value = null;
	}
	cached = { at: Date.now(), value };
	return value;
}

/** Drop the cache, e.g. after a checkout finished. */
export function forgetDirectorEntitlements(): void {
	cached = null;
}

/**
 * Pure: the upgrade a need calls for, or null when the plan (or a trial
 * credit) covers it. `ent` null = unknown = allow.
 */
export function gateNeed(ent: DirectorEntitlements | null, need: DirectorNeed): DirectorUpgrade | null {
	if (!ent || !ent.enforced) return null;
	const feature = NEED_FEATURE[need];
	if (need === "hosted_account") {
		// The limit is per platform and this need names none: only a plan with
		// no hosted accounts at all is gated here. A full platform is refused,
		// with its name, by the connect itself (lib/posting/connect-quota.ts).
		if (ent.maxHostedSocialAccounts !== 0) return null;
		return {
			feature,
			title: "more social accounts",
			body: "Connecting accounts through our hosted social planner needs a plan.",
			offers: upgradeOffersForSocial(0),
			alternative: ALTERNATIVE[need],
		};
	}
	if (need === "storage") {
		if (!ent.uploadsBlocked) return null;
		return {
			feature,
			title: "more storage",
			body: "Hosted storage is full.",
			offers: upgradeOffersForStorage(ent.maxStorageBytes),
			alternative: ALTERNATIVE[need],
		};
	}
	if (ent.features.includes(feature)) return null;
	const bucket = NEED_TRIAL[need];
	const meter = bucket ? ent.trial?.[bucket] : null;
	if (bucket && ent.trialEligible && meter && meter.remaining > 0) return null;
	const copy = FEATURE_COPY[feature];
	return {
		feature,
		title: copy.title,
		body: copy.body,
		offers: upgradeOffersForFeature(feature),
		alternative: ALTERNATIVE[need],
		...(bucket && meter ? { trial: { bucket, remaining: 0 } } : {}),
	};
}

/**
 * Where an AI picture is made for this plan, for the Director's own words.
 * A plan with AI generation renders on a cloud GPU (Comfy) and never falls back
 * to the local model; every other plan, and an unknown one, uses this device.
 */
export function aiPicturesWhere(ent: DirectorEntitlements | null): "cloud" | "device" {
	return ent?.features.includes("comfy") ? "cloud" : "device";
}

/** The lead the storyboard says after switching slides to AI pictures. */
export function aiPicturesLead(ent: DirectorEntitlements | null): string {
	return aiPicturesWhere(ent) === "cloud"
		? "Those slides are AI pictures now; they're rendered on a cloud GPU."
		: "Those slides are AI pictures now; they're made on your device.";
}

/** Load, then decide. */
export async function gateDirector(need: DirectorNeed): Promise<DirectorUpgrade | null> {
	return gateNeed(await loadDirectorEntitlements(), need);
}

/** A server refusal (402 body) as the same chip. */
export function upgradeFromRequest(req: UpgradeRequest, alternative?: string): DirectorUpgrade {
	const copy = FEATURE_COPY[req.feature];
	const offers = req.social
		? upgradeOffersForSocial(req.social.limit)
		: req.storage
			? upgradeOffersForStorage(req.storage.maxBytes)
			: upgradeOffersForFeature(req.feature);
	return {
		feature: req.feature,
		title: req.social ? "more social accounts" : req.storage ? "more storage" : copy.title,
		body: req.trial ? `Your free ${req.feature === "comfy" ? "generations" : "cloud credits"} for this month are used up. ${trialResetSentence(req.trial.resetsAt)}${copy.body}` : copy.body,
		offers,
		...(alternative ? { alternative } : {}),
		...(req.trial ? { trial: req.trial } : {}),
	};
}

/** One line for the reply, before the chip. */
export function describeUpgrade(up: DirectorUpgrade): string {
	const cheapest = up.offers[0];
	// No plan on sale (lib/plan/tiers.ts UPGRADE_TIERS): say so, never name one.
	const lead = cheapest
		? `That needs a plan with ${up.title}. ${cheapest.name} (${cheapest.priceLabel}) unlocks it.`
		: `No plan with ${up.title} is sold on this site.`;
	return `${lead}${up.alternative ? ` ${up.alternative}` : ""}`;
}
