/**
 * What Claude is asked on the site's key (lib/site-ai), or on a person's own for a plan page: a
 * business's industries, reach and places from its website and public profiles, and the top accounts
 * of an industry in an area. Each is kept, so it is asked once. Only addresses the person gave as public are sent: no name, no email.
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { askSiteAi, SiteAiError } from "@/lib/site-ai";
import { PROFILE_PLATFORMS, readTypedAccount } from "@/lib/social/typed-accounts";
import { FORMAT_IDS, parseFormatId } from "@/lib/inspiration/format-taxonomy";
import { type Asker, isListing, line, list, MANY_POSTS, object, pagesSeen, pastDay, rowsIn, text, UNTRUSTED, WEB_POSTS, webPosts, webPostsAsk } from "./answers";
import type { Finding } from "./plan";
import { type IndustryAccount, isReach, MAX_INDUSTRIES, MAX_PLACES, type Reach, WORLD } from "./profile";
import { addIndustry, endLookup, findPlace, isCity, largestNear, listIndustries, placesById, readProfile, startLookup } from "./store";

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

const PROFILE_PARTS = {
	industries: list(text),
	new_industry: text,
	reach: { type: "string", enum: ["local", "national", "international", "unknown"] },
	places: list(object({ city: text, state: text, country: text })),
};

/** Something a business can make videos about. */
export interface FoundDirection {
	/** In the person's language. */
	name: string;
	/** Whose accounts post about just this; empty: `add` names one the list does not have. */
	industry: string;
	add: string;
}
const DIRECTIONS = list(object({ name: text, industry: text, new_industry: text }));
export const MAX_DIRECTIONS = 5;

/** What a business does and where, as far as its public pages say. */
export interface FoundBusiness {
	industries: string[];
	reach: Reach | null;
	/** Ids from the places table. */
	places: string[];
	/** Only when asked for. */
	directions: FoundDirection[];
}

/**
 * Asks what a business does and where, from its website and profiles. `about`: also what its videos can be
 * about, named in `language`, what the person said themselves first. Nothing is kept but an industry the list did not have.
 */
export async function askBusiness(db: SupabaseClient, ask: Asker, website: string, accounts: readonly string[], about?: { words: string; language: string; pages: readonly string[] }): Promise<FoundBusiness> {
	const industries = await listIndustries(db);
	const { json } = await ask({
		system: `You work out what a business does and where from its public pages. ${UNTRUSTED} Say only what the pages show; leave out what they do not.`,
		prompt: [
			website ? `Website: ${website}` : "",
			accounts.length ? `Social profiles:\n${accounts.slice(0, 10).join("\n")}` : "",
			about?.pages.length ? `Other pages that tell of it:\n${about.pages.join("\n")}` : "",
			"Read the website first. Read one more of its pages, such as About or Contact, only if the first does not say what it does and where. Search for a social profile only if there is no website or it could not be read.",
			"industries: the ids from the list below that fit, the closest first, five at most.",
			"new_industry: when none of them says what the business does, a general name of one to four words in English for its industry; otherwise empty.",
			"reach: local when it serves customers in and around certain cities or states, national when it serves one country, international when it serves several countries or anyone online, unknown when the pages do not show it.",
			"places: for local, the cities it serves, or the states when it serves whole states, ten at most; for national, the country alone; for international, the country it is based in if shown. A city by its own name, not a part of it: New York, not Manhattan. English names, the country in full (United States), empty text for a part that does not apply.",
			about
				? `directions: the different subjects its videos could be about, as far as its pages show, two to ${MAX_DIRECTIONS}, the one its pages say most about first; one alone when there is only one. Subjects people would follow an account for, not kinds of video, and not two names for one thing. name: two to six words in ${about.language}, such as "Growing your own food". industry: the id from the list below whose accounts post about just this subject, or empty when the closest is wider or about something else. new_industry: when industry is empty, a general name of one to four words in English for the accounts that do, such as "Home vegetable gardening"; otherwise empty.`
				: "",
			about?.words ? `The person says their videos are to be about: ${JSON.stringify(about.words)}. Make that the first of the directions, also when the pages say more about something else.` : "",
			`Industries (id: name):\n${industries.map((i) => `${i.id}: ${i.label}`).join("\n")}`,
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: about ? object({ ...PROFILE_PARTS, directions: DIRECTIONS }) : object(PROFILE_PARTS),
		maxFetches: 3,
		maxSearches: 2,
	});
	const said = (json ?? {}) as { industries?: unknown; new_industry?: unknown; reach?: unknown; places?: unknown };
	const known = new Set(industries.map((i) => i.id));
	const ids = strings(said.industries).filter((id) => known.has(id));
	if (ids.length === 0 && typeof said.new_industry === "string") {
		const added = await addIndustry(db, said.new_industry);
		if (added) ids.push(added);
	}
	const places: string[] = [];
	for (const at of (Array.isArray(said.places) ? said.places : []).slice(0, 10) as Array<Record<string, unknown> | null>) {
		const part = (v: unknown) => (typeof v === "string" ? v : "");
		const id = await findPlace(db, { city: part(at?.city), state: part(at?.state), country: part(at?.country) });
		if (id) places.push(id);
	}
	return {
		industries: [...new Set(ids)].slice(0, MAX_INDUSTRIES),
		reach: isReach(said.reach) ? said.reach : null,
		places: [...new Set(places)].slice(0, MAX_PLACES),
		directions: about ? directionsIn(json, known) : [],
	};
}

/** Pure: the subjects in Claude's answer that have a name and an industry, each name once. */
function directionsIn(json: unknown, known: ReadonlySet<string>): FoundDirection[] {
	const found = new Map<string, FoundDirection>();
	for (const d of rowsIn(json, "directions", MAX_DIRECTIONS)) {
		const name = line(d.name, 60);
		const id = line(d.industry, 60);
		const industry = known.has(id) ? id : "";
		const add = industry ? "" : line(d.new_industry, 40);
		if (name && (industry || add) && !found.has(name)) found.set(name, { name, industry, add });
	}
	return [...found.values()];
}

/** Asks about the person's own business, then keeps the answer on their profile. Throws `SiteAiError` for what they can be told. */
export async function lookUpBusiness(db: SupabaseClient, userId: string, accounts: string[]): Promise<void> {
	const { website } = await readProfile(db, userId);
	if (!website && accounts.length === 0) throw new SiteAiError("Add a website or a social account first.", 400);
	const startedAt = new Date().toISOString();
	if (!(await startLookup(db, userId, startedAt))) throw new SiteAiError("This is already being looked up.", 409);
	let found: FoundBusiness | null = null;
	try {
		found = await askBusiness(db, (q) => askSiteAi(db, userId, "business_profile", q), website, accounts);
	} finally {
		await endLookup(db, userId, startedAt, found);
	}
}

const FINDINGS_SCHEMA = object({ working: list(object({ what: text, format: text, source_url: text })) });
const ACCOUNTS_SCHEMA = object({ accounts: list(object({ name: text, profile_url: text, about: text, style: text, last_post_on: text, source_url: text, city: text, state: text, country: text })), posts: WEB_POSTS });

type AccountRow = { id: string; platform: string; handle: string; profile_url: string; name: string; about: string; source_url: string; area: string | null; style: string; last_post_on: string | null; usual_views: number | null; picked: boolean };

/** Degrees of latitude and longitude around a city that count as near it: the closer box first, the wider when that is empty. */
export const NEAR = [0.25, 0.5] as const;

/**
 * What is kept for an industry in an area, near a city too: public accounts a search found or the site's
 * owner named, those first, never anything of this site's own people.
 * `searched`: it was looked for before, even if nothing came of it.
 */
export async function industryAccounts(db: SupabaseClient, industry: string, area: string): Promise<{ accounts: IndustryAccount[]; searched: boolean }> {
	let rows: AccountRow[] = [];
	for (const box of NEAR) {
		const { data, error } = await db.rpc("industry_accounts_in", { p_industry: industry, p_area: area, p_box: box });
		if (error) throw new Error(error.message);
		rows = (data ?? []) as AccountRow[];
		if (rows.length > 0) break;
	}
	return {
		accounts: rows.map((r) => ({ id: r.id, platform: r.platform, handle: r.handle, profileUrl: r.profile_url, name: r.name, about: r.about, sourceUrl: r.source_url, area: r.area ?? "", style: r.style, lastPostOn: r.last_post_on ?? "", usualViews: r.usual_views ?? null, ...(r.picked ? { picked: true as const } : {}) })),
		searched: Boolean(await finishedAt(db, "industry_searches", industry, area)),
	};
}

/** What pages say is working in an industry, in an area or near it. Kept by the same search as the accounts. */
export async function industryFindings(db: SupabaseClient, industry: string, area: string): Promise<Finding[]> {
	for (const box of NEAR) {
		const { data, error } = await db.rpc("industry_findings_in", { p_industry: industry, p_area: area, p_box: box });
		if (error) throw new Error(error.message);
		const rows = ((data ?? []) as Array<{ what: string; format: string; source_url: string }>).filter((r) => !isListing(r.source_url));
		if (rows.length > 0) return rows.map((r) => ({ what: r.what, format: parseFormatId(r.format) ?? "", sourceUrl: r.source_url }));
	}
	return [];
}

/** An industry and area in words. */
export async function inWords(db: SupabaseClient, industry: string, area: string): Promise<{ label: string; place: string }> {
	const label = (await listIndustries(db)).find((i) => i.id === industry)?.label;
	const place = area === WORLD ? "anywhere in the world" : (await placesById(db, [area]))[0]?.label;
	if (!label || !place) throw new SiteAiError("Pick an industry and a place from the lists.", 400);
	return { label, place };
}

/** Searches made once for everyone in an industry and area: of its accounts, of its most watched posts (market-search.ts), and of the campaigns it could post for (campaigns.ts). */
export type SearchTable = "industry_searches" | "industry_post_searches" | "clip_campaign_fits";
export interface Claim {
	table: SearchTable;
	industry: string;
	area: string;
	/** When the last search finished, to put back if this one does not. */
	before: string | null;
}

/** When the last search of an industry and area finished; null when it did not, or there was none. */
export async function finishedAt(db: SupabaseClient, table: SearchTable, industry: string, area: string): Promise<string | null> {
	const { data, error } = await db.from(table).select("finished_at").eq("industry", industry).eq("area", area).maybeSingle<{ finished_at: string | null }>();
	if (error) throw new Error(error.message);
	return data?.finished_at ?? null;
}

/**
 * Takes an industry and area to search; null when it is being searched now, or was before. `again`: a time;
 * a search that finished before it does not count.
 */
export async function claimSearch(db: SupabaseClient, table: SearchTable, industry: string, area: string, again: number | null): Promise<Claim | null> {
	const claim = { table, industry, area };
	// One left unfinished by a server that stopped can be taken again.
	const stale = new Date(Date.now() - 10 * 60_000).toISOString();
	const { error: gone } = await db.from(table).delete().eq("industry", industry).eq("area", area).is("finished_at", null).lt("started_at", stale);
	if (gone) throw new Error(gone.message);
	const { data, error } = await db.from(table).upsert({ industry, area }, { onConflict: "industry,area", ignoreDuplicates: true }).select("industry");
	if (error) throw new Error(error.message);
	if ((data ?? []).length > 0) return { ...claim, before: null };
	if (again === null) return null;
	const last = await finishedAt(db, table, industry, area);
	if (!last || Date.parse(last) >= again) return null;
	// Only one of two people who ask at once gets it.
	const { data: taken, error: untaken } = await db.from(table).update({ started_at: new Date().toISOString(), finished_at: null }).eq("industry", industry).eq("area", area).eq("finished_at", last).select("industry");
	if (untaken) throw new Error(untaken.message);
	return (taken ?? []).length > 0 ? { ...claim, before: last } : null;
}

/** Ends a search; one that was not `done` can be made again at once. */
export async function endSearch(db: SupabaseClient, { table, industry, area, before }: Claim, done: boolean): Promise<void> {
	const row = db.from(table);
	const { error } = await (done || before ? row.update({ finished_at: done ? new Date().toISOString() : before }) : row.delete()).eq("industry", industry).eq("area", area);
	if (error) console.warn("[business] search not closed:", error.message);
}

/** A public account a search found, or the site's owner named. */
export interface FoundAccount {
	platform: string;
	handle: string;
	profileUrl: string;
	name: string;
	about: string;
	style: string;
	/** YYYY-MM-DD, or null when no date was seen. */
	lastPostOn: string | null;
	sourceUrl: string;
	/** The place it is kept under. */
	area: string;
}

/** The city an account is in, as an answer says it; `area` when it says none, or a place wider than a city, which says no more than the search did. */
export async function cityOr(db: SupabaseClient, said: Record<string, unknown>, area: string): Promise<string> {
	const part = (v: unknown) => (typeof v === "string" ? v : "");
	const at = part(said.city) ? await findPlace(db, { city: part(said.city), state: part(said.state), country: part(said.country) }) : null;
	return at && (await isCity(db, at)) ? at : area;
}

/** Keeps an account for everyone in an industry, beside the industries and areas it is in already; a handle is the same whatever its capitals. Answers its id. */
export async function keepAccount(db: SupabaseClient, industry: string, a: FoundAccount): Promise<string | undefined> {
	const { data: had, error: unread } = await db
		.from("industry_accounts")
		.select("id, industries, areas, last_post_on")
		.eq("platform", a.platform)
		.ilike("handle", a.handle.replace(/[%_\\]/g, (c) => `\\${c}`))
		.limit(1)
		.maybeSingle<{ id: string; industries: string[]; areas: string[]; last_post_on: string | null }>();
	if (unread) throw new Error(unread.message);
	const { data, error } = had
		? await db
				.from("industry_accounts")
				.update({ industries: [...new Set([...had.industries, industry])], areas: [...new Set([...had.areas, a.area])], ...(a.lastPostOn && a.lastPostOn > (had.last_post_on ?? "") ? { last_post_on: a.lastPostOn } : {}) })
				.eq("id", had.id)
				.select("id")
		: await db
				.from("industry_accounts")
				.insert({ platform: a.platform, handle: a.handle, profile_url: a.profileUrl, name: a.name, about: a.about, style: a.style, last_post_on: a.lastPostOn, industries: [industry], areas: [a.area], source_url: a.sourceUrl })
				.select("id");
	if (error) throw new Error(error.message);
	return (data as Array<{ id: string }> | null)?.[0]?.id;
}

/** Keeps what works in an industry and area, each thing once. */
export async function keepFindings(db: SupabaseClient, industry: string, area: string, findings: readonly Finding[]): Promise<void> {
	if (findings.length === 0) return;
	const { error } = await db.from("industry_findings").upsert(findings.map((f) => ({ industry, area, what: f.what, format: f.format, source_url: f.sourceUrl })), { onConflict: "industry,area,what", ignoreDuplicates: true });
	if (error) throw new Error(error.message);
}

/** What pages say is working in the industry now, asked apart from the accounts: articles say it, and the search for accounts sees none. */
async function findWhatWorks(db: SupabaseClient, ask: Asker, a: { industry: string; area: string; label: string; place: string }): Promise<void> {
	const { json, seen } = await ask({
		system: `You find out what kinds of social media video work for a kind of business. ${UNTRUSTED}`,
		prompt: [
			`Industry: ${a.label}. Area: ${a.place}.`,
			`working: up to six kinds of video or post that a page you read says are doing well in this industry now. what: one sentence in English on what it is and why it works, naming no private person. format: the closest of ${FORMAT_IDS.join(", ")}, or empty. source_url: that page. ${MANY_POSTS} An empty list when no page says so.`,
			"Prefer pages from the past year that name real posts or numbers over general advice.",
		].join("\n\n"),
		schema: FINDINGS_SCHEMA,
		maxFetches: 1,
		maxSearches: 2,
	});
	const pages = pagesSeen(seen);
	const findings = rowsIn(json, "working", 6).flatMap((w): Finding[] => {
		const sourceUrl = typeof w?.source_url === "string" ? w.source_url : "";
		const what = line(w?.what, 240);
		return what && pages(sourceUrl) && !isListing(sourceUrl) ? [{ what, format: parseFormatId(line(w?.format, 40)) ?? "", sourceUrl }] : [];
	});
	await keepFindings(db, a.industry, a.area, findings);
}

/**
 * Finds an industry's accounts in an area and keeps them for everyone. Claude is asked when nothing is
 * kept there or near it but what the site's owner named, or for `more`: then what is found is added, and nothing kept is taken away. A city is searched with the two or three
 * largest near it; an account is kept under the city it is in, so neighbours share what is found.
 * On the site's key, unless `ask` uses another.
 */
export async function findIndustryAccounts(db: SupabaseClient, userId: string, industry: string, area: string, more = false, ask: Asker = (q) => askSiteAi(db, userId, "industry_accounts", q)): Promise<void> {
	const { label, place } = await inWords(db, industry, area);
	const { accounts: kept } = await industryAccounts(db, industry, area);
	if (kept.some((a) => !a.picked) && !more) return;
	const city = area !== WORLD && (await isCity(db, area));
	const wide = NEAR[NEAR.length - 1];
	const largest = city ? await largestNear(db, area, wide) : [];
	const where = !city
		? `Area: ${place}.`
		: `Area: ${place}, and ${largest.length ? `these cities near it: ${largest.map((p) => p.label).join("; ")}` : `the two or three cities with the most people within about ${Math.round(wide * 69)} miles (${Math.round(wide * 111)} km) of it`}. Search city by city, for example "${label} ${place}". Only accounts based in these cities.`;
	const claim = await claimSearch(db, "industry_searches", industry, area, more ? Number.POSITIVE_INFINITY : null);
	if (!claim) {
		if (more) throw new SiteAiError("This is already being searched.", 409);
		return;
	}
	let done = false;
	try {
		const { json, seen } = await ask({
			system: `You find social media accounts of businesses and professionals. ${UNTRUSTED} Give only accounts whose address you saw in a search result or on a page; never write one from memory.`,
			prompt: [
				`Find up to 15 social media accounts in this industry worth learning from: ${label}. ${where}`,
				"Mostly individual professionals and small teams who work there, show themselves in their own videos and post now: the people this business is compared with. At most three national names, companies or media. Only accounts that post publicly about this industry; no private people. Fewer than 15 is fine: never fill up the list.",
				"The searches look only at social platforms. Search for profiles, with the words such people use of themselves and of the city, such as the job and the city, one city at a time; a year or a month in the search does not make results newer. What a result shows of a profile is all there is to see of it. Leave out an account whose newest post is more than six months old. Keep one whose date you could not see, with last_post_on empty.",
				kept.length ? `These are known already. Find others; do not list them again:\n${kept.slice(0, 100).map((k) => k.profileUrl).join("\n")}` : "",
				`Platforms: ${PROFILE_PLATFORMS.map((p) => p.label).join(", ")}.`,
				"profile_url: the full address of the profile. about: what they post, in under 15 words, in English. style: what makes their videos or posts work, in under 15 words, in English, only as far as the pages show it, otherwise empty. last_post_on: the date of the newest post you saw as YYYY-MM-DD, empty when no page shows a date. source_url: the address of the page or search result you got the account from. city, state, country: where the account is based, in English with the country in full (United States), empty text when the pages do not say.",
				webPostsAsk("of the accounts above"),
			]
				.filter(Boolean)
				.join("\n\n"),
			schema: ACCOUNTS_SCHEMA,
			// These networks refuse Claude's page reader, or give it little more than a title.
			maxFetches: 0,
			maxSearches: 8,
			searchOnly: PROFILE_PLATFORMS.flatMap((x) => x.hosts),
			timeoutMs: 150_000,
		});
		const pages = pagesSeen(seen);
		const posts = webPosts(json, seen);
		for (const a of rowsIn(json, "accounts", 15)) {
			const source = typeof a?.source_url === "string" ? a.source_url : "";
			const read = readTypedAccount(typeof a?.profile_url === "string" ? a.profile_url : "");
			// From a page Claude was given, not from memory.
			if (!read.ok || !pages(source)) continue;
			const id = await keepAccount(db, industry, {
				platform: read.platform,
				handle: read.handle,
				profileUrl: read.profileUrl,
				name: line(a?.name, 100) || read.handle,
				about: line(a?.about, 160),
				style: line(a?.style, 160),
				lastPostOn: pastDay(a?.last_post_on),
				sourceUrl: source,
				area: city ? await cityOr(db, a, area) : area,
			});
			const theirs = posts.filter((p) => p.subject === `${read.platform}:${read.handle.toLowerCase()}`);
			if (!id || theirs.length === 0) continue;
			const { error: unkept } = await db.from("industry_posts").upsert(theirs.map(({ subject: _, ...post }) => ({ ...post, account_id: id })), { onConflict: "account_id,post_id" });
			if (unkept) throw new Error(unkept.message);
		}
		await findWhatWorks(db, ask, { industry, area, label, place }).catch((err) => console.warn("[business] what works not found:", err instanceof Error ? err.message : err));
		done = true;
	} finally {
		await endSearch(db, claim, done);
	}
}
