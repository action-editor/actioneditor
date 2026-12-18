import { createMergeImport } from "@/lib/bulk-generate/merge-imports";
import { newTemplateGroupId } from "@/lib/bulk-generate/template-groups";
import { emptyTemplateGroup, type TemplateGroup } from "@/lib/bulk-generate/types";

/** One group, one template per ratio, one filled row. Auto-update stays off. */
export function buildImageTemplateGroup(opts: {
	name: string;
	id?: string;
	templatesByRatio: Record<string, string>;
	values: Record<string, string>;
}): TemplateGroup {
	const data = { rows: [{ id: "row-1", values: opts.values }] };
	const ratios = Object.keys(opts.templatesByRatio);
	return emptyTemplateGroup({
		id: opts.id ?? newTemplateGroupId(),
		name: opts.name.trim() || "From image",
		templatesByRatio: { ...opts.templatesByRatio },
		mergeData: data,
		mergeImports: [
			createMergeImport({
				label: "From image",
				selected: true,
				data,
			}),
		],
		ratioSync: Object.fromEntries(ratios.map((id) => [id, { autoUpdate: false }])),
	});
}
