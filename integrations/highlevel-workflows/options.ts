/**
 * Choices for the dynamic fields and filters in HighLevel's workflow builder
 * (templates, pipelines, accounts, …), read as the location's account through
 * the same list tools an agent uses. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { invokeToolForUser } from "@/lib/mcp/invoke-core";
import { siteName } from "@/lib/site/name";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadBackendRows } from "./backend-store";
import { type BackendRow, choiceLabel, choicesFor, choiceValue, OWN_MODELS_CHOICE, payerRows } from "./backends";
import type { Choice, OptionsSource } from "./catalog";
import { PAID_CHOICE, type PaidOffers } from "./paid";
import { paidChoicesAt } from "./paid-run";
import { loadPayer } from "./policy";
import { accountForAction, loadLocationAccounts, sharedLocationAllowed } from "./store";

const SOURCES: readonly OptionsSource[] = ["templates", "pipelines", "social_accounts", "feeds", "voices", "folders", "saved_calls", "ai_keys", "run_on", "save_to"];

/** The sources that list the location's and its agency's connections, not anything of an account's. */
type BackendSource = "ai_keys" | "run_on" | "save_to";
const BACKEND_SOURCES: readonly string[] = ["ai_keys", "run_on", "save_to"];

/** What a step's field offers when it is left alone. */
export const AUTO_CHOICE: Choice = { label: "Automatic (this location's own, else the agency's)", value: "auto" };
/** The AI key field's, where a machine can write too (backends.ts keyWrites). */
export const AUTO_KEY_CHOICE: Choice = { label: "Automatic (this location's own key, else the agency's, else no key)", value: "auto" };
export const NO_KEY_CHOICE: Choice = { label: "No AI key (open models on the machine it runs on)", value: OWN_MODELS_CHOICE };
export const HIGHLEVEL_SAVE_CHOICE: Choice = { label: "This location's HighLevel media library", value: "highlevel" };
/** This site's own machines and AI (paid.ts). Without the price: anyone who edits a workflow reads this list. */
const paidChoice = (source: Exclude<BackendSource, "save_to">, site = siteName()): Choice => ({
	label: source === "run_on" ? `${site}'s machines (paid)` : `${site}'s AI (paid; captions and clip ideas also need ${site}'s machines under Where it runs)`,
	value: PAID_CHOICE,
});

/**
 * The choices of a backend field, from the rows the location may use (after payerRows): Automatic
 * first, then each connection by whose it is, then no key at all where there is a machine whose models
 * write (theirs, or this site's unless an AI account writes there), then a paid run when this location
 * may choose one. A location whose agency bills the sub-account never sees the agency's. Pure.
 */
export function backendChoices(source: BackendSource, rows: readonly BackendRow[], paid: Pick<PaidOffers, "machine" | "ai" | "own"> | null = null): Choice[] {
	if (source === "save_to") {
		const buckets = choicesFor("machine", rows)
			.filter((c) => c.provider === "huggingface")
			.map((c) => ({ label: choiceLabel(c, "bucket"), value: choiceValue(c) }));
		return [HIGHLEVEL_SAVE_CHOICE, ...buckets];
	}
	const what = source === "ai_keys" ? "key" : "machine";
	const own = choicesFor(what, rows).map((c) => ({ label: choiceLabel(c, what), value: choiceValue(c) }));
	const machineWrites = what === "key" && ((paid?.own.length ?? 0) > 0 || choicesFor("machine", rows).length > 0);
	return [
		machineWrites ? AUTO_KEY_CHOICE : AUTO_CHOICE,
		...own,
		...(machineWrites ? [NO_KEY_CHOICE] : []),
		...(paid?.[what === "key" ? "ai" : "machine"] ? [paidChoice(source)] : []),
	];
}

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
export async function listChoices(supabase: SupabaseClient, userId: string, source: Exclude<OptionsSource, BackendSource>): Promise<Choice[]> {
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
	if (BACKEND_SOURCES.includes(source)) {
		// The location's connections, whoever its account is. Unread, only the safe default is offered.
		const fallback = source === "save_to" ? [HIGHLEVEL_SAVE_CHOICE] : [AUTO_CHOICE];
		try {
			const [all, payer] = await Promise.all([loadBackendRows(supabase, location.companyId, locationId), loadPayer(supabase, location.companyId, locationId)]);
			const rows = payerRows(all, payer.effective);
			const paid = source === "save_to" ? null : await paidChoicesAt(supabase, location.companyId, locationId, rows).catch(() => null);
			return { status: 200, body: { options: backendChoices(source as BackendSource, rows, paid) } };
		} catch {
			return { status: 200, body: { options: fallback } };
		}
	}
	const userId = await accountForAction(supabase, location, contactId);
	if (!userId) return { status: 200, body: { options: [] } };
	const options = await listChoices(supabase, userId, source as Exclude<OptionsSource, BackendSource>);
	return { status: 200, body: { options } };
}
