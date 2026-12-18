/**
 * What an AI client is told when a tool fails because of who the person is,
 * instead of a bare error: a guest is asked to create a free account, an
 * account on a plan without the feature (or out of free credits) is asked
 * whether to upgrade. Both are ordinary
 * results whose `nextStep.askUser` is the question (the MCP instructions say
 * "when a result includes askUser, put that question to the user first"), and
 * whose `nextStep` has no tool, so the chain stops there.
 *
 * Pure and browser-safe: the MCP route, mcp_job_status, the cookie invoke
 * route and the agent bridge in the guest's tab all build their replies here.
 */

import type { TrialBucket } from "@/lib/job/requirements";
import { FEATURES, type Feature, upgradeProductsForFeature } from "@/lib/plan/grants";
import { UPGRADE_PAGE_PATH } from "@/lib/rss/tab-fetch";
import { siteUrl } from "@/lib/site/app-origin";
import {
	FEATURE_COPY,
	SIGNUP_COPY,
	type SignupReason,
	TRIAL_COPY,
	trialResetLabel,
	upgradeFromBody,
	upgradeOffersForFeature,
} from "@/lib/plan/upgrade-offers";

/** The site's upgrade page (its own address, lib/site/app-origin.ts). */
export function upgradePageUrl(): string {
	return siteUrl(UPGRADE_PAGE_PATH);
}

/** Where a guest creates the free account. */
export function signupPageUrl(): string {
	return siteUrl("/signup");
}

export interface UpgradeAsk {
	feature: Feature;
	/** The refusal's own words, without the `upgrade_required:<feature>:` tag. */
	message?: string;
	/** Present when free credits ran out (or are being counted). */
	trial?: { bucket: TrialBucket; remaining: number; limit?: number; resetsAt?: string };
	/** A 402 that named no feature: its own words say what it needs. */
	untagged?: boolean;
}

/** `upgrade_required:<feature>: …`, the tag gates put on a refused job (lib/fleet/entitlement-gate.ts). */
const UPGRADE_TAG = /upgrade_required:([a-z_]+):\s*/;

function isFeature(value: unknown): value is Feature {
	return typeof value === "string" && (FEATURES as readonly string[]).includes(value);
}

/** The ask behind an error message carrying the gate's tag, or null. */
export function upgradeAskFromText(text: string | null | undefined): UpgradeAsk | null {
	if (!text) return null;
	const match = UPGRADE_TAG.exec(text);
	if (!match || !isFeature(match[1])) return null;
	const message = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
	return { feature: match[1], ...(message ? { message } : {}) };
}

/**
 * The ask behind a thrown error: an `UpgradeRequiredError` (lib/plan/entitlements-read.ts,
 * read by shape so this stays browser-safe), an `McpToolError` with status 402,
 * or any error whose message carries the gate's tag. Null for every other failure.
 */
export function upgradeAskFromError(err: unknown): UpgradeAsk | null {
	if (!err || typeof err !== "object") return null;
	const e = err as { status?: unknown; feature?: unknown; trial?: unknown; message?: unknown };
	const message = typeof e.message === "string" ? e.message : "";
	if (e.status === 402 && isFeature(e.feature)) {
		const trial = e.trial as { bucket?: unknown; remaining?: unknown; resetsAt?: unknown } | undefined;
		return {
			feature: e.feature,
			...(message ? { message } : {}),
			...(trial && typeof trial.bucket === "string" && trial.bucket in TRIAL_COPY
				? {
						trial: {
							bucket: trial.bucket as TrialBucket,
							remaining: Number(trial.remaining ?? 0) || 0,
							...(typeof trial.resetsAt === "string" ? { resetsAt: trial.resetsAt } : {}),
						},
					}
				: {}),
		};
	}
	const tagged = upgradeAskFromText(message);
	if (tagged) return tagged;
	if (e.status === 402) {
		// A bare 402 names no feature; its words do ("Sharing with a whole team needs the Team plan").
		const feature: Feature = /\bteam\b/i.test(message) ? "team_share" : /generat|comfy/i.test(message) ? "comfy" : "cloud_compute";
		return { feature, untagged: true, ...(message ? { message } : {}) };
	}
	return null;
}

/** The ask behind a 402 body (`{ error, upgrade: { feature, trial? } }`) or a result shaped like one, or null. */
export function upgradeAskFromBody(body: unknown): UpgradeAsk | null {
	if (!body || typeof body !== "object") return null;
	if ((body as { needsUpgrade?: unknown }).needsUpgrade === true) return null; // already a reply
	const upgrade = upgradeFromBody(body);
	if (!upgrade || upgrade.signup) return null;
	const error = (body as { error?: unknown }).error;
	return {
		feature: upgrade.feature,
		...(typeof error === "string" && error ? { message: error } : {}),
		...(upgrade.trial ? { trial: upgrade.trial } : {}),
	};
}

function creditsSentence(trial: NonNullable<UpgradeAsk["trial"]>): string {
	const what = TRIAL_COPY[trial.bucket];
	const reset = trialResetLabel(trial.resetsAt);
	const resets = reset ? ` They reset on ${reset}.` : "";
	if (typeof trial.limit === "number" && trial.limit > 0) {
		const used = Math.max(0, Math.min(trial.limit, trial.limit - trial.remaining));
		return ` They have used ${used} of ${trial.limit} ${what}${trial.bucket === "director_revision" ? "" : " this month"}.${resets}`;
	}
	return trial.remaining <= 0 ? ` They have used their ${what}.${resets}` : ` ${trial.remaining} ${what} are left.${resets}`;
}

/** Whether a structured result is one of these replies. */
export function isAccountAsk(result: unknown): boolean {
	if (!result || typeof result !== "object") return false;
	const r = result as { needsUpgrade?: unknown; needsAccount?: unknown };
	return r.needsUpgrade === true || r.needsAccount === true;
}

/**
 * The reply for an account that needs a plan: what it needs, the free credits
 * counted when there are any, and the question to put to the person. With no
 * plan on sale for it (none since 2026-12-11, lib/plan/tiers.ts UPGRADE_TIERS)
 * there is no question: it says so, and where the work runs instead.
 */
export function upgradeReply(tool: string, ask: UpgradeAsk): Record<string, unknown> {
	const feature = ask.feature;
	const title = FEATURE_COPY[feature].title;
	const offer = upgradeOffersForFeature(feature)[0] ?? null;
	const need =
		ask.untagged && ask.message
			? `${tool}: ${ask.message.trim()}${ask.trial ? creditsSentence(ask.trial) : ""}`
			: `${tool} needs a plan with ${title}.${ask.trial ? creditsSentence(ask.trial) : ""}`;
	const askUser = offer
		? `${need} Ask the person whether they want to upgrade to ${offer.name} (${offer.priceLabel}) at ${upgradePageUrl()}, then call ${tool} again once they have.`
		: `${need} ${FEATURE_COPY[feature].body} Tell the person, and offer to do it one of those ways instead.`;
	const error = ask.message ?? `This needs a plan with ${feature}`;
	return {
		ok: false,
		needsUpgrade: true,
		tool,
		error,
		upgrade: {
			feature,
			title,
			productIds: upgradeProductsForFeature(feature),
			...(offer
				? { url: upgradePageUrl(), plan: { productId: offer.productId, name: offer.name, price: offer.priceLabel } }
				: {}),
			...(ask.trial ? { trial: ask.trial } : {}),
		},
		nextStep: {
			workflow: "upgrade",
			step: 1,
			label: offer ? "Ask the person whether to upgrade" : "Tell the person no plan for this is sold here",
			args: {},
			askUser,
		},
	};
}

/** The guest's refusals say this (lib/ai-director/guest-tools.ts guestToolUnavailable, the fetch guard's body). */
const SIGNUP_TEXT = /needs a free account|Sign up free to use this/i;

export function isSignupNeededText(text: string | null | undefined): boolean {
	return Boolean(text && SIGNUP_TEXT.test(text));
}

/** The line a guest's tab throws for work that would need our server; {@link isSignupNeededText} reads it back. */
export function guestNeedsAccountMessage(what: string, instead?: string): string {
	return `${what} needs a free account: it runs on our servers.${instead ? ` ${instead}` : ""}`;
}

/**
 * The reply for a guest (signed out, the guest editor): the work needs our
 * servers, so the question is whether to create a free account. The tab opens
 * the sign-up prompt as well ({@link requestSignup} in lib/plan/upgrade-offers.ts).
 */
export function signupReply(
	tool: string,
	detail?: string,
	reason: SignupReason = "cloud",
	opts: { promptOpened?: boolean } = {},
): Record<string, unknown> {
	const where = opts.promptOpened
		? `The sign-up prompt is open in their editor; they can also go to ${signupPageUrl()}.`
		: `They can sign up at ${signupPageUrl()}.`;
	return {
		ok: false,
		needsAccount: true,
		tool,
		error: detail || `${tool} needs a free account.`,
		signup: { reason, url: signupPageUrl(), ...(opts.promptOpened ? { promptOpened: true } : {}) },
		nextStep: {
			workflow: "signup",
			step: 1,
			label: "Ask the person to create a free account",
			args: {},
			askUser: `${tool}: ${SIGNUP_COPY[reason]} Ask the person whether they want to create a free account. ${where} Everything that runs on this device keeps working without one; call ${tool} again once they have signed in.`,
		},
	};
}
