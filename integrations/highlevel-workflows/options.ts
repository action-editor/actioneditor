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
import { actionDef, type Choice, type OptionsSource, triggerDef } from "./catalog";
import { inSiteName } from "./modules";
import { PAID_CHOICE, type PaidOffers } from "./paid";
import { paidChoicesAt } from "./paid-run";
import { loadPayer } from "./policy";
import { accountForAction, loadLocationAccounts, workflowsOnAt } from "./store";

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

/** What a list offers when it could not be read: of the connections the safe default, which is no paid run. */
function unread(source: OptionsSource): Choice[] {
	if (source === "save_to") return [HIGHLEVEL_SAVE_CHOICE];
	return BACKEND_SOURCES.includes(source) ? [AUTO_CHOICE] : [];
}

/** Each thing once, however many lists need it. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
	let made: Promise<T> | undefined;
	return () => {
		made ??= read();
		return made;
	};
}

/** The lists of one location. Null: this site is not installed there, or may not be used there. `action`: the step they are for, when that is known. */
async function listsAt(locationId: string, contactId: string | null, action?: string): Promise<{ account: () => Promise<string | null>; list: (source: OptionsSource) => Promise<Choice[]> } | null> {
	const supabase = getServiceSupabase();
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!workflowsOnAt(location)) return null;
	const account = once(() => accountForAction(supabase, location, contactId));
	// The location's connections, whoever its account is.
	const connected = once(async () => {
		const [all, payer] = await Promise.all([loadBackendRows(supabase, location.companyId, locationId), loadPayer(supabase, location.companyId, locationId)]);
		return payerRows(all, payer.effective);
	});
	const paid = once(async () => paidChoicesAt(supabase, location.companyId, locationId, await connected(), action).catch(() => null));
	const list = async (source: OptionsSource): Promise<Choice[]> => {
		if (BACKEND_SOURCES.includes(source)) {
			try {
				return backendChoices(source as BackendSource, await connected(), source === "save_to" ? null : await paid());
			} catch {
				return unread(source);
			}
		}
		const userId = await account();
		return userId ? listChoices(supabase, userId, source as Exclude<OptionsSource, BackendSource>) : [];
	};
	return { account, list };
}

/** One list, asked for by its source. The call is already authenticated by its secret header. */
export async function handleOptionsRequest(
	source: string,
	locationId: string | null,
	contactId: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (!isOptionsSource(source)) return { status: 404, body: { error: `No options for ${source}.` } };
	if (!locationId) return { status: 400, body: { error: "locationId is required." } };
	const at = await listsAt(locationId, contactId);
	return { status: 200, body: { options: at ? await at.list(source) : [] } };
}

/** What stands in a list with nothing in it: HighLevel wants at least one choice in each. */
const noChoice = (site = siteName()): Choice & { disabled: true } => ({ label: `Nothing found in ${site}`, value: "none", disabled: true });

/**
 * What HighLevel's one "Dynamic" field of a step, or filter of a trigger, shows at the location that asks: each list of
 * the entry as a field with the choices in it. The shapes are HighLevel's: `inputs` in sections for a step, `filters`
 * for a trigger. A list that cannot be read is empty, and the others are shown.
 */
export async function handleDynamicRequest(
	kind: "action" | "trigger",
	key: string,
	locationId: string | null,
	contactId: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const step = kind === "action" ? actionDef(key) : null;
	const trigger = kind === "trigger" ? triggerDef(key) : null;
	if (!step && !trigger) return { status: 404, body: { error: `No ${kind} ${key}.` } };
	if (!locationId) return { status: 400, body: { error: "extras.locationId is required." } };
	const at = await listsAt(locationId, contactId, step?.key);
	const choices = async (source: OptionsSource): Promise<Choice[]> => {
		try {
			return at ? await at.list(source) : unread(source);
		} catch (e) {
			console.warn(`[highlevel-workflows] list ${source} not read:`, e instanceof Error ? e.message : e);
			return unread(source);
		}
	};
	if (trigger) {
		const filters = await Promise.all(
			trigger.filters.flatMap((f) => (f.dynamic ? [choices(f.dynamic).then((options) => ({ field: f.field, title: f.title, fieldType: "select", required: false, options }))] : [])),
		);
		return { status: 200, body: { filters: filters.filter((f) => f.options.length > 0) } };
	}
	const section = async (title: string, where: boolean) => ({
		section: title,
		fields: await Promise.all(
			(step?.fields ?? []).flatMap((f) => {
				if (!f.dynamic || BACKEND_SOURCES.includes(f.dynamic) !== where) return [];
				const shown = { field: f.key, title: f.label, fieldType: f.type === "dynamic-multi" ? "multiselect" : "select", required: !!f.required, ...(f.help ? { helpText: inSiteName(f.help) } : {}) };
				return [choices(f.dynamic).then((options) => ({ ...shown, options: options.length > 0 ? options : [noChoice()] }))];
			}),
		),
	});
	const account = at && (await at.account().catch(() => null));
	const inputs = await Promise.all([
		section(account ? `From your ${siteName()} account` : `Open ${siteName()} in this location once, so that its lists can be read`, false),
		section("Where it runs", true),
	]);
	return { status: 200, body: { inputs: inputs.filter((s) => s.fields.length > 0) } };
}
