/** Business profiles, the industry list and places, in the database. Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { siteAiReady } from "@/lib/site-ai";
import { type BusinessProfile, type BusinessState, isReach, MAX_INDUSTRIES, MAX_PLACES, type Option, type Reach, searchKey, slugOf } from "./profile";

const PROFILES = "business_profiles";

interface Row {
	website: string | null;
	industries: string[] | null;
	reach: string | null;
	places: string[] | null;
	filled_by: string | null;
}

function fail(error: { message: string } | null): void {
	if (error) throw new Error(error.message);
}

export async function listIndustries(db: SupabaseClient): Promise<Option[]> {
	const { data, error } = await db.from("site_industries").select("id, label").order("label").limit(1000);
	fail(error);
	return (data ?? []) as Option[];
}

/** What the list calls these industries. */
export async function industryNames(db: SupabaseClient, ids: readonly string[]): Promise<string[]> {
	const all = await listIndustries(db);
	return ids.map((id) => all.find((i) => i.id === id)?.label ?? id);
}

/** The places among these ids that exist, in the order given. */
export async function placesById(db: SupabaseClient, ids: readonly string[]): Promise<Option[]> {
	if (ids.length === 0) return [];
	const { data, error } = await db.from("places").select("id, label").in("id", ids);
	fail(error);
	const found = new Map(((data ?? []) as Option[]).map((p) => [p.id, p]));
	return ids.flatMap((id) => found.get(id) ?? []);
}

/** What is meant first by a name that is not in the list, or that many places have: other words for it. */
const CALLED = new Map([
	["nyc", "new york city"],
	["brooklyn", "brooklyn new york"],
	["manhattan", "new york city"],
	["queens", "new york city"],
	["us", "united states"],
	["usa", "united states"],
	["uk", "united kingdom"],
]);
type PlaceFound = Option & { kind: number; name_key: string; search: string };
/** A city called as its state is: New York. */
const asItsState = (p: Option): boolean => /\/([^/]+)\/\1$/.test(p.id);

/**
 * Countries, states and cities for what is typed. First those with that whole name, also with words of where
 * they are after it ("austin texas", "new york ny", "new york city"). Then those whose name begins with the
 * first word and that have the others anywhere. The larger places first.
 */
export async function searchPlaces(db: SupabaseClient, typed: string): Promise<Option[]> {
	const words = searchKey(typed).split(" ").filter(Boolean).slice(0, 6);
	if (words.length === 0 || words.join("").length < 2) return [];
	const rows = () => db.from("places").select("id, label, kind, name_key, search");
	const read = async (q: ReturnType<typeof rows>, most: number) => {
		const { data, error } = await q.order("kind").order("population", { ascending: false }).order("label").limit(most);
		fail(error);
		return (data ?? []) as PlaceFound[];
	};
	/** Those of the longest name the words begin with; "city" after it says that it is one. */
	const named = async (said: readonly string[]) => {
		const names = said.map((_, i) => said.slice(0, i + 1).join(" ")).reverse();
		const found = await read(rows().in("name_key", names), 200);
		const there = (p: PlaceFound, after: readonly string[]) => after.every((w) => (w === "city" ? p.kind === 2 : p.search.includes(` ${w}`)));
		const longest = names.map((name) => found.filter((p) => p.name_key === name && there(p, said.slice(name.split(" ").length)))).find((l) => l.length > 0) ?? [];
		return longest.sort((a, b) => Number(asItsState(b)) - Number(asItsState(a)));
	};
	const [called, exact, begins] = await Promise.all([
		CALLED.has(words[0]) ? named([...(CALLED.get(words[0]) ?? "").split(" "), ...words.slice(1)]) : [],
		named(words),
		read(words.slice(1).reduce((q, w) => q.like("search", `% ${w}%`), rows().like("name_key", `${words[0]}%`)), 30),
	]);
	const places = [...new Map([...called, ...exact, ...begins].map(({ id, label }) => [id, { id, label }])).values()].slice(0, 40);
	return places.length === 0 && words[0] === "the" ? searchPlaces(db, words.slice(1).join(" ")) : places;
}

export async function readProfile(db: SupabaseClient, userId: string): Promise<BusinessProfile> {
	const { data, error } = await db.from(PROFILES).select("website, industries, reach, places, filled_by").eq("user_id", userId).maybeSingle<Row>();
	fail(error);
	return {
		website: data?.website ?? "",
		industries: data?.industries ?? [],
		reach: isReach(data?.reach) ? data.reach : null,
		places: await placesById(db, data?.places ?? []),
		filledBy: data?.filled_by === "claude" || data?.filled_by === "person" ? data.filled_by : null,
	};
}

/** Claude is asked about someone who said yes to the newsletter (the owner's rule), where the site has it on. */
export async function mayLookUp(db: SupabaseClient, userId: string): Promise<boolean> {
	const { data, error } = await db.from("users").select("email_opt_in").eq("id", userId).maybeSingle<{ email_opt_in: boolean | null }>();
	fail(error);
	return data?.email_opt_in === true && siteAiReady(db, userId, "business_profile");
}

/** The public addresses of the person's own social accounts. */
export async function profilePages(db: SupabaseClient, userId: string): Promise<string[]> {
	const { data, error } = await db.from("user_social_connections").select("profile_url").eq("user_id", userId).limit(50);
	fail(error);
	return [...new Set(((data ?? []) as Array<{ profile_url: string | null }>).flatMap((r) => (r.profile_url?.startsWith("https://") ? [r.profile_url] : [])))];
}

export async function businessState(db: SupabaseClient, userId: string): Promise<BusinessState> {
	const [profile, industries, canLookUp, canFindAccounts, accounts] = await Promise.all([
		readProfile(db, userId),
		listIndustries(db),
		mayLookUp(db, userId),
		siteAiReady(db, userId, "industry_accounts"),
		profilePages(db, userId),
	]);
	return { profile, industries, canLookUp, hasPages: Boolean(profile.website) || accounts.length > 0, canFindAccounts };
}

export interface ProfileChange {
	website?: string | null;
	industries?: string[];
	reach?: Reach | null;
	places?: string[];
}

/** What the person says. Unknown industries and places are dropped. Any lookup still running is ignored when it answers. */
export async function saveProfile(db: SupabaseClient, userId: string, change: ProfileChange): Promise<void> {
	const row: Record<string, unknown> = { user_id: userId, updated_at: new Date().toISOString() };
	if (change.website !== undefined) row.website = change.website;
	if (change.industries) {
		const known = new Set((await listIndustries(db)).map((i) => i.id));
		row.industries = [...new Set(change.industries)].filter((id) => known.has(id)).slice(0, MAX_INDUSTRIES);
	}
	if (change.places) row.places = (await placesById(db, [...new Set(change.places)].slice(0, MAX_PLACES))).map((p) => p.id);
	if (change.reach !== undefined) row.reach = change.reach;
	if (change.industries || change.places || change.reach !== undefined) Object.assign(row, { filled_by: "person", lookup_started_at: null });
	const { error } = await db.from(PROFILES).upsert(row, { onConflict: "user_id" });
	fail(error);
}

/** Takes the profile for one lookup; false when another is running. `startedAt` is what lets its answer in. */
export async function startLookup(db: SupabaseClient, userId: string, startedAt: string): Promise<boolean> {
	const { error: made } = await db.from(PROFILES).upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
	fail(made);
	const stale = new Date(Date.parse(startedAt) - 10 * 60_000).toISOString();
	const { data, error } = await db
		.from(PROFILES)
		.update({ lookup_started_at: startedAt })
		.eq("user_id", userId)
		.or(`lookup_started_at.is.null,lookup_started_at.lt.${stale}`)
		.select("user_id");
	fail(error);
	return (data ?? []).length > 0;
}

/** `found` null: the lookup failed, and only frees the profile. */
export async function endLookup(
	db: SupabaseClient,
	userId: string,
	startedAt: string,
	found: { industries: string[]; reach: Reach | null; places: string[] } | null,
): Promise<void> {
	const now = new Date().toISOString();
	const { error } = await db
		.from(PROFILES)
		.update({ lookup_started_at: null, ...(found ? { ...found, filled_by: "claude", looked_up_at: now, updated_at: now } : {}) })
		.eq("user_id", userId)
		.eq("lookup_started_at", startedAt);
	fail(error);
}

/**
 * Adds an industry the list does not have, named by Claude. The name can come from a stranger's web
 * page and everyone will see it, so only a short plain one is taken. Returns its id, or null.
 */
export async function addIndustry(db: SupabaseClient, name: string): Promise<string | null> {
	const label = name.replace(/\s+/g, " ").trim();
	if (!/^\p{L}[\p{L}\d ,&'()-]{2,39}$/u.test(label) || label.split(" ").length > 5) return null;
	const id = slugOf(label);
	if (!id) return null;
	const { error } = await db.from("site_industries").upsert({ id, label, source: "added" }, { onConflict: "id", ignoreDuplicates: true });
	fail(error);
	return id;
}

/** "Austin", "Texas", "United States" to an id: the city, else its state, else its country, else null. */
export async function findPlace(db: SupabaseClient, at: { city?: string; state?: string; country?: string }): Promise<string | null> {
	const country = slugOf(at.country ?? "");
	if (!country) return null;
	const state = slugOf(at.state ?? "");
	const named = slugOf(at.city ?? "");
	// "New York City" is New York in the list; Kansas City is itself, and is tried first.
	const cities = [named, slugOf(CALLED.get(named) ?? "")].filter(Boolean).flatMap((city) => [...new Set([city, city.replace(/-city$/, "")])]);
	// With no state said, New York is the city, not the state it is in.
	const wanted = [...cities.flatMap((city) => [`${country}/${state || city}/${city}`, `${country}/${city}`]), state && `${country}/${state}`, country].filter((id): id is string => Boolean(id));
	return (await placesById(db, wanted))[0]?.id ?? null;
}

/** Up to three of the largest other cities within `box` degrees of a city. Empty where the places have no population (the United States). */
export async function largestNear(db: SupabaseClient, id: string, box: number): Promise<Option[]> {
	const { data: here, error } = await db.from("places").select("lat, lon").eq("id", id).maybeSingle<{ lat: number | null; lon: number | null }>();
	fail(error);
	if (here?.lat == null || here.lon == null) return [];
	const { data, error: unread } = await db
		.from("places")
		.select("id, label")
		.eq("kind", 2)
		.neq("id", id)
		.gt("population", 0)
		.gte("lat", here.lat - box)
		.lte("lat", here.lat + box)
		.gte("lon", here.lon - box)
		.lte("lon", here.lon + box)
		.order("population", { ascending: false })
		.limit(3);
	fail(unread);
	return (data ?? []) as Option[];
}

/** Whether a place is a city. Its id does not say: 'france/paris' is one, 'united-states/texas' is not. */
export async function isCity(db: SupabaseClient, id: string): Promise<boolean> {
	const { data, error } = await db.from("places").select("kind").eq("id", id).maybeSingle<{ kind: number }>();
	fail(error);
	return data?.kind === 2;
}
