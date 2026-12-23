/**
 * What to offer when a feature is locked, and the browser event that opens the
 * upgrade prompt. Pure and browser-safe: the editor bundle imports this, never
 * `lib/plan/entitlements-read.ts` (server-only).
 *
 * A gated API route answers 402 with `{ upgrade: { feature } }` (see
 * `UpgradeRequiredError`). `components/upgrade-required-listener.tsx` watches
 * every fetch for that body and opens the prompt, so call sites need no
 * handling of their own. UI that knows ahead of time calls {@link requestUpgrade}.
 */

import {
	type Feature,
	FEATURES,
	TEAM_PRODUCT_ID,
	upgradeProductsForFeature,
	upgradeProductsForSocial,
	upgradeProductsForStorage,
} from "@/lib/plan/grants";
import { TRIAL_BUCKET_FEATURE, type TrialBucket } from "@/lib/job/requirements";
import { type PlanTier, UPGRADE_TIERS } from "@/lib/plan/tiers";
import { upgradePlanHref } from "@/lib/plan/upgrade-link";

export interface FeatureCopy {
	/** As it reads mid-sentence: "No plan on sale for {title}". */
	title: string;
	/**
	 * One line on where the work runs instead. No plan is sold since
	 * 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS), so it names the person's
	 * own device and own compute, never a plan.
	 */
	body: string;
}

export const FEATURE_COPY: Record<Feature, FeatureCopy> = {
	cloud_compute: {
		title: "cloud processing",
		body: "No plan with cloud processing is sold on this site. Transcription, vision, rendering and editing run free on your own device, and exports and captions can run on your own Hugging Face Space.",
	},
	comfy: {
		title: "AI image and video generation",
		body: "No plan with AI generation on our GPUs is sold on this site. Connect your own GPU machine, or the ComfyUI on your computer, and it runs there on any plan.",
	},
	team_share: {
		title: "team sharing",
		body: "No plan with team sharing is sold on this site.",
	},
};

export interface UpgradeOffer {
	productId: string;
	name: string;
	priceLabel: string;
	tagline: string;
	features: readonly string[];
	url: string;
}

function offerFromTier(tier: PlanTier): UpgradeOffer {
	return {
		productId: tier.productId,
		name: tier.productId === TEAM_PRODUCT_ID ? "Team (1–10)" : tier.name,
		priceLabel: tier.priceLabel,
		tagline: tier.tagline,
		features: tier.features,
		url: upgradePlanHref(tier.productId),
	};
}

/** The products among `ids` that are on sale (UPGRADE_TIERS), as offers, in `ids`' order. */
function offersOnSale(ids: readonly string[]): UpgradeOffer[] {
	return ids.flatMap((id) => {
		const tier = UPGRADE_TIERS.find((t) => t.productId === id);
		return tier ? [offerFromTier(tier)] : [];
	});
}

/** Cheapest first: the plans on sale that unlock `feature`, as cards for the prompt. None while nothing is sold. */
export function upgradeOffersForFeature(feature: Feature): UpgradeOffer[] {
	return offersOnSale(upgradeProductsForFeature(feature));
}

/** Plans on sale with more hosted storage than the account has now, cheapest first. */
export function upgradeOffersForStorage(currentMaxBytes: number): UpgradeOffer[] {
	return offersOnSale(upgradeProductsForStorage(currentMaxBytes));
}

/** Plans on sale that connect more social accounts on each platform through our HighLevel, cheapest first. */
export function upgradeOffersForSocial(currentLimit: number): UpgradeOffer[] {
	return offersOnSale(upgradeProductsForSocial(currentLimit));
}

/** "1.2 GB" / "500 MB", for storage copy. */
export function formatStorageBytes(n: number): string {
	if (n >= 1024 ** 3) return `${Number((n / 1024 ** 3).toFixed(1))} GB`;
	return `${Math.round(n / 1024 ** 2)} MB`;
}

/** What each trial bucket's credits are called, plural. */
export const TRIAL_COPY: Record<TrialBucket, string> = {
	comfy_generation: "free generations",
	// One monthly pool (TRIAL_POOL): any task on our servers.
	director_video: "free cloud credits",
	director_revision: "free cloud director revisions for this video",
	cloud_transcribe: "free cloud credits",
	vision_index: "free cloud credits",
};

/** One credit of each bucket, singular. */
const TRIAL_UNIT: Record<TrialBucket, string> = {
	comfy_generation: "free generation",
	director_video: "free cloud credit",
	director_revision: "free cloud director revision for this video",
	cloud_transcribe: "free cloud credit",
	vision_index: "free cloud credit",
};

/** The pool resets on the sign-up day of the month; revisions are capped per video. */
function monthly(bucket: TrialBucket): boolean {
	return bucket !== "director_revision";
}

/** "Nov 14", from the ISO date a trial note or 402 body carries. */
export function trialResetLabel(resetsAt: string | null | undefined): string | null {
	if (!resetsAt) return null;
	const at = new Date(resetsAt.length === 10 ? `${resetsAt}T12:00:00Z` : resetsAt);
	if (Number.isNaN(at.getTime())) return null;
	return at.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** "They reset on Nov 14. " for the note and the prompt, or nothing. */
export function trialResetSentence(resetsAt: string | null | undefined, plural = true): string {
	const label = trialResetLabel(resetsAt);
	return label ? `${plural ? "They reset" : "It resets"} on ${label}. ` : "";
}

/**
 * Set on a response that a free credit let through: `bucket:remaining:limit`,
 * with `remaining` counted after this use. The upgrade listener turns it into
 * a note and the editor's counts follow it.
 */
export const TRIAL_NOTE_HEADER = "x-ec-trial";

/** Fired with a {@link TrialNote} when a free credit was used. */
export const TRIAL_USED_EVENT = "ec:trial-used";

export interface TrialNote {
	bucket: TrialBucket;
	/** Left after this use. */
	remaining: number;
	limit: number;
	/** The day the monthly credits come back, as YYYY-MM-DD. */
	resetsAt?: string;
	/** Nothing was used: the credits had run out and the work ran another way (the director's local model). */
	exhausted?: boolean;
}

const RESET_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** An ISO timestamp as the YYYY-MM-DD a note can carry (no colons). */
export function trialResetDate(resetsAt: string | null | undefined): string | undefined {
	if (!resetsAt) return undefined;
	const date = resetsAt.slice(0, 10);
	return RESET_DATE.test(date) ? date : undefined;
}

export function formatTrialNote(note: TrialNote): string {
	const reset = trialResetDate(note.resetsAt);
	return `${note.bucket}:${note.remaining}:${note.limit}${reset ? `:${reset}` : ""}`;
}

export function parseTrialNote(value: string | null | undefined): TrialNote | null {
	const [bucket, remaining, limit, reset] = (value ?? "").split(":");
	if (!bucket || !(bucket in TRIAL_COPY)) return null;
	const left = Number(remaining);
	const max = Number(limit);
	if (!Number.isInteger(left) || !Number.isInteger(max) || left < 0 || max <= 0) return null;
	return {
		bucket: bucket as TrialBucket,
		remaining: Math.min(left, max),
		limit: max,
		...(reset && RESET_DATE.test(reset) ? { resetsAt: reset } : {}),
	};
}

/** Announce a used credit to the note and the counts. No-op on the server. */
export function announceTrialUsed(note: TrialNote): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent(TRIAL_USED_EVENT, { detail: note }));
}

export interface TrialNoteCopy {
	title: string;
	body: string;
	/** Three or fewer left: show the plans more prominently. */
	urgent: boolean;
}

/**
 * The note after a credit was used, with the cheapest plan on sale that removes the limit, if any.
 * `free` false: the credits were bought, so they are not called free and no month or reset is named.
 */
export function trialNoteCopy(note: TrialNote, free = true): TrialNoteCopy {
	const feature = TRIAL_BUCKET_FEATURE[note.bucket];
	const month = free && monthly(note.bucket) ? " this month" : "";
	const credits = free ? TRIAL_COPY[note.bucket] : TRIAL_COPY[note.bucket].replace(/^free /, "");
	const unit = free ? TRIAL_UNIT[note.bucket] : TRIAL_UNIT[note.bucket].replace(/^free /, "");
	const title = note.exhausted
		? `You've used your ${credits}${free && monthly(note.bucket) ? " for this month" : ""}.`
		: note.remaining === 0
			? `That was your last ${unit}${month}.`
			: `That used 1 of your ${note.limit} ${credits}${month}. ${note.remaining} left.`;
	const offer = upgradeOffersForFeature(feature)[0];
	const local = note.exhausted && note.bucket.startsWith("director_") ? "The director keeps going on the free model in this tab. " : "";
	const reset = free && (note.remaining === 0 || note.exhausted) ? trialResetSentence(note.resetsAt) : "";
	return {
		title,
		body: `${local}${reset}${offer ? `${offer.name} (${offer.priceLabel}) lifts the limit.` : FEATURE_COPY[feature].body}`,
		urgent: note.exhausted === true || note.remaining <= 3,
	};
}

/** "3 free left" on a button that would spend a credit; "3 credits left" when they were bought (`free` false). */
export function trialLeftLabel(remaining: number, free = true): string {
	if (free) return `${remaining} free left`;
	return remaining === 1 ? "1 credit left" : `${remaining} credits left`;
}

/**
 * Why a guest is asked to sign up: the feature runs on our servers, their
 * device cannot run the local model, they want their work kept, their device
 * is out of room, they want to post, or their phone's browser cannot hold
 * the model (lib/device/local-ai-fit.ts).
 */
export type SignupReason = "cloud" | "device" | "save" | "storage" | "social" | "mobile";

export interface UpgradeRequest {
	feature: Feature;
	/** Present when the free trial credits for this ran out; `resetsAt` is when the month's come back. */
	trial?: { bucket: TrialBucket; remaining: number; resetsAt?: string };
	/** Present when storage is full (HTTP 413): offer plans with more room. */
	storage?: { usedBytes: number; maxBytes: number };
	/** Present when the plan's social account limit is reached. The limit is per platform; `platform` is its name ("YouTube"). */
	social?: { used: number; limit: number; platform?: string };
	/**
	 * Present for a guest: the prompt asks for a free account, with the plans below it.
	 * `title` names what they asked for in the prompt's title ("Sign up free for API keys")
	 * in place of the feature's name; only the browser sets it.
	 */
	signup?: { reason: SignupReason; detail?: string; title?: string };
}

/** The first line of the sign-up prompt, by reason. */
export const SIGNUP_COPY: Record<SignupReason, string> = {
	cloud: "This runs on our servers, so it needs an account.",
	device: "This device could not run that locally. A free account keeps your work, so you can open it on a stronger computer.",
	save: "Your work is saved on this computer only. A free account keeps it in your account and opens it on any device.",
	storage: "This device is out of room. A free account keeps track of your work across your devices.",
	social: "Posting needs an account. A free account posts through your own HighLevel.",
	mobile: "This phone's browser cannot hold that model. A free account keeps your work, so you can open it on a computer.",
};

/** The 401 body the guest fetch guard answers with, or null for any other response. */
export function guestFromBody(body: unknown): boolean {
	return !!body && typeof body === "object" && (body as { guest?: unknown }).guest === true;
}

/**
 * Open the sign-up prompt for a guest. `title`, as it reads mid-sentence, names
 * what they asked for in place of the feature ("Sign up free for API keys").
 * No-op on the server.
 */
export function requestSignup(feature: Feature, reason: SignupReason, detail?: string, title?: string): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent(UPGRADE_REQUIRED_EVENT, {
			detail: { feature, signup: { reason, ...(detail ? { detail } : {}), ...(title ? { title } : {}) } },
		}),
	);
}

/** The upgrade a 402 body asks for, or null for any other response. */
export function upgradeFromBody(body: unknown): UpgradeRequest | null {
	if (!body || typeof body !== "object") return null;
	const upgrade = (body as { upgrade?: unknown }).upgrade;
	if (!upgrade || typeof upgrade !== "object") return null;
	const { feature, trial, storage, social, signup } = upgrade as {
		feature?: unknown;
		trial?: unknown;
		storage?: unknown;
		social?: unknown;
		signup?: unknown;
	};
	if (typeof feature !== "string" || !(FEATURES as readonly string[]).includes(feature)) return null;
	const reason = (signup as { reason?: unknown } | undefined)?.reason;
	const bucket = (trial as { bucket?: unknown } | undefined)?.bucket;
	const room = storage as { usedBytes?: unknown; maxBytes?: unknown } | undefined;
	const maxBytes = Number(room?.maxBytes);
	const accounts = social as { used?: unknown; limit?: unknown; platform?: unknown } | undefined;
	const socialLimit = Number(accounts?.limit);
	return {
		feature: feature as Feature,
		...(accounts && Number.isFinite(socialLimit) && socialLimit >= 0
			? {
					social: {
						used: Number(accounts.used) || 0,
						limit: socialLimit,
						...(typeof accounts.platform === "string" && accounts.platform
							? { platform: accounts.platform.slice(0, 40) }
							: {}),
					},
				}
			: {}),
		...(room && Number.isFinite(maxBytes) && maxBytes >= 0
			? { storage: { usedBytes: Number(room.usedBytes) || 0, maxBytes } }
			: {}),
		...(typeof bucket === "string" && bucket in TRIAL_COPY
			? {
					trial: {
						bucket: bucket as TrialBucket,
						remaining: Number((trial as { remaining?: unknown }).remaining ?? 0),
						...(typeof (trial as { resetsAt?: unknown }).resetsAt === "string"
							? { resetsAt: (trial as { resetsAt: string }).resetsAt }
							: {}),
					},
				}
			: {}),
		...(typeof reason === "string" && reason in SIGNUP_COPY
			? { signup: { reason: reason as SignupReason } }
			: {}),
	};
}

/** The feature named in a 402 upgrade body, or null for any other response. */
export function featureFromUpgradeBody(body: unknown): Feature | null {
	return upgradeFromBody(body)?.feature ?? null;
}

export const UPGRADE_REQUIRED_EVENT = "ec:upgrade-required";

/**
 * Sent on requests nobody clicked for (automatic vision indexing, jobs an agent
 * runs in the tab), so their 402 is handled quietly instead of popping a prompt.
 */
export const BACKGROUND_REQUEST_HEADER = "x-ec-background";

/** Fired with `{ features }` after the prompt re-reads the user's plan. */
export const ENTITLEMENTS_CHANGED_EVENT = "ec:entitlements-changed";

export type UpgradeEvent =
	| "upgrade_prompt_shown"
	| "upgrade_prompt_clicked"
	| "trial_note_shown"
	| "trial_note_clicked";

export const UPGRADE_EVENTS: readonly UpgradeEvent[] = [
	"upgrade_prompt_shown",
	"upgrade_prompt_clicked",
	"trial_note_shown",
	"trial_note_clicked",
];

/** Record a prompt or note shown or clicked, for tuning credits and copy. Never throws. */
export function logUpgradeEvent(
	event: UpgradeEvent,
	detail: { feature?: Feature; bucket?: TrialBucket; productId?: string } = {},
): void {
	if (typeof window === "undefined") return;
	void fetch("/api/entitlements/events", {
		method: "POST",
		credentials: "include",
		keepalive: true,
		headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
		body: JSON.stringify({ event, ...detail }),
	}).catch(() => {});
}

/** Open the upgrade prompt for `feature`. No-op on the server. */
export function requestUpgrade(
	feature: Feature,
	trial?: UpgradeRequest["trial"],
	storage?: UpgradeRequest["storage"],
	social?: UpgradeRequest["social"],
): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent(UPGRADE_REQUIRED_EVENT, {
			detail: {
				feature,
				...(trial ? { trial } : {}),
				...(storage ? { storage } : {}),
				...(social ? { social } : {}),
			},
		}),
	);
}

/** What the editor may offer before asking for an upgrade. */
export interface EditorCapabilities {
	/** Paid features held. `null` when they could not be read: nothing is then locked. */
	features: Feature[] | null;
	/** True unless `ENTITLEMENTS_ENFORCE=0` (shadow mode, where nothing shows as locked). */
	enforced: boolean;
}

export const UNKNOWN_CAPABILITIES: EditorCapabilities = { features: null, enforced: false };

/** Whether a gate is closed for this user. `features: null` means unknown: never lock on that. */
export function featureLocked(
	capabilities: EditorCapabilities,
	feature: Feature,
): boolean {
	if (!capabilities.enforced || capabilities.features === null) return false;
	return !capabilities.features.includes(feature);
}
