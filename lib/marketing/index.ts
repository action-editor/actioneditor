import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { type Goal, GOALS, goalsIn } from "@/lib/onboarding/goals";
import { accountFields } from "@/lib/social/account-fields";
import { activeMarketingProviders } from "./providers";
import { loadMarketingSubscriptions, mergeMarketingOutcome, saveMarketingSubscription } from "./record";
import type { MarketingContact, MarketingEvent, MarketingProvider } from "./types";

/**
 * Marketing audiences: core announces what happened to a person and every
 * provider that is on acts on it. Consent
 * (`users.email_opt_in`) and the record (`marketing_subscriptions`) are core's.
 * Nothing here throws: callers run it under `waitUntil`.
 */

export type { MarketingContact, MarketingEvent, MarketingProvider, MarketingSubscription } from "./types";
export { activeMarketingProviders } from "./providers";

export interface AnnounceResult {
	/** Providers that took part. */
	providers: string[];
	/** Some provider started the sequence the event asked for. */
	enrolled: boolean;
}

/** Tell every provider that is on about one event, and record what each reports. */
export async function announceMarketingEvent(
	supabase: SupabaseClient,
	contact: MarketingContact,
	event: MarketingEvent,
	/** Test seam. */
	providers: readonly MarketingProvider[] = activeMarketingProviders(),
): Promise<AnnounceResult> {
	const email = contact.email.trim();
	if (!email || isPlaceholderAuthEmail(email) || providers.length === 0) return { providers: [], enrolled: false };
	const stored = contact.userId ? await loadMarketingSubscriptions(supabase, contact.userId) : [];
	const results = await Promise.allSettled(
		providers.map(async (provider) => {
			const mine = stored.find((s) => s.provider === provider.id) ?? null;
			const outcome = await provider.handle({ ...contact, email }, event, { supabase, stored: mine });
			if (contact.userId) {
				const row = mergeMarketingOutcome(mine, contact.userId, provider.id, outcome, new Date().toISOString());
				if (row) await saveMarketingSubscription(supabase, row);
			}
			return outcome?.enrolled === true;
		}),
	);
	let enrolled = false;
	for (const r of results) {
		if (r.status === "fulfilled") enrolled ||= r.value;
		else console.warn("[marketing] provider failed", event.type, r.reason);
	}
	return { providers: providers.map((p) => p.id), enrolled };
}

/**
 * The person said yes or no to the newsletter: record it on `users.email_opt_in`
 * and tell the providers.
 */
export async function setNewsletterOptIn(
	supabase: SupabaseClient,
	user: { id: string; email: string; name?: string | null },
	optIn: boolean,
	opts: { source: string; bought?: boolean },
	/** Test seam. */
	providers?: readonly MarketingProvider[],
): Promise<void> {
	const { error } = await supabase
		.from("users")
		.update({ email_opt_in: optIn, updated_at: new Date().toISOString() })
		.eq("id", user.id);
	if (error) throw new Error(`email_opt_in write failed: ${error.message}`);
	await announceMarketingEvent(
		supabase,
		{ userId: user.id, email: user.email, name: user.name },
		{ type: "newsletter", optIn, ...opts },
		providers,
	);
	if (!optIn) return;
	// Social accounts and goals said before the yes were kept from the newsletter list: it hears them now.
	await announceSocialAccounts(supabase, user.id, providers);
	const { data } = await supabase.from("users").select("goals").eq("id", user.id).maybeSingle();
	const goals = goalsIn((data as { goals?: unknown } | null)?.goals);
	if (goals.length === 0) return;
	await announceGoals(
		supabase,
		{ userId: user.id, email: user.email, name: user.name },
		{ goals, removed: GOALS.filter((g) => !goals.includes(g)), newsletter: true },
		providers,
	);
}

/** Tell the providers what the person wants from the app (`users.goals`). */
export async function announceGoals(
	supabase: SupabaseClient,
	contact: MarketingContact,
	change: { goals: readonly Goal[]; removed: readonly Goal[]; newsletter: boolean },
	/** Test seam. */
	providers?: readonly MarketingProvider[],
): Promise<void> {
	await announceMarketingEvent(supabase, contact, { type: "goals", ...change }, providers);
}

/** Tell the providers which social accounts the person has: their own, connected or typed in, not those shared with them. */
export async function announceSocialAccounts(
	supabase: SupabaseClient,
	userId: string,
	/** Test seam. */
	providers?: readonly MarketingProvider[],
): Promise<void> {
	const [{ data: user }, { data: accounts, error }] = await Promise.all([
		supabase.from("users").select("email, name, email_opt_in").eq("id", userId).maybeSingle(),
		supabase.from("user_social_connections").select("platform, profile_url, display_name").eq("user_id", userId).order("created_at"),
	]);
	// An unread list is not an empty one: the fields stay as they are.
	if (error || !accounts) return;
	const person = user as { email: string | null; name: string | null; email_opt_in: boolean | null } | null;
	if (!person?.email) return;
	await announceMarketingEvent(
		supabase,
		{ userId, email: person.email, name: person.name },
		{ type: "social_accounts", fields: accountFields(accounts), newsletter: person.email_opt_in === true },
		providers,
	);
}

/** Re-read every provider that keeps its own status (people unsubscribe on its side too) and record it. */
export async function reconcileMarketingForUser(
	supabase: SupabaseClient,
	user: { id: string; email: string | null },
	/** Test seam. */
	providers: readonly MarketingProvider[] = activeMarketingProviders(),
): Promise<void> {
	const email = (user.email ?? "").trim();
	if (!email || isPlaceholderAuthEmail(email)) return;
	const readers = providers.filter((p) => p.readStatus);
	if (readers.length === 0) return;
	const stored = await loadMarketingSubscriptions(supabase, user.id);
	for (const provider of readers) {
		const mine = stored.find((s) => s.provider === provider.id) ?? null;
		const outcome = await provider.readStatus?.({ userId: user.id, email }, { supabase, stored: mine });
		// Nobody on that list and nothing on record: nothing to keep.
		if (!mine && outcome && !outcome.externalId) continue;
		const row = mergeMarketingOutcome(mine, user.id, provider.id, outcome ?? null, new Date().toISOString());
		if (row) await saveMarketingSubscription(supabase, row);
	}
}

/** Whether this site has a newsletter people can be on. */
export const hasNewsletter = (providers: readonly MarketingProvider[] = activeMarketingProviders()): boolean => providers.some((p) => p.readStatus);

/** The newsletter status Settings shows: the first provider that keeps one (BeeHiiv when on). */
export async function newsletterStatusForUser(
	supabase: SupabaseClient,
	userId: string,
	providers: readonly MarketingProvider[] = activeMarketingProviders(),
): Promise<{ provider: string; status: string | null; statusAt: string | null } | null> {
	const stored = await loadMarketingSubscriptions(supabase, userId);
	for (const provider of providers) {
		if (!provider.readStatus) continue;
		const row = stored.find((s) => s.provider === provider.id);
		if (row) return { provider: provider.id, status: row.status, statusAt: row.status_at };
	}
	return null;
}
