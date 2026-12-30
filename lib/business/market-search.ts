/**
 * An industry's winning posts: Claude says what its customers type into a search in an area, the most
 * watched videos those searches find are read (integrations/apify/search.ts), and Claude says which of the
 * accounts behind them sell the same. Those and their videos are kept for everyone in that industry and
 * area, so it is paid for once a week there, with the keys of whoever comes first. Nothing of that person's
 * is in the questions. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { APIFY_SEARCHES, type FoundPost, searchApify } from "@/integrations/apify";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { FORMAT_IDS, parseFormatId } from "@/lib/inspiration/format-taxonomy";
import { recordSharedKeyUse } from "@/lib/keys/shares";
import { askSiteAi } from "@/lib/site-ai";
import { profilePlatformLabel, readTypedAccount } from "@/lib/social/typed-accounts";
import { type Asker, line, list, object, rowsIn, subjectOf, text, UNTRUSTED } from "./answers";
import { cityOr, claimSearch, endSearch, industryAccounts, inWords, keepAccount, keepFindings } from "./lookup";
import type { Finding } from "./plan";
import { addMarketPosts, inTurn, MARKET_FRESH, ownWhere, PHRASES, STRONG, type Where } from "./post-numbers";
import { WORLD } from "./profile";
import { isCity, profilePages } from "./store";

const SEARCHES = "industry_post_searches";
/** Accounts kept of one search: as many as are read next. */
const KEPT = 8;
/** Accounts Claude is told of. */
const TOLD = 40;

interface Market extends Where {
	label: string;
	place: string;
}

async function phrasesFor(ask: Asker, { label, place }: Market, count: number): Promise<string[]> {
	const { json } = await ask({
		system: "You know what people type into the search box of YouTube and TikTok when they are about to buy something.",
		prompt: [
			`Industry: ${label}. Area: ${place}.`,
			`phrases: ${count} searches of somebody in that area who is thinking of buying what this industry sells: each for another thing it sells, or a question they have before they buy. They are used to find the videos of the people who sell it, so each is narrow enough that most of what it finds is made by them: "wedding cake prices brooklyn" finds bakers, "cake" finds recipes and "brooklyn" the news. Two to six words each, as people type them, in the language most people there search in.`,
		].join("\n\n"),
		schema: object({ phrases: list(text) }),
		maxFetches: 0,
		maxSearches: 0,
	});
	const said = (json as { phrases?: unknown } | null)?.phrases;
	const phrases = (Array.isArray(said) ? said : []).map((p) => line(p, 80).toLowerCase()).filter(Boolean);
	if (!phrases.length) throw new Error("no phrases to search for");
	return [...new Set(phrases)].slice(0, count);
}

/** Searches every platform that can be, at the same time. Throws when none answered. */
async function searchAll(db: SupabaseClient, userId: string, key: string, phrases: readonly string[]): Promise<FoundPost[]> {
	const found = await Promise.all(
		APIFY_SEARCHES.map(async (platform) => {
			try {
				const posts = await searchApify(key, platform, phrases);
				await recordSharedKeyUse(db, userId, "apify", "post_numbers", platform);
				return posts;
			} catch (err) {
				console.warn("[business] posts not searched:", err instanceof Error ? err.message : err);
				return null;
			}
		}),
	);
	if (found.every((f) => f === null)) throw new Error("no platform could be searched");
	return found.flatMap((f) => f ?? []);
}

const viewsOf = (f: FoundPost): number => f.post.views ?? 0;
/** Pure: accounts, each by what was found of it, the most watched first and the networks in turn: a view on one is not a view on another. */
const takeTurns = <M extends { theirs: readonly FoundPost[] }>(makers: readonly M[]): M[] => inTurn(APIFY_SEARCHES.map((platform) => makers.filter((m) => m.theirs[0].platform === platform)), (m) => subjectOf(m.theirs[0].maker.url));

/** Keeps the videos of the accounts that sell the same, the ones already known and new ones, and what else was watched as findings. */
async function keepWinners(db: SupabaseClient, ask: Asker, m: Market, phrases: readonly string[], found: readonly FoundPost[]): Promise<void> {
	const known = new Map((await industryAccounts(db, m.industry, m.area)).accounts.map((a) => [subjectOf(a.profileUrl), a.id]));
	const makers = new Map<string, FoundPost[]>();
	for (const f of [...found].sort((a, b) => viewsOf(b) - viewsOf(a))) makers.set(subjectOf(f.maker.url), [...(makers.get(subjectOf(f.maker.url)) ?? []), f]);
	const unknown: Array<{ theirs: FoundPost[] }> = [];
	for (const [subject, theirs] of makers) {
		const id = known.get(subject);
		if (id) await addMarketPosts(db, id, theirs.map((f) => f.post));
		else unknown.push({ theirs });
	}
	if (!unknown.length) return;
	const others = takeTurns(unknown).slice(0, TOLD);
	const videos = others.flatMap(({ theirs }, i) => theirs.map((f) => ({ ...f, by: i + 1 })));
	const { json } = await ask({
		system: `You sort the social media accounts that a search for videos found. ${UNTRUSTED}`,
		prompt: [
			`Industry: ${m.label}. Area: ${m.place}.`,
			`These videos were watched most in the last month among what people find who search for ${phrases.map((p) => JSON.stringify(p)).join(", ")}.`,
			`Accounts (id: name, network, followers; what it says of itself, or under its video):\n${others.map(({ theirs: [{ maker, platform }] }, i) => `${i + 1}: ${[maker.name, profilePlatformLabel(platform), maker.followers === null ? "" : `${maker.followers} followers`].filter(Boolean).join(", ")}${maker.about ? `; ${JSON.stringify(maker.about)}` : ""}`).join("\n")}`,
			`Videos (number: account, views, day, title):\n${videos.map((v, i) => `${i + 1}: account ${v.by}, ${viewsOf(v)} views, ${v.post.postedAt?.slice(0, 10) ?? ""}, ${JSON.stringify(v.post.text)}`).join("\n")}`,
			"sellers: the accounts of a business or a professional, however small, that works in this industry and sells what it sells, as its name, its own words or its titles show. Leave out news, television, sports, travel and lifestyle, somebody who films the subject and does not sell it, one whose offers look untrue, such as a price far below what such a thing costs there, and every one you are not sure of. id: its number. about: what it posts, in under 15 words, in English, without a phone number or an email address. style: what makes its videos work, in under 15 words, in English, only as far as the titles show it, otherwise empty. city, state, country: where it works, in English with the country in full (United States), empty text for what the lines do not say.",
			`kinds: up to three kinds of video by the other accounts that a business of this industry could film too, the most watched first; an empty list when there are none. video: the number of the one that shows it best. what: one sentence in English on what is in such a video and how many watched it, naming no private person. format: the closest of ${FORMAT_IDS.join(", ")}, or empty.`,
		].join("\n\n"),
		schema: object({ sellers: list(object({ id: text, about: text, style: text, city: text, state: text, country: text })), kinds: list(object({ video: text, what: text, format: text })) }),
		maxFetches: 0,
		maxSearches: 0,
	});
	const sells = new Map(rowsIn(json, "sellers", TOLD).map((s) => [Number(s.id), s]));
	const city = m.area !== WORLD && (await isCity(db, m.area));
	const sellers = takeTurns(others.flatMap(({ theirs }, i) => (sells.has(i + 1) ? [{ theirs, said: sells.get(i + 1) ?? {} }] : []))).slice(0, KEPT);
	for (const { theirs, said } of sellers) {
		const [{ maker, post }] = theirs;
		const read = readTypedAccount(maker.url);
		if (!read.ok) continue;
		const id = await keepAccount(db, m.industry, {
			platform: read.platform,
			handle: read.handle,
			profileUrl: read.profileUrl,
			name: maker.name || read.handle,
			about: line(said.about, 160),
			style: line(said.style, 160),
			lastPostOn: theirs.map((f) => f.post.postedAt?.slice(0, 10) ?? "").sort().at(-1) || null,
			sourceUrl: post.url,
			area: city ? await cityOr(db, said, m.area) : m.area,
		});
		if (id) await addMarketPosts(db, id, theirs.map((f) => f.post));
	}
	const kinds = rowsIn(json, "kinds", 3).flatMap((k): Finding[] => {
		const video = videos[Number(k.video) - 1];
		const what = line(k.what, 240);
		return video?.post.url && what ? [{ what, format: parseFormatId(line(k.format, 40)) ?? "", sourceUrl: video.post.url }] : [];
	});
	await keepFindings(db, m.industry, m.area, kinds);
}

/**
 * Searches for the winning posts of the industries and areas that were not searched this week, with this
 * person's Apify key; without one nothing is done. `own`: the addresses of the business it is done for,
 * which are not kept as somebody to learn from. A search that fails can be made again at once.
 */
export async function searchMarket(db: SupabaseClient, userId: string, wheres: readonly Where[], own: readonly string[], ask: Asker): Promise<void> {
	const key = (await getProviderSecrets(db, userId, "apify"))?.apiKey;
	if (!key) return;
	const claims = (await Promise.all(wheres.map((w) => claimSearch(db, SEARCHES, w.industry, w.area, Date.now() - MARKET_FRESH)))).flatMap((c) => c ?? []);
	if (!claims.length) return;
	let done = false;
	try {
		const markets = await Promise.all(
			claims.map(async ({ industry, area }) => {
				const market = { industry, area, ...(await inWords(db, industry, area)) };
				return { market, phrases: await phrasesFor(ask, market, claims.length > 1 ? PHRASES.each : PHRASES.alone) };
			}),
		);
		// One run for each platform, whatever the number of industries: a free Apify plan has memory for two.
		const found = await searchAll(db, userId, key, [...new Set(markets.flatMap((m) => m.phrases))]);
		const mine = new Set(own.map(subjectOf));
		const winners = found.filter((f) => viewsOf(f) >= STRONG.views && !mine.has(subjectOf(f.maker.url)));
		await Promise.all(markets.map(({ market, phrases }) => keepWinners(db, ask, market, phrases, winners.filter((f) => phrases.includes(f.phrase.toLowerCase())))));
		done = true;
	} finally {
		await Promise.all(claims.map((claim) => endSearch(db, claim, done)));
	}
}

/** The same for the industry on the person's own profile, on the site's Claude key. */
export async function searchOwnMarket(db: SupabaseClient, userId: string): Promise<void> {
	const where = await ownWhere(db, userId);
	if (where.industry) await searchMarket(db, userId, [where], await profilePages(db, userId), (q) => askSiteAi(db, userId, "industry_accounts", q));
}
