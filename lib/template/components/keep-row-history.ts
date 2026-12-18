import type { SupabaseClient } from "@supabase/supabase-js";
import { mergeHistoryOverRow, withEditHistoryJson } from "@/packages/actioneditor-editor/stores/history-persistence";

/**
 * A rebuilt edit about to replace a template row's edit, carrying the undo
 * steps saved in that row. Compose and adapt-ratio write a whole new edit over
 * an existing per-ratio template without going through the save route, whose
 * merge is what keeps a row's history; without this the row's steps were
 * dropped. The rebuilt edit has no history of its own, so every step in the
 * row is kept as a record (superseded: on no undo stack, carried by later
 * saves). A row that cannot be read is written as before.
 */
export async function withRowHistoryKept<T extends Record<string, unknown>>(
	supabase: SupabaseClient,
	templateId: string,
	edit: T,
): Promise<T> {
	try {
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("row_merge:edit->merge")
			.eq("id", templateId)
			.maybeSingle();
		if (error || !data) return edit;
		const merged = mergeHistoryOverRow({
			outgoing: edit,
			row: { merge: (data as { row_merge?: unknown }).row_merge },
			base: null,
			versionChecked: false,
		});
		return merged ? withEditHistoryJson(edit, merged.json) : edit;
	} catch (err) {
		console.warn("[template-history] could not read the row's history; writing without it", templateId, err);
		return edit;
	}
}
