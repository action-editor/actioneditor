import type { SupabaseClient } from "@supabase/supabase-js";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";

function ratioOf(edit: unknown): string | null {
	if (!edit || typeof edit !== "object") return null;
	const size = (edit as { output?: { size?: { width?: number; height?: number } } }).output?.size;
	const w = Number(size?.width);
	const h = Number(size?.height);
	if (!w || !h) return null;
	if (h > w * 1.2) return "9:16";
	if (w > h * 1.2) return "16:9";
	return "1:1";
}

/** Fill empty templatesByRatio from the owner's latest pipeline or builtins. */
export async function seedPipelineTemplates(
	supabase: SupabaseClient,
	ownerId: string,
	config: BulkGenerateConfig,
): Promise<BulkGenerateConfig> {
	const groups = config.groups ?? [];
	const needs = groups.some(
		(g) => g.kind !== "folder" && !Object.values(g.templatesByRatio ?? {}).some((id) => !!id?.trim()),
	);
	if (!needs) return config;

	let inherited: Record<string, string> = {};
	const { data: pipes } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("user_id", ownerId)
		.order("updated_at", { ascending: false })
		.limit(8);
	for (const row of pipes ?? []) {
		const bulk = (row.generation_settings as { bulkGenerate?: BulkGenerateConfig } | null)?.bulkGenerate;
		for (const g of bulk?.groups ?? []) {
			const slots = g.templatesByRatio ?? {};
			if (Object.values(slots).some((id) => !!id?.trim())) {
				inherited = { ...slots };
				break;
			}
		}
		if (Object.keys(inherited).length) break;
	}

	if (!Object.keys(inherited).length) {
		const { data: builtins } = await supabase
			.from("shotstack_templates")
			.select("id, edit")
			.eq("is_builtin", true)
			.limit(24);
		for (const t of builtins ?? []) {
			const ratio = ratioOf(t.edit);
			if (ratio && !inherited[ratio]) inherited[ratio] = t.id as string;
		}
	}
	if (!Object.keys(inherited).length) return config;

	return {
		...config,
		groups: groups.map((g) => {
			if (g.kind === "folder") return g;
			const filled = Object.values(g.templatesByRatio ?? {}).some((id) => !!id?.trim());
			if (filled) return g;
			return { ...g, templatesByRatio: { ...inherited } };
		}),
	};
}
