/**
 * Choices for the dynamic fields and filters in HighLevel's workflow builder
 * (templates, pipelines, accounts, …), read as the location's account through
 * the same list tools an agent uses. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { invokeToolForUser } from "@/lib/mcp/invoke-core";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { Choice, OptionsSource } from "./catalog";
import { accountForAction, loadLocationAccounts, sharedLocationAllowed } from "./store";

const SOURCES: readonly OptionsSource[] = ["templates", "pipelines", "social_accounts", "feeds", "voices", "folders", "saved_calls"];

export function isOptionsSource(v: string): v is OptionsSource {
	return (SOURCES as readonly string[]).includes(v);
}

function rows(result: unknown, ...keys: string[]): Array<Record<string, unknown>> {
	if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
	if (!result || typeof result !== "object") return [];
	for (const k of keys) {
		const v = (result as Record<string, unknown>)[k];
		if (Array.isArray(v)) return v as Array<Record<string, unknown>>;
	}
	return [];
}

function choice(label: unknown, value: unknown): Choice | null {
	const v = typeof value === "string" || typeof value === "number" ? String(value) : "";
	if (!v) return null;
	return { label: typeof label === "string" && label.trim() ? label : v, value: v };
}

async function viaTool(userId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
	const out = await invokeToolForUser(userId, { tool, args });
	return out.status === 200 ? out.body.result : null;
}

/** The choices one source offers an account. */
export async function listChoices(supabase: SupabaseClient, userId: string, source: OptionsSource): Promise<Choice[]> {
	let list: Array<Choice | null> = [];
	switch (source) {
		case "templates":
			list = rows(await viaTool(userId, "template_list", { limit: 200 }), "templates", "items").map((t) => choice(t.name, t.id));
			break;
		case "pipelines":
			list = rows(await viaTool(userId, "pipeline_list", { limit: 100 }), "pipelines", "items").map((p) => choice(p.name, p.id));
			break;
		case "social_accounts":
			list = rows(await viaTool(userId, "social_accounts_list", {}), "accounts", "items").map((a) =>
				choice(`${a.display_name ?? a.name ?? a.id}${a.platform ? ` (${a.platform})` : ""}`, a.id),
			);
			break;
		case "voices":
			list = rows(await viaTool(userId, "ai_list_voices", {}), "voices", "items").map((v) => choice(v.name ?? v.label, v.id));
			break;
		case "folders":
			list = rows(await viaTool(userId, "folder_browse", { provider: "project", limit: 200 }), "folders").map((f) => choice(f.name, f.id));
			break;
		case "saved_calls":
			list = rows(await viaTool(userId, "scheduled_call", { op: "list" }), "calls", "waiting", "items").map((c) =>
				choice(`${c.tool ?? "call"}${c.scheduledFor ? ` · ${c.scheduledFor}` : ""}`, c.id ?? c.scheduledId),
			);
			break;
		case "feeds": {
			const { data } = await supabase.from("pipeline_rss_feeds").select("id, title, url").eq("user_id", userId).limit(200);
			list = ((data ?? []) as Array<{ id: string; title: string | null; url: string }>).map((f) => choice(f.title ?? f.url, f.id));
			break;
		}
	}
	return list.filter((c): c is Choice => c !== null);
}

/** One options request from HighLevel, already authenticated by its secret header. */
export async function handleOptionsRequest(
	source: string,
	locationId: string | null,
	contactId: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (!isOptionsSource(source)) return { status: 404, body: { error: `No options for ${source}.` } };
	if (!locationId) return { status: 400, body: { error: "locationId is required." } };
	const supabase = getServiceSupabase();
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location || (location.shared && !sharedLocationAllowed())) return { status: 200, body: { options: [] } };
	const userId = await accountForAction(supabase, location, contactId);
	if (!userId) return { status: 200, body: { options: [] } };
	const options = await listChoices(supabase, userId, source);
	return { status: 200, body: { options } };
}
