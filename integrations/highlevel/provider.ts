import type { SupabaseClient } from "@supabase/supabase-js";
import {
	addGhlContactTags,
	mirrorUserToSharedLocation,
	removeGhlContactTag,
	setGhlContactFields,
	upsertSharedLocationContact,
} from "@/lib/ghl/contact-mirror";
import type { MarketingContact, MarketingEvent, MarketingOutcome, MarketingProvider } from "@/lib/marketing/types";
import { goalTag } from "@/lib/onboarding/goals";

/**
 * HighLevel as a marketing audience: every account is a contact on the app's
 * shared HighLevel location (core lib/ghl/contact-mirror.ts), tagged with how
 * it arrived and what it holds. HighLevel's workflows act on the tags.
 *
 * - signed_up: make the contact, tagged `app-signup` / `team-seat`,
 *   `site:<site>` and `newsletter:on|off`
 * - newsletter: swap `newsletter:on` and `newsletter:off`
 * - goals: tag `goal:<id>` for each (never makes a contact)
 * - social_accounts: a text field a platform (docs/marketing-fields.md; never makes a contact)
 * - paid: tag `plan:<KEY>` (making the contact if the account predates the mirror)
 * - lifetime_license: tag `<source>-activation` (e.g. `paypal-activation`)
 * - referral: nothing
 *
 * Its id is the contact id (also kept on `users.ghl_contact_id`, which core
 * HighLevel code reads); its status is the newsletter tag the contact carries.
 */

const newsletterTag = (on: boolean) => (on ? "newsletter:on" : "newsletter:off");

/** Pure: the tags a new contact is made with. */
export function highLevelSignUpTags(event: Extract<MarketingEvent, { type: "signed_up" }>): string[] {
	return [event.via, `site:${event.site}`, newsletterTag(event.newsletter)];
}

/** Pure: the tag a lifetime licence from this seller adds. */
export function highLevelLicenseTag(source: string): string {
	return `${source}-activation`;
}

async function contactIdFor(
	supabase: SupabaseClient,
	contact: MarketingContact,
	stored: string | null | undefined,
): Promise<string | null> {
	if (stored) return stored;
	if (!contact.userId) return null;
	const { data } = await supabase.from("users").select("ghl_contact_id").eq("id", contact.userId).maybeSingle();
	return (data as { ghl_contact_id?: string | null } | null)?.ghl_contact_id ?? null;
}

async function makeContact(
	supabase: SupabaseClient,
	contact: MarketingContact,
	tags: readonly string[],
): Promise<string | null> {
	if (contact.userId) {
		return mirrorUserToSharedLocation(supabase, { id: contact.userId, email: contact.email, name: contact.name }, tags);
	}
	return upsertSharedLocationContact({ email: contact.email, name: contact.name, tags });
}

export const highLevelMarketingProvider: MarketingProvider = {
	id: "highlevel",
	label: "HighLevel",
	configured: () => true,
	recordsSignUps: true,

	async handle(contact, event, { supabase, stored }): Promise<MarketingOutcome | null> {
		try {
			switch (event.type) {
				case "signed_up": {
					const id = await makeContact(supabase, contact, highLevelSignUpTags(event));
					return id ? { externalId: id, status: newsletterTag(event.newsletter) } : null;
				}
				case "newsletter": {
					const id = await contactIdFor(supabase, contact, stored?.external_id);
					if (!id) return null;
					await removeGhlContactTag(id, newsletterTag(!event.optIn));
					await addGhlContactTags(id, [newsletterTag(event.optIn)]);
					return { externalId: id, status: newsletterTag(event.optIn) };
				}
				case "goals": {
					const id = await contactIdFor(supabase, contact, stored?.external_id);
					if (!id) return null;
					for (const goal of event.removed) await removeGhlContactTag(id, goalTag(goal));
					if (event.goals.length > 0) await addGhlContactTags(id, event.goals.map(goalTag));
					return null;
				}
				case "social_accounts": {
					const id = await contactIdFor(supabase, contact, stored?.external_id);
					if (id) await setGhlContactFields(id, event.fields);
					return null;
				}
				case "paid": {
					const tag = `plan:${event.planKey}`;
					const id = await contactIdFor(supabase, contact, stored?.external_id);
					if (id) {
						await addGhlContactTags(id, [tag]);
						return { externalId: id };
					}
					const made = await makeContact(supabase, contact, ["app-signup", tag]);
					return made ? { externalId: made } : null;
				}
				case "lifetime_license": {
					const id = await contactIdFor(supabase, contact, stored?.external_id);
					if (id) await addGhlContactTags(id, [highLevelLicenseTag(event.source)]);
					return null;
				}
				default:
					return null;
			}
		} catch (err) {
			console.warn("[highlevel-marketing] skipped", event.type, err);
			return null;
		}
	},
};
