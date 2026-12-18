/**
 * Where generated stills land in library_items: the caller's own
 * library. A projectId argument from an older client is ignored.
 */

import { ensureAccountLibraryId } from "@/lib/account/library";
import type { SupabaseService } from "./types";
import { McpToolError } from "./types";

export async function resolveGenerateProjectId(
	supabase: SupabaseService,
	userId: string,
	_args?: Record<string, unknown>,
): Promise<string> {
	return ensureAccountLibraryId(supabase, userId);
}

export async function ensureGeneratedFolder(
	supabase: SupabaseService,
	projectId: string,
	userId: string,
	folderId?: string | null,
): Promise<string | null> {
	if (folderId?.trim()) {
		const { data } = await supabase
			.from("library_folders")
			.select("id")
			.eq("id", folderId.trim())
			.eq("library_id", projectId)
			.maybeSingle();
		if (!data) throw new McpToolError("folderId is not a folder in your library", 400);
		return data.id as string;
	}
	const { data: existing } = await supabase
		.from("library_folders")
		.select("id")
		.eq("library_id", projectId)
		.eq("name", "Generated")
		.is("parent_id", null)
		.maybeSingle();
	if (existing?.id) return existing.id as string;
	const { data: created, error } = await supabase
		.from("library_folders")
		.insert({
			library_id: projectId,
			name: "Generated",
			parent_id: null,
			created_by: userId,
		})
		.select("id")
		.single();
	if (error) throw new McpToolError(error.message, 500);
	return (created?.id as string) ?? null;
}
