import { siteSettings } from "@/lib/site/settings";
import { getBeehiivPublicationId } from "@/lib/site/account-pages";
import type { GhlReferralPhase, GhlReminderKind } from "@/lib/ghl/referral-access";
import { reminderAutomationKey } from "@/lib/ghl/referral-access";
import { type GhlSaasLevel, ghlSaasLevelFromReferral } from "@/lib/ghl/referral-level";

/**
 * A HighLevel affiliate referral on the BeeHiiv list: tags for its phase and
 * agency plan, and the welcome and reminder automations
 * (lib/ghl/referral-lifecycle.ts announces each change; integrations/beehiiv/provider.ts).
 */

export const BEEHIIV_GHL_AFFILIATE_TAG = "ghl-affiliate";

/** HighLevel Agency Starter / Unlimited / Agency Pro (SaaS Mode). */
export const GHL_SAAS_LEVEL_TAGS: Record<GhlSaasLevel, string> = {
	"97": "ghl-97",
	"297": "ghl-297",
	"497-saas": "ghl-497-saas",
};

const PHASE_TAGS: Record<GhlReferralPhase, string> = {
	lead: "ghl-lead",
	trial: "ghl-trial",
	active: "ghl-paid",
	unpaid_after_trial: "ghl-unpaid",
	grace: "ghl-unpaid",
	failed_billing: "ghl-unpaid",
	expired: "ghl-unpaid",
};

const PHASE_TAG_SET = new Set(Object.values(PHASE_TAGS));
const LEVEL_TAG_SET = new Set(Object.values(GHL_SAAS_LEVEL_TAGS));

type BeehiivSubscription = {
	id?: string;
	email?: string;
};

function beehiivHeaders(apiKey: string): HeadersInit {
	return {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
		Accept: "application/json",
	};
}

/** The welcome automation: the build's, else the one set in /admin → Site. Null: none, nobody is enrolled. */
export function beehiivGhlWelcomeAutomationId(): string | null {
	return process.env.BEEHIIV_GHL_WELCOME_AUTOMATION_ID?.trim() || siteSettings().newsletter?.welcomeAutomationId || null;
}

/** A reminder's automation: the build's, else the one set in /admin → Site. Null: none, nobody is enrolled. */
export function beehiivGhlReminderAutomationId(kind: "unpaid" | "grace" | "failed_billing"): string | null {
	const newsletter = siteSettings().newsletter;
	if (kind === "grace") return process.env.BEEHIIV_GHL_GRACE_AUTOMATION_ID?.trim() || newsletter?.graceAutomationId || null;
	if (kind === "failed_billing") {
		return process.env.BEEHIIV_GHL_FAILED_BILLING_AUTOMATION_ID?.trim() || newsletter?.failedBillingAutomationId || null;
	}
	return process.env.BEEHIIV_GHL_UNPAID_AUTOMATION_ID?.trim() || newsletter?.unpaidAutomationId || null;
}

export function beehiivTagsForGhlPhase(
	phase: GhlReferralPhase,
	level?: GhlSaasLevel | null,
): {
	add: string[];
	remove: string[];
} {
	const keepPhase = PHASE_TAGS[phase];
	const add = [BEEHIIV_GHL_AFFILIATE_TAG, keepPhase];
	const remove = [...PHASE_TAG_SET].filter((tag) => tag !== keepPhase);
	if (level) {
		const keepLevel = GHL_SAAS_LEVEL_TAGS[level];
		add.push(keepLevel);
		remove.push(...[...LEVEL_TAG_SET].filter((tag) => tag !== keepLevel));
	}
	return { add, remove };
}

export function beehiivTagsForGhlReferral(opts: {
	phase: GhlReferralPhase;
	planName?: string | null;
	campaignName?: string | null;
	conversionAmountCents?: number | null;
}): { add: string[]; remove: string[] } {
	return beehiivTagsForGhlPhase(opts.phase, ghlSaasLevelFromReferral(opts));
}

async function findSubscriptionId(
	apiKey: string,
	publicationId: string,
	email: string,
): Promise<string | null> {
	const url = new URL(
		`https://api.beehiiv.com/v2/publications/${publicationId}/subscriptions`,
	);
	url.searchParams.set("email", email);
	url.searchParams.set("per_page", "10");
	const res = await fetch(url, { headers: beehiivHeaders(apiKey) });
	if (!res.ok) {
		console.warn("[beehiiv-ghl] list subscriptions failed", res.status);
		return null;
	}
	const json = (await res.json()) as { data?: BeehiivSubscription[] };
	const rows = json.data ?? [];
	const needle = email.trim().toLowerCase();
	const exact = rows.find((row) => (row.email ?? "").trim().toLowerCase() === needle);
	return exact?.id ?? rows[0]?.id ?? null;
}

async function addTags(
	apiKey: string,
	publicationId: string,
	subscriptionId: string,
	tags: string[],
): Promise<void> {
	if (tags.length === 0) return;
	const res = await fetch(
		`https://api.beehiiv.com/v2/publications/${publicationId}/subscriptions/${subscriptionId}/tags`,
		{
			method: "POST",
			headers: beehiivHeaders(apiKey),
			body: JSON.stringify({ tags }),
		},
	);
	if (!res.ok) {
		console.warn("[beehiiv-ghl] add tags failed", res.status);
	}
}

async function removeTag(
	apiKey: string,
	publicationId: string,
	subscriptionId: string,
	tag: string,
): Promise<void> {
	const res = await fetch(
		`https://api.beehiiv.com/v2/publications/${publicationId}/subscriptions/${subscriptionId}/tags/${encodeURIComponent(tag)}`,
		{
			method: "DELETE",
			headers: beehiivHeaders(apiKey),
		},
	);
	if (!res.ok && res.status !== 404) {
		console.warn("[beehiiv-ghl] remove tag failed", tag, res.status);
	}
}

async function enrollAutomation(
	apiKey: string,
	publicationId: string,
	automationId: string,
	email: string,
	subscriptionId: string | null,
): Promise<boolean> {
	const res = await fetch(
		`https://api.beehiiv.com/v2/publications/${publicationId}/automations/${automationId}/journeys`,
		{
			method: "POST",
			headers: beehiivHeaders(apiKey),
			body: JSON.stringify({
				email,
				subscription_id: subscriptionId ?? undefined,
				double_opt_override: "off",
			}),
		},
	);
	if (!res.ok) {
		console.warn("[beehiiv-ghl] enroll failed", automationId, res.status);
		return false;
	}
	return true;
}

/**
 * Create or reactivate the BeeHiiv newsletter subscription, apply GHL tags,
 * and optionally enroll in an API-triggered automation. Best-effort; never throws.
 */
export async function upsertBeehiivGhlSubscriber(opts: {
	email: string;
	phase: GhlReferralPhase;
	level: GhlSaasLevel | null;
	campaignName?: string | null;
	enroll?: "welcome" | GhlReminderKind;
}): Promise<{ subscriptionId: string | null; enrolled: boolean }> {
	const apiKey = process.env.BEEHIIV_API_KEY?.trim();
	const publicationId = getBeehiivPublicationId();
	if (!apiKey || !publicationId) return { subscriptionId: null, enrolled: false };

	const { add, remove } = beehiivTagsForGhlPhase(opts.phase, opts.level);
	const welcomeId = beehiivGhlWelcomeAutomationId();

	try {
		let subscriptionId = await findSubscriptionId(apiKey, publicationId, opts.email);
		if (!subscriptionId) {
			const createRes = await fetch(
				`https://api.beehiiv.com/v2/publications/${publicationId}/subscriptions`,
				{
					method: "POST",
					headers: beehiivHeaders(apiKey),
					body: JSON.stringify({
						email: opts.email,
						reactivate_existing: true,
						send_welcome_email: false,
						double_opt_override: "off",
						utm_source: "ghl-affiliate",
						utm_medium: "firstpromoter",
						utm_campaign: opts.campaignName ?? "highlevel-affiliate",
						referring_site: "affiliate.gohighlevel.com",
						tags: add,
						automation_ids:
							opts.enroll === "welcome" && welcomeId ? [welcomeId] : undefined,
					}),
				},
			);
			if (!createRes.ok) {
				console.warn("[beehiiv-ghl] create subscription failed", createRes.status);
				subscriptionId = await findSubscriptionId(apiKey, publicationId, opts.email);
			} else {
				const created = (await createRes.json()) as { data?: BeehiivSubscription };
				subscriptionId = created.data?.id ?? null;
			}
		}

		if (subscriptionId) {
			await addTags(apiKey, publicationId, subscriptionId, add);
			for (const tag of remove) {
				await removeTag(apiKey, publicationId, subscriptionId, tag);
			}
		}

		let enrolled = false;
		if (opts.enroll === "welcome") {
			enrolled = subscriptionId && welcomeId
				? await enrollAutomation(apiKey, publicationId, welcomeId, opts.email, subscriptionId)
				: false;
		} else if (opts.enroll) {
			const automationId = beehiivGhlReminderAutomationId(
				reminderAutomationKey(opts.enroll),
			);
			enrolled = automationId ? await enrollAutomation(apiKey, publicationId, automationId, opts.email, subscriptionId) : false;
		}

		return { subscriptionId, enrolled };
	} catch (err) {
		console.warn("[beehiiv-ghl] skipped", err);
		return { subscriptionId: null, enrolled: false };
	}
}
