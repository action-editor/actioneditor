import type { SupabaseService } from "@/lib/mcp/types";
import { prototypeEdit } from "./build-edit";
import { allBuiltinVariants, KIND_DEFS } from "./catalog";

export async function seedTemplateComponents(
	supabase: SupabaseService,
): Promise<{
	kinds: number;
	variants: number;
}> {
	const now = new Date().toISOString();
	for (const kind of KIND_DEFS) {
		const { error } = await supabase.from("template_component_kinds").upsert(
			{
				slug: kind.slug,
				name: kind.name,
				description: kind.description,
				role: kind.role,
				slots: kind.slots,
				background: kind.background,
				motion: kind.motion,
				tags: kind.tags,
				sort_order: kind.sortOrder,
				is_builtin: true,
				updated_at: now,
			},
			{ onConflict: "slug" },
		);
		if (error) throw new Error(`kind ${kind.slug}: ${error.message}`);
	}

	const variants = allBuiltinVariants();
	for (const v of variants) {
		const kind = KIND_DEFS.find((k) => k.slug === v.kindSlug);
		const edit =
			kind?.role === "expander" ? null : prototypeEdit(v.kindSlug, v.ratio);
		const payload = {
			kind_slug: v.kindSlug,
			ratio: v.ratio,
			width: v.width,
			height: v.height,
			zones: v.zones,
			edit,
			duration_seconds: v.durationSeconds,
			is_builtin: true,
			user_id: null,
			updated_at: now,
		};
		const { data: existing } = await supabase
			.from("template_components")
			.select("id")
			.eq("kind_slug", v.kindSlug)
			.eq("ratio", v.ratio)
			.eq("is_builtin", true)
			.maybeSingle();
		const { error } = existing
			? await supabase
					.from("template_components")
					.update(payload)
					.eq("id", existing.id)
			: await supabase.from("template_components").insert(payload);
		if (error)
			throw new Error(`variant ${v.kindSlug} ${v.ratio}: ${error.message}`);
	}

	return { kinds: KIND_DEFS.length, variants: variants.length };
}
