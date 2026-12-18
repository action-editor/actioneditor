/**
 * Which HighLevel agency plan a referral is for, read from the affiliate feed's
 * plan name, sale amount or campaign name. Core: marketing providers tag people
 * by it (integrations/beehiiv/referral.ts).
 */

export type GhlSaasLevel = "97" | "297" | "497-saas";

function haystack(...parts: Array<string | null | undefined>): string {
	return parts
		.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
		.join(" ")
		.toLowerCase();
}

/**
 * Map FirstPromoter plan / campaign / sale amount onto HighLevel's three
 * agency prices: $97 Starter, $297 Unlimited, $497 Agency Pro (SaaS).
 * Plan name wins over campaign so a Starter lead on the SaaS affiliate
 * program is not tagged $497.
 */
export function ghlSaasLevelFromReferral(input: {
	planName?: string | null;
	campaignName?: string | null;
	conversionAmountCents?: number | null;
}): GhlSaasLevel | null {
	const fromText = (text: string): GhlSaasLevel | null => {
		if (!text) return null;
		if (
			/\b4970?\b/.test(text) ||
			/saas\s*pro/.test(text) ||
			/agency\s*pro/.test(text) ||
			/saas\s*mode/.test(text)
		) {
			return "497-saas";
		}
		if (/\b2970?\b/.test(text) || /\bunlimited\b/.test(text)) return "297";
		if (/\b970?\b/.test(text) || /\bstarter\b/.test(text)) return "97";
		if (/supercharged\s*saas/.test(text) || /(^|[^a-z])saas([^a-z]|$)/.test(text)) {
			return "497-saas";
		}
		return null;
	};

	const fromPlan = fromText(haystack(input.planName));
	if (fromPlan) return fromPlan;

	const cents = input.conversionAmountCents;
	if (typeof cents === "number" && Number.isFinite(cents) && cents > 0) {
		const dollars = Math.round(cents / 100);
		if (dollars === 497 || dollars === 4970) return "497-saas";
		if (dollars === 297 || dollars === 2970) return "297";
		if (dollars === 97 || dollars === 970) return "97";
	}

	return fromText(haystack(input.campaignName));
}
