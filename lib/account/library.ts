import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Each account has one media library. Its id is `users.library_id`: for an
 * account that existed before projects were removed it is the id of its old
 * default project, so the stored paths `${owner}/${libraryId}/…` and the rows
 * in `library_items` / `library_folders` (whose `library_id`
 * column holds the library id) stay where they are. An account with no
 * library yet gets a fresh id on first use.
 */
export async function ensureAccountLibraryId(
	supabase: SupabaseClient,
	userId: string,
): Promise<string> {
	if (!userId) throw new Error("ensureAccountLibraryId: userId is required");

	const read = async (): Promise<string | null> => {
		const { data, error } = await supabase
			.from("users")
			.select("library_id")
			.eq("id", userId)
			.single();
		if (error) throw new Error(`ensureAccountLibraryId: ${error.message}`);
		return (data?.library_id as string | null | undefined) ?? null;
	};

	const current = await read();
	if (current) return current;

	// Set only while still empty, then read back: two requests racing here
	// agree on whichever id landed first.
	const { error: setErr } = await supabase
		.from("users")
		.update({ library_id: crypto.randomUUID(), updated_at: new Date().toISOString() })
		.eq("id", userId)
		.is("library_id", null);
	if (setErr) throw new Error(`ensureAccountLibraryId: ${setErr.message}`);

	const created = await read();
	if (!created) throw new Error("ensureAccountLibraryId: the library id was not saved");
	return created;
}

/** The account's library id, or null when it has never used one. Never creates. */
export async function readAccountLibraryId(
	supabase: SupabaseClient,
	userId: string,
): Promise<string | null> {
	if (!userId) return null;
	const { data } = await supabase
		.from("users")
		.select("library_id")
		.eq("id", userId)
		.maybeSingle();
	return (data?.library_id as string | null | undefined) ?? null;
}

/** Whether `libraryId` is this account's own library. */
export async function ownsLibrary(
	supabase: SupabaseClient,
	userId: string,
	libraryId: string,
): Promise<boolean> {
	if (!userId || !libraryId) return false;
	return (await readAccountLibraryId(supabase, userId)) === libraryId;
}

/**
 * Where a caller's file lands: always the caller's own library, whatever
 * project id an older client or link still sends. A folder id is kept only
 * when it is a folder of that library.
 */
export async function resolveLibraryTarget(
	supabase: SupabaseClient,
	userId: string,
	folderId?: string | null,
): Promise<{ libraryId: string; folderId: string | null }> {
	const libraryId = await ensureAccountLibraryId(supabase, userId);
	const wanted = typeof folderId === "string" ? folderId.trim() : "";
	if (!wanted) return { libraryId, folderId: null };
	const { data } = await supabase
		.from("library_folders")
		.select("id")
		.eq("id", wanted)
		.eq("library_id", libraryId)
		.maybeSingle();
	return { libraryId, folderId: (data?.id as string | undefined) ?? null };
}
