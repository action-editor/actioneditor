import type { SupabaseClient } from "@supabase/supabase-js";
import type { GhlReferralPhase, GhlReminderKind } from "@/lib/ghl/referral-access";
import type { GhlSaasLevel } from "@/lib/ghl/referral-level";
import type { Goal } from "@/lib/onboarding/goals";
import type { AccountField } from "@/lib/social/account-fields";

/**
 * Marketing audiences.
 *
 * Core says who a person is and what happened to them; each provider
 * (integrations/beehiiv, integrations/highlevel, …) keeps its own list or CRM
 * up to date from that, with its own tags and automations. Transactional email
 * is not this: that is lib/email.
 */

/** Who an event is about. `userId` is null for someone with no account yet (a referral lead). */
export interface MarketingContact {
	userId: string | null;
	email: string;
	name?: string | null;
}

/** What core announces. Providers act on the ones they care about and ignore the rest. */
export type MarketingEvent =
	| {
			/** An account became a person we know: signed up or began as a team seat. */
			type: "signed_up";
			via: "app-signup" | "team-seat";
			/** The site the person arrived on (`cra`, `action-editor`, …). */
			site: string;
			/** Their newsletter choice at that moment. */
			newsletter: boolean;
	  }
	| {
			/** The person said yes or no to the newsletter (sign-in box, Settings). */
			type: "newsletter";
			optIn: boolean;
			/** Where they said it, for attribution (`app`, `settings`, `purchase`). */
			source: string;
			/** It came with something they bought: its thank-you is their welcome, and somebody who had left the list stays off it. */
			bought?: boolean;
	  }
	| {
			/** The person said what they want from the app, or changed it. A list keeps a `goal:<id>` tag for each. */
			type: "goals";
			goals: readonly Goal[];
			/** No longer theirs: their tags come off. */
			removed: readonly Goal[];
			/** Whether they said yes to the newsletter: a newsletter list learns nothing about anyone else. */
			newsletter: boolean;
	  }
	| {
			/** The person's own social accounts changed. Every platform's field is here: an empty one is cleared. */
			type: "social_accounts";
			fields: readonly AccountField[];
			/** As for goals. */
			newsletter: boolean;
	  }
	| {
			/** What their email updates tell of their plan pages (lib/business/plan-mail.ts). Every field is here: an empty one is cleared. */
			type: "plans";
			fields: ReadonlyArray<{ name: string; value: string }>;
			/** As for goals. */
			newsletter: boolean;
	  }
	| {
			/** A payment for a plan. `planKey` is `STARTER` or `TEAM`; a retired product sends its old key (`CREATOR_AI`, `CONTENT_REWARDS`). */
			type: "paid";
			planKey: string;
	  }
	| {
			/** They bought a product (lib/payments/after-purchase.ts). `fields`: what its thank-you email says. A provider that has a sequence for it starts that and reports `enrolled`. */
			type: "purchase";
			fields: ReadonlyArray<{ name: string; value: string }>;
			/** As for goals. */
			newsletter: boolean;
	  }
	| {
			/** A lifetime licence went on the account (lib/plan/lifetime.ts). `source` is the seller. */
			type: "lifetime_license";
			source: string;
	  }
	| {
			/** A HighLevel affiliate referral changed phase (lib/ghl/referral-lifecycle.ts). */
			type: "referral";
			phase: GhlReferralPhase;
			level: GhlSaasLevel | null;
			campaignName: string | null;
			/** Start a welcome or reminder sequence, where the provider has one. */
			enroll?: "welcome" | GhlReminderKind;
	  };

/** What a provider keeps per account, in `marketing_subscriptions`. */
export interface MarketingSubscription {
	user_id: string;
	provider: string;
	/** The provider's id for the person (BeeHiiv subscription id, HighLevel contact id). */
	external_id: string | null;
	/** The provider's own status word. */
	status: string | null;
	status_at: string | null;
}

/**
 * What a provider reports back. Fields left out keep what is stored; a
 * provider with nothing to record returns null.
 */
export interface MarketingOutcome {
	externalId?: string | null;
	status?: string | null;
	/** It started the sequence the event asked for. */
	enrolled?: boolean;
}

export interface MarketingContext {
	supabase: SupabaseClient;
	/** What this provider has on record for the contact's account, if anything. */
	stored: MarketingSubscription | null;
}

export interface MarketingProvider {
	/** Stored in `marketing_subscriptions.provider` and `marketing_events.provider`; named in MARKETING_PROVIDERS. */
	id: string;
	label: string;
	/** Its settings are present in this environment (beyond its manifest's `enabledWhen`). */
	configured(env: Record<string, string | undefined>): boolean;
	/** It makes a record of everyone who signs up (a CRM), not only those who opt in. */
	recordsSignUps: boolean;
	/** Act on one event. Never throws. */
	handle(contact: MarketingContact, event: MarketingEvent, ctx: MarketingContext): Promise<MarketingOutcome | null>;
	/** Read the person's status back, for a provider whose status can change on its side. Never throws. */
	readStatus?(contact: MarketingContact, ctx: MarketingContext): Promise<MarketingOutcome | null>;
}
