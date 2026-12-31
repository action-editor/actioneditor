/**
 * The site's own Claude key: kept sealed in `site_ai` (/admin → Site AI), opened only here for one
 * call, never sent back to a page. It pays for work done for everyone on the site, so each use has
 * its own switch (but one only the owner can start) and all of them share one monthly limit.
 *
 * Every question is a `provider_usage` row with billed_to 'site_key', written before the question
 * is asked: one that dies half way still counts. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { anthropicProvider, askTheWeb, type WebAnswer, type WebQuestion } from "@/integrations/anthropic";
import { canSeal, open, seal } from "@/lib/credentials/seal";
import { defaultModelOf } from "@/lib/llm/own-keys/default-model";

export const TABLE = "site_ai";
export const USAGE = "provider_usage";
export const SITE_KEY = "site_key";
export const PURPOSE = "site-ai";
const AAD = "anthropic";
const DAY = 86_400_000;

/** What the key may be used for, the switch each has, and how often one account may ask in 30 days. */
export const SITE_AI_USES = {
	business_profile: { column: "profiles_on", perAccount: 3 },
	/** To find an industry's accounts takes two, and so does searching it for its best posts; how the best videos are built, one. */
	industry_accounts: { column: "accounts_on", perAccount: 20 },
	/** Two for each plan: which kinds of post work, then the plan. */
	content_plan: { column: "plans_on", perAccount: 10 },
	/** The research of a plan page, for the site's owner alone (client-plan-store.ts): pressing the button is the switch. */
	client_plan: { column: null, perAccount: Number.POSITIVE_INFINITY },
	/** The one plan researched for free for everybody who says yes to the newsletter: about eight questions with ideas from what people ask and the scripts of all, 17 at most (two industries nobody searched or matched with campaigns, and an Apify key of their own), as many again when a step fails or the direction changes, and a few scripts asked for one by one. */
	free_plan: { column: "free_plans_on", perAccount: 38 },
} as const;
export type SiteAiUse = keyof typeof SITE_AI_USES;

interface Row {
	sealed_key: string | null;
	key_hint: string | null;
	model: string | null;
	profiles_on: boolean;
	accounts_on: boolean;
	plans_on: boolean;
	free_plans_on: boolean;
	monthly_limit: number;
}

export class SiteAiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "SiteAiError";
	}
}

async function load(db: SupabaseClient): Promise<Row | null> {
	const { data, error } = await db.from(TABLE).select("sealed_key, key_hint, model, profiles_on, accounts_on, plans_on, free_plans_on, monthly_limit").eq("id", true).maybeSingle<Row>();
	if (error) throw new Error(error.message);
	return data;
}

/** How often a key of the site's was used, by everyone or for one thing by one account. */
export async function siteKeyUses(db: SupabaseClient, provider: "anthropic" | "apify", since: Date, who?: { userId: string; use: SiteAiUse }): Promise<number> {
	let q = db.from(USAGE).select("id", { count: "exact", head: true }).eq("billed_to", SITE_KEY).eq("provider", provider).gte("created_at", since.toISOString());
	if (who) q = q.eq("user_id", who.userId).eq("capability", who.use);
	const { count, error } = await q;
	if (error) throw new Error(error.message);
	return count ?? 0;
}

export function monthStart(now = new Date()): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Whether this account may have Claude asked now; null: whether the site gives this use at all now. */
export async function siteAiReady(db: SupabaseClient, userId: string | null, use: SiteAiUse): Promise<boolean> {
	const row = await load(db);
	const { column } = SITE_AI_USES[use];
	if (!row?.sealed_key || !row.model || (column && !row[column])) return false;
	const [month, mine] = await Promise.all([
		siteKeyUses(db, AAD, monthStart()),
		userId ? siteKeyUses(db, AAD, new Date(Date.now() - 30 * DAY), { userId, use }) : 0,
	]);
	return month < row.monthly_limit && mine < SITE_AI_USES[use].perAccount;
}

/** One question on the site's key, for one account. Throws `SiteAiError` when it may not be asked. */
export async function askSiteAi(db: SupabaseClient, userId: string, use: SiteAiUse, question: WebQuestion): Promise<WebAnswer> {
	if (!(await siteAiReady(db, userId, use))) throw new SiteAiError("This is not available right now.", 409);
	const row = (await load(db)) as Row;
	const model = row.model as string;
	const key = open(PURPOSE, AAD, row.sealed_key as string);
	const { data, error } = await db.from(USAGE).insert({ user_id: userId, provider: AAD, capability: use, model, billed_to: SITE_KEY, created_at: new Date().toISOString() }).select("id").single<{ id: string }>();
	if (error || !data) throw new Error(error?.message ?? "usage was not recorded");
	let input = 0;
	let output = 0;
	let searches = 0;
	try {
		return await askTheWeb(key, model, question, (used) => {
			input += used.inputTokens;
			output += used.outputTokens;
			searches += used.searches;
		});
	} finally {
		// Searches are a cent each; tokens are priced by model, so the provider's own bill is the record of those.
		const { error: failed } = await db.from(USAGE).update({ input_units: input, output_units: output, cost_cents: searches }).eq("id", data.id);
		if (failed) console.warn("[site-ai] usage not updated:", failed.message);
	}
}

export interface SiteAiSettings {
	canKeep: boolean;
	/** The key's last four characters, or null when there is none. */
	keyHint: string | null;
	model: string | null;
	models: Array<{ id: string; label: string }>;
	profilesOn: boolean;
	accountsOn: boolean;
	plansOn: boolean;
	freePlansOn: boolean;
	monthlyLimit: number;
	usedThisMonth: number;
	inputTokens: number;
	outputTokens: number;
	searches: number;
}

/** For /admin. `models`: what the key can use, empty when Anthropic does not answer. */
export async function siteAiSettings(db: SupabaseClient): Promise<SiteAiSettings> {
	const row = await load(db);
	let models: SiteAiSettings["models"] = [];
	if (row?.sealed_key) {
		models = await anthropicProvider.listModels(open(PURPOSE, AAD, row.sealed_key), AbortSignal.timeout(10_000)).catch(() => []);
	}
	const { data, error } = await db.from(USAGE).select("input_units, output_units, cost_cents").eq("billed_to", SITE_KEY).eq("provider", AAD).gte("created_at", monthStart().toISOString()).limit(1000);
	if (error) throw new Error(error.message);
	const used = (data ?? []) as Array<{ input_units: number; output_units: number; cost_cents: number }>;
	const sum = (pick: (r: (typeof used)[number]) => number) => used.reduce((n, r) => n + Number(pick(r)), 0);
	return {
		canKeep: canSeal(),
		keyHint: row?.sealed_key ? (row.key_hint ?? "") : null,
		model: row?.model ?? null,
		models: models.map(({ id, label }) => ({ id, label })),
		profilesOn: row?.profiles_on ?? false,
		accountsOn: row?.accounts_on ?? false,
		plansOn: row?.plans_on ?? false,
		freePlansOn: row?.free_plans_on ?? false,
		monthlyLimit: row?.monthly_limit ?? 200,
		usedThisMonth: await siteKeyUses(db, AAD, monthStart()),
		inputTokens: sum((r) => r.input_units),
		outputTokens: sum((r) => r.output_units),
		searches: sum((r) => r.cost_cents),
	};
}

export interface SiteAiChange {
	/** A new key, or null to remove the one that is there. */
	key?: string | null;
	model?: string;
	profilesOn?: boolean;
	accountsOn?: boolean;
	plansOn?: boolean;
	freePlansOn?: boolean;
	monthlyLimit?: number;
}

/** Throws `SiteAiError`, or what Anthropic said about the key (`OwnKeyProviderError`). */
export async function saveSiteAi(db: SupabaseClient, ownerId: string, change: SiteAiChange): Promise<void> {
	const next: Record<string, unknown> = { id: true, updated_by: ownerId, updated_at: new Date().toISOString() };
	if (change.key === null) Object.assign(next, { sealed_key: null, key_hint: null, profiles_on: false, accounts_on: false, plans_on: false, free_plans_on: false });
	else if (change.key !== undefined) {
		const key = change.key.trim();
		if (!canSeal()) throw new SiteAiError("This site has no secret to seal a key with (CREDENTIALS_KEY).", 503);
		if (!anthropicProvider.looksLikeKey(key)) throw new SiteAiError("That does not look like a Claude API key. It starts with sk-ant-.", 400);
		const model = defaultModelOf("anthropic", await anthropicProvider.listModels(key));
		if (!model) throw new SiteAiError("That key can use no model.", 400);
		next.sealed_key = seal(PURPOSE, AAD, key);
		next.key_hint = key.slice(-4);
		// The model already chosen stays when only the key changes.
		if (!(await load(db))?.model) next.model = model;
	}
	if (change.model !== undefined) {
		if (!/^claude-[a-z0-9.-]{1,80}$/.test(change.model)) throw new SiteAiError("Not a Claude model.", 400);
		next.model = change.model;
	}
	if (change.monthlyLimit !== undefined) {
		if (!Number.isInteger(change.monthlyLimit) || change.monthlyLimit < 0 || change.monthlyLimit > 100_000) throw new SiteAiError("The limit is a whole number from 0 to 100000.", 400);
		next.monthly_limit = change.monthlyLimit;
	}
	if (change.profilesOn !== undefined) next.profiles_on = change.profilesOn;
	if (change.accountsOn !== undefined) next.accounts_on = change.accountsOn;
	if (change.plansOn !== undefined) next.plans_on = change.plansOn;
	if (change.freePlansOn !== undefined) next.free_plans_on = change.freePlansOn;
	const { error } = await db.from(TABLE).upsert(next, { onConflict: "id" });
	if (error) throw new Error(error.message);
}
