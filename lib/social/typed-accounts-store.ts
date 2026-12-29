/** Social accounts a person typed in (./typed-accounts.ts), in user_social_connections. Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NO_PUBLISHER, normalizePlatform } from "@/lib/posting/types";
import { readTypedAccount, type TypedAccount } from "./typed-accounts";

/** Marks their rows, in the column that names a HighLevel location on others: it is NOT NULL, and no location is called this. */
export const TYPED_LOCATION = "typed";

interface Row {
	id: string;
	platform: string | null;
	display_name: string | null;
	profile_url: string | null;
	external_account_id: string | null;
	ghl_location_id: string | null;
}

const same = (value: string | null | undefined) => (value ?? "").trim().replace(/^@/, "").toLowerCase();

/** Pure: whether a connected account is the one that was typed. A service may give a name and no address: then only an equal name is a match. */
export function isTypedTwin(typed: Pick<TypedAccount, "platform" | "handle">, connected: Pick<Row, "platform" | "display_name" | "profile_url" | "external_account_id">): boolean {
	if (normalizePlatform(connected.platform) !== typed.platform) return false;
	const profile = connected.profile_url ? readTypedAccount(connected.profile_url) : null;
	return [profile?.ok ? profile.handle : null, connected.display_name, connected.external_account_id].some((name) => same(name) !== "" && same(name) === same(typed.handle));
}

async function accountsOf(supabase: SupabaseClient, userId: string): Promise<{ typed: Row[]; connected: Row[] }> {
	const { data, error } = await supabase
		.from("user_social_connections")
		.select("id, platform, display_name, profile_url, external_account_id, ghl_location_id")
		.eq("user_id", userId);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as Row[];
	return { typed: rows.filter((r) => r.ghl_location_id === TYPED_LOCATION), connected: rows.filter((r) => r.ghl_location_id !== TYPED_LOCATION) };
}

/** Keeps the accounts; one the person has already, typed or connected, is left as it is. */
export async function saveTypedAccounts(supabase: SupabaseClient, userId: string, accounts: readonly TypedAccount[]): Promise<void> {
	const { connected } = await accountsOf(supabase, userId);
	const now = new Date().toISOString();
	const rows = new Map<string, Record<string, unknown>>();
	for (const account of accounts) {
		if (connected.some((c) => isTypedTwin(account, c))) continue;
		const id = `${TYPED_LOCATION}:${account.handle.toLowerCase()}`;
		rows.set(`${account.platform} ${id}`, {
			user_id: userId,
			platform: account.platform,
			ghl_account_id: id,
			ghl_location_id: TYPED_LOCATION,
			origin_id: TYPED_LOCATION,
			display_name: account.handle,
			account_type: "account",
			profile_url: account.profileUrl,
			publisher: NO_PUBLISHER,
			external_account_id: account.handle,
			hosting: "own",
			updated_at: now,
		});
	}
	if (rows.size === 0) return;
	const { error } = await supabase.from("user_social_connections").upsert([...rows.values()], { onConflict: "user_id,platform,ghl_account_id,origin_id" });
	if (error) throw new Error(error.message);
}

/** The person's pipelines that hold a typed account hold the connected one from now on, with the settings they had. */
async function moveCards(supabase: SupabaseClient, userId: string, to: ReadonlyMap<string, string>): Promise<void> {
	const { data, error } = await supabase.from("pipeline_configs").select("id, generation_settings").eq("user_id", userId);
	if (error) throw new Error(error.message);
	for (const { id, generation_settings: settings } of (data ?? []) as Array<{ id: string; generation_settings: Record<string, unknown> | null }>) {
		const next: Record<string, unknown> = {};
		for (const key of ["publishingProfiles", "defaultPublishingProfiles"]) {
			const cards = settings?.[key];
			if (!Array.isArray(cards) || !cards.some((c) => to.has(c?.accountId))) continue;
			const has = new Set(cards.map((c) => c?.accountId));
			// One that is on the pipeline already keeps its own card.
			next[key] = cards.flatMap((c) => {
				const connected = to.get(c?.accountId);
				return !connected ? [c] : has.has(connected) ? [] : [{ ...c, accountId: connected }];
			});
		}
		if (Object.keys(next).length === 0) continue;
		const { error: unsaved } = await supabase.from("pipeline_configs").update({ generation_settings: { ...settings, ...next } }).eq("id", id);
		if (unsaved) throw new Error(unsaved.message);
	}
}

/** After accounts were connected: the typed copies of them go. Never throws, since the connecting itself worked. */
export async function dropTypedTwins(supabase: SupabaseClient, userId: string): Promise<void> {
	try {
		const { typed, connected } = await accountsOf(supabase, userId);
		const twins = new Map(
			typed.flatMap((t) => {
				const twin = connected.find((c) => isTypedTwin({ platform: t.platform ?? "", handle: t.external_account_id ?? "" }, c));
				return twin ? [[t.id, twin.id] as const] : [];
			}),
		);
		if (twins.size === 0) return;
		await moveCards(supabase, userId, twins);
		await supabase.from("user_social_connections").delete().in("id", [...twins.keys()]).eq("user_id", userId);
	} catch (err) {
		console.warn("[typed-accounts] clean-up skipped", err instanceof Error ? err.message : err);
	}
}
