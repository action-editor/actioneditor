/**
 * The accounts the site's owner names as the first to learn from in an industry and area (/admin → Site AI).
 * They are kept in the list every plan reads (lookup.ts) beside what searches find, and come first wherever
 * accounts are read, ranked or named (post-numbers.ts, plan-store.ts). Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost } from "@/integrations/apify";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { SiteAiError } from "@/lib/site-ai";
import { readTypedAccount } from "@/lib/social/typed-accounts";
import { line } from "./answers";
import { industryAccounts, inWords, keepAccount } from "./lookup";
import { dueInMarket, MARKET_POSTS, readMarketPosts, type Where } from "./post-numbers";
import type { IndustryAccount } from "./profile";

/** Lines taken at once. */
const TYPED_MAX = 60;

/** A write to the list. Its mark is a column that a database not updated yet does not have. */
async function written(change: PromiseLike<{ error: { code?: string; message: string } | null }>): Promise<void> {
	const { error } = await change;
	if (error?.code === "PGRST204" || error?.code === "42703") throw new SiteAiError("This needs a database update first: Database → Check database → Update database.", 409);
	if (error) throw new Error(error.message);
}

export interface PickedAccounts {
	accounts: IndustryAccount[];
	/** Those whose newest posts one press of the button reads now. */
	due: number;
	/** About the most US dollars of Apify credit that costs. */
	usd: number;
	hasApify: boolean;
}

export async function pickedAccounts(db: SupabaseClient, userId: string, where: Where): Promise<PickedAccounts> {
	const [{ accounts }, due, apify] = await Promise.all([industryAccounts(db, where.industry, where.area), dueInMarket(db, userId, where, { picked: true }), getProviderSecrets(db, userId, "apify")]);
	return { accounts: accounts.filter((a) => a.picked), due: due.length, usd: due.reduce((n, a) => n + apifyCost(a.platform, MARKET_POSTS), 0), hasApify: Boolean(apify?.apiKey) };
}

/** Names accounts, one on a line: its address and, after a | each, its name and what it does. Answers the lines that hold no profile's address. Throws `SiteAiError` for an industry or area that is not in the lists. */
export async function pickAccounts(db: SupabaseClient, { industry, area }: Where, typed: string): Promise<string[]> {
	await inWords(db, industry, area);
	const refused: string[] = [];
	for (const one of typed.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, TYPED_MAX)) {
		const [address = "", name = "", about = ""] = one.split("|").map((part) => part.trim());
		const read = readTypedAccount(address);
		if (!read.ok) {
			refused.push(line(one, 200));
			continue;
		}
		const said = { ...(name ? { name: line(name, 100) } : {}), ...(about ? { about: line(about, 160) } : {}) };
		const id = await keepAccount(db, industry, { platform: read.platform, handle: read.handle, profileUrl: read.profileUrl, name: read.handle, about: "", style: "", lastPostOn: null, sourceUrl: read.profileUrl, area, ...said });
		await written(db.from("industry_accounts").update({ picked_at: new Date().toISOString(), ...said }).eq("id", id));
	}
	return refused;
}

/** One is no longer first; it stays in the industry's list. */
export const unpickAccount = (db: SupabaseClient, id: string): Promise<void> => written(db.from("industry_accounts").update({ picked_at: null }).eq("id", id));

/** Reads the newest posts of the named ones that are due, with this person's Apify key. Answers the names of those nothing came of. */
export const readPicked = (db: SupabaseClient, userId: string, where: Where): Promise<string[]> => readMarketPosts(db, userId, [where], { picked: true });
