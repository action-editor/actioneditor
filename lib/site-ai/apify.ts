/**
 * The site's own Apify key, which its owner may keep in /admin → Site AI. It pays for one thing: the
 * first reading of a new person's own posts, so that their first plan knows which of them did well. The
 * site gives it once to someone who said yes to the newsletter and has no Apify key to run on, to so many
 * people a month, and only while its owner has it turned on.
 *
 * Each is a `provider_usage` row written before anything is read: one that dies half way counts. One that
 * came to nothing can be tried again, TRIES times in all. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyRecent, checkApifyKey } from "@/integrations/apify";
import { canSeal, open, seal } from "@/lib/credentials/seal";
import { ProviderError } from "@/lib/generators/types";
import { monthStart, PURPOSE, SITE_KEY, SiteAiError, siteKeyUses, TABLE, USAGE } from "./index";

const APIFY = "apify";
const USE = "first_reading";
const TRIES = 3;
/** The person's profiles it covers, and about the most US dollars it costs. */
export const FIRST_PROFILES = 4;
const MOST_USD = 0.2;

interface Row {
	sealed_apify_key: string | null;
	apify_key_hint: string | null;
	first_readings_on: boolean;
	first_readings_limit: number;
}

async function load(db: SupabaseClient): Promise<Row | null> {
	const { data, error } = await db.from(TABLE).select("sealed_apify_key, apify_key_hint, first_readings_on, first_readings_limit").eq("id", true).maybeSingle<Row>();
	if (error) throw new Error(error.message);
	return data;
}

/** Whether the site pays for reading this person's own posts now. They have no Apify key to run on: the caller knows. */
export async function firstReadingReady(db: SupabaseClient, userId: string): Promise<boolean> {
	const row = await load(db);
	if (!row?.sealed_apify_key || !row.first_readings_on) return false;
	const [month, user, before] = await Promise.all([
		siteKeyUses(db, APIFY, monthStart()),
		db.from("users").select("email_opt_in").eq("id", userId).maybeSingle<{ email_opt_in: boolean | null }>(),
		db.from(USAGE).select("output_units").eq("user_id", userId).eq("capability", USE).limit(TRIES),
	]);
	if (user.error || before.error) throw new Error((user.error ?? before.error)?.message);
	const tries = (before.data ?? []) as Array<{ output_units: number }>;
	return month < row.first_readings_limit && user.data?.email_opt_in === true && tries.length < TRIES && !tries.some((t) => t.output_units > 0);
}

export interface FirstReading {
	key: string;
	/** Posts to read of each profile: an equal share of the money. */
	posts: (platform: string) => number;
	/** To be told how many posts were read. */
	done: (posts: number) => Promise<void>;
}

/** Starts a person's first reading, of FIRST_PROFILES profiles at most, on these platforms; null when the site does not pay for it. */
export async function startFirstReading(db: SupabaseClient, userId: string, platforms: readonly string[]): Promise<FirstReading | null> {
	if (!platforms.length || !(await firstReadingReady(db, userId))) return null;
	const key = open(PURPOSE, APIFY, (await load(db))?.sealed_apify_key as string);
	const posts = (platform: string) => Math.min(apifyRecent(platform), Math.floor(MOST_USD / platforms.length / apifyCost(platform, 1)));
	const usd = platforms.reduce((sum, platform) => sum + apifyCost(platform, posts(platform)), 0);
	const { data, error } = await db.from(USAGE).insert({ user_id: userId, provider: APIFY, capability: USE, model: platforms.join(" "), billed_to: SITE_KEY, cost_cents: Math.ceil(usd * 100), created_at: new Date().toISOString() }).select("id").single<{ id: string }>();
	if (error || !data) throw new Error(error?.message ?? "usage was not recorded");
	return {
		key,
		posts,
		done: async (read) => {
			const { error: failed } = await db.from(USAGE).update({ output_units: read }).eq("id", data.id);
			if (failed) console.warn("[site-ai] usage not updated:", failed.message);
		},
	};
}

export interface SiteApifySettings {
	/** The key's last four characters, or null when there is none. */
	keyHint: string | null;
	on: boolean;
	/** People a month, and how many had theirs in this one. */
	limit: number;
	thisMonth: number;
	/** About the most US dollars one costs. */
	usd: number;
}

/** For /admin. */
export async function siteApifySettings(db: SupabaseClient): Promise<SiteApifySettings> {
	const [row, thisMonth] = await Promise.all([load(db), siteKeyUses(db, APIFY, monthStart())]);
	return { keyHint: row?.sealed_apify_key ? (row.apify_key_hint ?? "") : null, on: row?.first_readings_on ?? false, limit: row?.first_readings_limit ?? 100, thisMonth, usd: MOST_USD };
}

export interface SiteApifyChange {
	/** A new key, or null to remove the one that is there. */
	key?: string | null;
	on?: boolean;
	limit?: number;
}

/** Throws `SiteAiError`, also for a key Apify refuses. */
export async function saveSiteApify(db: SupabaseClient, ownerId: string, change: SiteApifyChange): Promise<void> {
	const next: Record<string, unknown> = { id: true, updated_by: ownerId, updated_at: new Date().toISOString() };
	if (change.key === null) Object.assign(next, { sealed_apify_key: null, apify_key_hint: null, first_readings_on: false });
	else if (change.key !== undefined) {
		const key = change.key.trim();
		if (!canSeal()) throw new SiteAiError("This site has no secret to seal a key with (CREDENTIALS_KEY).", 503);
		await checkApifyKey(key).catch((err) => {
			throw err instanceof ProviderError ? new SiteAiError(err.message, err.code === "bad_key" ? 400 : 502) : err;
		});
		Object.assign(next, { sealed_apify_key: seal(PURPOSE, APIFY, key), apify_key_hint: key.slice(-4) });
	}
	if (change.limit !== undefined) {
		if (!Number.isInteger(change.limit) || change.limit < 0 || change.limit > 100_000) throw new SiteAiError("The limit is a whole number from 0 to 100000.", 400);
		next.first_readings_limit = change.limit;
	}
	if (change.on !== undefined) next.first_readings_on = change.on;
	const { error } = await db.from(TABLE).upsert(next, { onConflict: "id" });
	if (error) throw new Error(error.message);
}
