import type { SupabaseService } from "@/lib/mcp/types";
import { KIND_DEFS } from "./catalog";
import type { ComponentRatio, KindDef } from "./types";

export interface ComponentKindRow {
	slug: string;
	name: string;
	description: string;
	role: string;
	slots: KindDef["slots"];
	background: KindDef["background"];
	motion: KindDef["motion"];
	tags: string[];
	sort_order: number;
	is_builtin: boolean;
}

export interface ComponentRow {
	id: string;
	kind_slug: string;
	ratio: string;
	width: number;
	height: number;
	zones: Record<string, unknown>;
	edit: Record<string, unknown> | null;
	duration_seconds: number;
	thumbnail_url: string | null;
	is_builtin: boolean;
	user_id: string | null;
}

export async function listKinds(
	supabase: SupabaseService,
): Promise<ComponentKindRow[]> {
	const { data, error } = await supabase
		.from("template_component_kinds")
		.select("*")
		.order("sort_order", { ascending: true });
	if (error) throw new Error(error.message);
	if (data && data.length > 0) return data as ComponentKindRow[];
	return KIND_DEFS.map((k) => ({
		slug: k.slug,
		name: k.name,
		description: k.description,
		role: k.role,
		slots: k.slots,
		background: k.background,
		motion: k.motion,
		tags: k.tags,
		sort_order: k.sortOrder,
		is_builtin: k.isBuiltin,
	}));
}

export async function listComponents(
	supabase: SupabaseService,
	opts: { ratio?: string; role?: string; userId?: string },
): Promise<Array<ComponentRow & { kind?: ComponentKindRow }>> {
	const kinds = await listKinds(supabase);
	const kindBy = new Map(kinds.map((k) => [k.slug, k]));
	let q = supabase.from("template_components").select("*");
	if (opts.ratio) q = q.eq("ratio", opts.ratio);
	const { data, error } = await q;
	if (error) throw new Error(error.message);
	let rows = (data ?? []) as ComponentRow[];
	if (opts.userId) {
		rows = rows.filter((r) => r.is_builtin || r.user_id === opts.userId);
	} else {
		rows = rows.filter((r) => r.is_builtin);
	}
	return rows
		.filter((r) => !opts.role || kindBy.get(r.kind_slug)?.role === opts.role)
		.map((r) => ({ ...r, kind: kindBy.get(r.kind_slug) }));
}

export async function getComponent(
	supabase: SupabaseService,
	id: string,
	userId?: string,
): Promise<(ComponentRow & { kind?: ComponentKindRow }) | null> {
	const { data, error } = await supabase
		.from("template_components")
		.select("*")
		.eq("id", id)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	const row = data as ComponentRow;
	if (!row.is_builtin && row.user_id !== userId) return null;
	const kinds = await listKinds(supabase);
	return { ...row, kind: kinds.find((k) => k.slug === row.kind_slug) };
}

export async function upsertUserComponent(
	supabase: SupabaseService,
	userId: string,
	body: {
		kindSlug: string;
		ratio: ComponentRatio;
		width: number;
		height: number;
		zones: Record<string, unknown>;
		edit?: Record<string, unknown> | null;
		durationSeconds?: number;
	},
): Promise<ComponentRow> {
	const now = new Date().toISOString();
	const payload = {
		kind_slug: body.kindSlug,
		ratio: body.ratio,
		width: body.width,
		height: body.height,
		zones: body.zones,
		edit: body.edit ?? null,
		duration_seconds: body.durationSeconds ?? 5,
		is_builtin: false,
		user_id: userId,
		updated_at: now,
	};
	const { data: existing } = await supabase
		.from("template_components")
		.select("id")
		.eq("user_id", userId)
		.eq("kind_slug", body.kindSlug)
		.eq("ratio", body.ratio)
		.maybeSingle();
	const { data, error } = existing
		? await supabase
				.from("template_components")
				.update(payload)
				.eq("id", existing.id)
				.select("*")
				.single()
		: await supabase
				.from("template_components")
				.insert(payload)
				.select("*")
				.single();
	if (error || !data)
		throw new Error(error?.message ?? "Failed to save component");
	return data as ComponentRow;
}

export function compactKind(k: ComponentKindRow | KindDef) {
	const slug = "slug" in k ? k.slug : (k as KindDef).slug;
	const motion = "motion" in k ? k.motion : (k as KindDef).motion;
	return {
		slug,
		name: k.name,
		description: k.description,
		role: "role" in k ? k.role : (k as KindDef).role,
		slots: k.slots,
		motionDefaults: motion.defaults,
		motionOptions: motion.options,
	};
}
