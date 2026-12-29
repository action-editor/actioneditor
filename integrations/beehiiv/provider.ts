import type { MarketingContact, MarketingOutcome, MarketingProvider } from "@/lib/marketing/types";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { goalTag } from "@/lib/onboarding/goals";
import {
	beehiivTagsForPaid,
	fetchBeehiivSubscriptionByEmail,
	setBeehiivFields,
	setBeehiivTags,
	subscribeBeehiivEmail,
	unsubscribeBeehiivSubscription,
} from "./api";
import { upsertBeehiivGhlSubscriber } from "./referral";

/**
 * BeeHiiv as a marketing audience: the newsletter list.
 *
 * - newsletter: subscribe (or reactivate) on yes, unsubscribe on no
 * - paid: tag the subscriber `member`, untag `free`
 * - goals: tag `goal:<id>` for each, only for someone who said yes to the newsletter
 * - social_accounts, plans: text fields (docs/marketing-fields.md), under the same rule
 * - referral: the HighLevel affiliate tags and welcome or reminder automations
 * - signed_up and lifetime_license: nothing (the list is opt-in only)
 *
 * Its status is BeeHiiv's own word (`active`, `inactive`, …), read back after
 * every change and by the daily re-read, since people unsubscribe on BeeHiiv's
 * side too.
 */

const usable = (contact: MarketingContact) => {
	const email = contact.email.trim();
	return email && !isPlaceholderAuthEmail(email) ? email : null;
};

async function readBack(email: string): Promise<MarketingOutcome> {
	const subscription = await fetchBeehiivSubscriptionByEmail(email);
	return { externalId: subscription?.id ?? null, status: subscription ? subscription.status : "unknown" };
}

export const beehiivMarketingProvider: MarketingProvider = {
	id: "beehiiv",
	label: "BeeHiiv",
	configured: (env) => Boolean(env.BEEHIIV_API_KEY?.trim()),
	recordsSignUps: false,

	async handle(contact, event, { stored }) {
		const email = usable(contact);
		if (!email) return null;
		try {
			switch (event.type) {
				case "newsletter": {
					if (event.optIn) {
						const subscription = await subscribeBeehiivEmail(email, event.source);
						return subscription ? { externalId: subscription.id, status: subscription.status } : null;
					}
					const id = stored?.external_id ?? (await fetchBeehiivSubscriptionByEmail(email))?.id ?? null;
					if (!id) return { externalId: null, status: "unknown" };
					await unsubscribeBeehiivSubscription(id);
					return await readBack(email);
				}
				case "paid": {
					const id = stored?.external_id ?? (await fetchBeehiivSubscriptionByEmail(email))?.id ?? null;
					if (id) await setBeehiivTags(id, beehiivTagsForPaid());
					return null;
				}
				case "goals": {
					if (!event.newsletter) return null;
					const id = stored?.external_id ?? (await fetchBeehiivSubscriptionByEmail(email))?.id ?? null;
					if (id) await setBeehiivTags(id, { add: event.goals.map(goalTag), remove: event.removed.map(goalTag) });
					return null;
				}
				case "social_accounts":
				case "plans": {
					if (!event.newsletter) return null;
					const id = stored?.external_id ?? (await fetchBeehiivSubscriptionByEmail(email))?.id ?? null;
					if (id) await setBeehiivFields(id, event.fields);
					return null;
				}
				case "referral": {
					const result = await upsertBeehiivGhlSubscriber({
						email,
						phase: event.phase,
						level: event.level,
						campaignName: event.campaignName,
						enroll: event.enroll,
					});
					return {
						...(result.subscriptionId ? { externalId: result.subscriptionId } : {}),
						enrolled: result.enrolled,
					};
				}
				default:
					return null;
			}
		} catch (err) {
			console.warn("[beehiiv] skipped", event.type, err);
			return null;
		}
	},

	async readStatus(contact) {
		const email = usable(contact);
		if (!email) return null;
		try {
			return await readBack(email);
		} catch (err) {
			console.warn("[beehiiv] status read skipped", err);
			return null;
		}
	},
};
