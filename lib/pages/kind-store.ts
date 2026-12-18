/**
 * The owner's settings for each kind of page (table `page_kinds`).
 * Server only. Rules and checks are
 * in lib/pages/kind-settings.ts; this reads and writes them.
 */

import { isAppAdmin } from "@/lib/auth/admin";
import { heldProductIds } from "@/lib/access/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { type KindSettings, defaultKindSettings, kindIsEditable, sanitizeKindSettings, storedKindSettings } from "./kind-settings";
import { PAGE_KINDS, type PageKind } from "./kinds";
import type { SectionDef } from "./sections";
import { PageInputError } from "./types";

/** How long one server keeps a kind's settings. Saving clears it at once on the server that saved. */
const CACHE_MS = 30_000;

const cache = new Map<string, { at: number; settings: KindSettings; saved: boolean; updatedAt: string | null }>();

let warned = false;

function kindById(id: string): PageKind {
	const kind = PAGE_KINDS.find((k) => k.id === id);
	if (!kind || !kindIsEditable(id)) throw new PageInputError("Unknown kind of page.");
	return kind;
}

async function read(kind: PageKind): Promise<{ settings: KindSettings; saved: boolean; updatedAt: string | null }> {
	const hit = cache.get(kind.id);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit;
	let entry = { settings: defaultKindSettings(kind), saved: false, updatedAt: null as string | null };
	try {
		const { data, error } = await getServiceSupabase().from("page_kinds").select("layout, permissions, updated_at").eq("id", kind.id).maybeSingle();
		if (error) throw new Error(error.message);
		const row = data as { layout: unknown; permissions: unknown; updated_at: string } | null;
		if (row) entry = { settings: storedKindSettings(kind, row), saved: true, updatedAt: row.updated_at };
	} catch (e) {
		// No table yet (Update database not run), or the database is down: the defaults, which is how stage 2 behaved.
		if (!warned) console.warn("[pages] page kinds not read; using the defaults:", e instanceof Error ? e.message : e);
		warned = true;
	}
	cache.set(kind.id, { at: Date.now(), ...entry });
	return entry;
}

/** The kind's settings: the owner's, or its defaults. Never throws. */
export async function kindSettings(kind: PageKind): Promise<KindSettings> {
	return (await read(kind)).settings;
}

export interface CreateCheck {
	ok: boolean;
	/** When not ok: the products that would let them, by name. */
	needs: string[];
}

/**
 * Whether this member may make (and keep editing) a page of the kind. The
 * site's owners always may. A member who no longer holds a needed product
 * keeps their page as it is but cannot change it.
 */
export async function mayCreate(settings: KindSettings, userId: string, email: string | null): Promise<CreateCheck> {
	const p = settings.permissions;
	if (p.create === "signed-in" || p.create === "anyone" || isAppAdmin({ email })) return { ok: true, needs: [] };
	let held: string[] = [];
	try {
		held = await heldProductIds(userId);
	} catch (e) {
		console.warn("[pages] could not read what this account holds:", e instanceof Error ? e.message : e);
	}
	if (p.products.some((id) => held.includes(id))) return { ok: true, needs: [] };
	return { ok: false, needs: await productNames(p.products) };
}

async function productNames(ids: string[]): Promise<string[]> {
	if (ids.length === 0) return [];
	const { data } = await getServiceSupabase().from("access_products").select("id, name").in("id", ids);
	return ((data ?? []) as { id: string; name: string }[]).map((r) => r.name).filter(Boolean);
}

export interface AdminKind {
	id: string;
	name: string;
	/** Every block type the kind can hold. */
	blockTypes: string[];
	maxBlocks: number;
	/** A page drawn by its own code: its sections, which the owner orders and hides (stage 5). */
	sections: SectionDef[] | null;
	settings: KindSettings;
	defaults: KindSettings;
	/** The owner saved settings (false: the defaults). */
	saved: boolean;
	updatedAt: string | null;
}

/** /admin → Pages → Page kinds: each kind the owner can change, and this site's products to choose from. */
export async function adminKinds(): Promise<{ kinds: AdminKind[]; products: { id: string; name: string; onSale: boolean }[] }> {
	const kinds: AdminKind[] = [];
	for (const kind of PAGE_KINDS.filter((k) => kindIsEditable(k.id))) {
		cache.delete(kind.id);
		const entry = await read(kind);
		kinds.push({
			id: kind.id,
			name: kind.name,
			blockTypes: [...kind.blockTypes],
			maxBlocks: kind.maxBlocks,
			sections: kind.sections ? [...kind.sections] : null,
			settings: entry.settings,
			defaults: defaultKindSettings(kind),
			saved: entry.saved,
			updatedAt: entry.updatedAt,
		});
	}
	const { data, error } = await getServiceSupabase().from("access_products").select("id, name, on_sale, position").order("position");
	const products = error ? [] : ((data ?? []) as { id: string; name: string; on_sale: boolean }[]).map((r) => ({ id: r.id, name: r.name, onSale: r.on_sale === true }));
	return { kinds, products };
}

/** Saves the owner's settings for a kind. Throws PageInputError for settings it cannot keep. */
export async function saveKindSettings(id: unknown, raw: unknown, userId: string): Promise<KindSettings> {
	const kind = kindById(typeof id === "string" ? id : "");
	const settings = sanitizeKindSettings(kind, raw);
	const { error } = await getServiceSupabase()
		.from("page_kinds")
		.upsert(
			{ id: kind.id, layout: settings.layout, permissions: settings.permissions, updated_by: userId, updated_at: new Date().toISOString(), origin: "local", shared_from: null },
			{ onConflict: "id" },
		);
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(kind.id);
	return settings;
}

/** Whether the owner changed a kind themselves: false for the defaults and for settings taken from a shared item. */
export async function kindChangedLocally(id: string): Promise<boolean> {
	const { data, error } = await getServiceSupabase().from("page_kinds").select("origin").eq("id", id).maybeSingle();
	if (error) throw new Error(tableMessage(error.message));
	const row = data as { origin?: string } | null;
	return row !== null && row.origin !== "shared";
}

/** Writes a shared item's settings as the kind's (lib/pages/shared-feed.ts). The settings were checked already. */
export async function applySharedKindSettings(id: string, settings: KindSettings, source: string, userId: string | null): Promise<void> {
	const kind = kindById(id);
	const checked = sanitizeKindSettings(kind, settings);
	const { error } = await getServiceSupabase()
		.from("page_kinds")
		.upsert(
			{
				id: kind.id,
				layout: checked.layout,
				permissions: checked.permissions,
				updated_by: userId,
				updated_at: new Date().toISOString(),
				origin: "shared",
				shared_from: source.slice(0, 260),
			},
			{ onConflict: "id" },
		);
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(kind.id);
}

/** The kinds the owner saved, as stored: what this install shares. */
export async function savedKindRows(): Promise<{ id: string; settings: KindSettings; updatedAt: string }[]> {
	const { data, error } = await getServiceSupabase().from("page_kinds").select("id, layout, permissions, updated_at");
	if (error) throw new Error(tableMessage(error.message));
	const out: { id: string; settings: KindSettings; updatedAt: string }[] = [];
	for (const row of (data ?? []) as { id: string; layout: unknown; permissions: unknown; updated_at: string }[]) {
		const kind = PAGE_KINDS.find((k) => k.id === row.id);
		if (!kind || !kindIsEditable(kind.id)) continue;
		out.push({ id: kind.id, settings: storedKindSettings(kind, row), updatedAt: row.updated_at });
	}
	return out;
}

/** Back to the kind's defaults. */
export async function resetKindSettings(id: unknown): Promise<void> {
	const kind = kindById(typeof id === "string" ? id : "");
	const { error } = await getServiceSupabase().from("page_kinds").delete().eq("id", kind.id);
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(kind.id);
}

function tableMessage(message: string): string {
	return /page_kinds/.test(message) && /does not exist|schema cache|relation/i.test(message)
		? "This site's database has no page kinds table yet. Run Update database in /admin → Database, then try again."
		: message;
}
