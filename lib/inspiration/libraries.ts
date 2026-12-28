import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlanSteer, planIdeasLine, planSteerId } from "@/lib/business/plan";
import { readPlan } from "@/lib/business/plan-store";
import { buildSteerLine, parseSteerChoice, type SteerListItem } from "./clip-steer";
import { generateInviteToken } from "@/lib/auth/invite-token";
import {
	assertInspirationAccess,
	type InspirationMembership,
	type InspirationRole,
} from "@/lib/inspiration/access";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { accountProfileUrl } from "@/lib/following/pulse";
import { classifyFollowedAccount, classifyInspirationEmbed } from "./embed-link";

type Supa = ReturnType<typeof getServiceSupabase>;

export async function createLibrary(
	supabase: Supa,
	opts: { userId: string; name?: string },
) {
	const { data, error } = await supabase
		.from("inspiration_libraries")
		.insert({
			user_id: opts.userId,
			name: (opts.name ?? "Untitled library").trim() || "Untitled library",
		})
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Failed to create library");
	return data;
}

export async function renameLibrary(
	supabase: Supa,
	opts: { libraryId: string; userId: string; name: string },
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "owner");
	const { error } = await supabase
		.from("inspiration_libraries")
		.update({ name: opts.name.trim() || "Untitled library", updated_at: new Date().toISOString() })
		.eq("id", opts.libraryId);
	if (error) throw new Error(error.message);
}

/** The longest purpose or note kept (lib/inspiration/clip-steer.ts caps the line built from them). */
export const LIBRARY_NOTE_CAP = 160;

function cleanNote(raw: string): string {
	return raw.replace(/\s+/g, " ").trim().slice(0, LIBRARY_NOTE_CAP);
}

/** What the list is for. Anyone who can edit the list may write it. */
export async function setLibraryPurpose(
	supabase: Supa,
	opts: { libraryId: string; userId: string; purpose: string },
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "editor");
	const { error } = await supabase
		.from("inspiration_libraries")
		.update({ purpose: cleanNote(opts.purpose), updated_at: new Date().toISOString() })
		.eq("id", opts.libraryId);
	if (error) throw new Error(error.message);
}

/**
 * "What do you like about it?" on a saved video. A person's or profile's notes
 * hold their name, so only a video's can be written here.
 */
export async function setLibraryItemNote(
	supabase: Supa,
	opts: { libraryId: string; userId: string; itemId: string; notes: string },
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "editor");
	const note = cleanNote(opts.notes);
	const { data, error } = await supabase
		.from("inspiration_library_items")
		.update({ notes: note || null })
		.eq("id", opts.itemId)
		.eq("library_id", opts.libraryId)
		.eq("kind", "video")
		.select("id")
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) throw new Error("That video is not in this list.");
}

export async function deleteLibrary(
	supabase: Supa,
	opts: { libraryId: string; userId: string },
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "owner");
	const { error } = await supabase.from("inspiration_libraries").delete().eq("id", opts.libraryId);
	if (error) throw new Error(error.message);
}

export async function addVideoToLibrary(
	supabase: Supa,
	opts: {
		libraryId: string;
		userId: string;
		url?: string;
		viralReferenceId?: string | null;
		notes?: string | null;
	},
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "editor");
	let canonical_url: string | null = null;
	let embed_id: string | null = null;
	let platform: string | null = null;
	let thumbnail_url: string | null = null;
	let viral_reference_id = opts.viralReferenceId ?? null;

	if (viral_reference_id) {
		const { data: ref } = await supabase
			.from("viral_references")
			.select("id, canonical_url, embed_id, platform, thumbnail_url")
			.eq("id", viral_reference_id)
			.maybeSingle();
		if (!ref) throw new Error("Reference not found");
		canonical_url = ref.canonical_url as string;
		embed_id = (ref.embed_id as string) ?? null;
		platform = ref.platform as string;
		thumbnail_url = (ref.thumbnail_url as string) ?? null;
	} else if (opts.url) {
		const classified = classifyInspirationEmbed(opts.url);
		if (!classified.ok) throw new Error(classified.reason);
		canonical_url = classified.canonicalUrl;
		embed_id = classified.embedId;
		platform = classified.platform;
	} else {
		throw new Error("url or viralReferenceId is required");
	}

	const { data, error } = await supabase
		.from("inspiration_library_items")
		.upsert(
			{
				library_id: opts.libraryId,
				kind: "video",
				canonical_url,
				embed_id,
				platform,
				thumbnail_url,
				viral_reference_id,
				// Saving the same video again keeps the note already written on it.
				...(opts.notes ? { notes: cleanNote(opts.notes) } : {}),
			},
			{ onConflict: "library_id,kind,canonical_url" },
		)
		.select("*")
		.maybeSingle();
	if (error) throw new Error(error.message);
	await supabase
		.from("inspiration_libraries")
		.update({ updated_at: new Date().toISOString() })
		.eq("id", opts.libraryId);
	return data;
}

export async function addAccountToLibrary(
	supabase: Supa,
	opts: {
		libraryId: string;
		userId: string;
		handleOrUrl?: string;
		platform?: string | null;
		handle?: string | null;
		profileUrl?: string | null;
		followingId?: string | null;
		notes?: string | null;
	},
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "editor");
	let platform = opts.platform ?? null;
	let handle = opts.handle ?? null;
	let canonical_url = opts.profileUrl ?? null;
	if (opts.handleOrUrl) {
		const classified = classifyFollowedAccount(opts.handleOrUrl);
		if (!classified.ok) throw new Error(classified.reason);
		platform = classified.platform;
		handle = classified.handle;
		canonical_url = classified.profileUrl;
	}
	if (!platform || !handle) throw new Error("A platform and handle are required.");
	const { data, error } = await supabase
		.from("inspiration_library_items")
		.upsert(
			{
				library_id: opts.libraryId,
				kind: "account",
				platform,
				handle,
				canonical_url,
				following_id: opts.followingId ?? null,
				notes: opts.notes ?? null,
			},
			{ onConflict: "library_id,kind,platform,handle" },
		)
		.select("*")
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data;
}

export async function addFollowingPersonToLibrary(
	supabase: Supa,
	opts: {
		libraryId: string;
		userId: string;
		followingId: string;
		displayName: string;
		accounts: Array<{ handle: string | null; url: string | null; platform: string | null }>;
	},
) {
	const name = opts.displayName.trim();
	const written = [];
	for (const acc of opts.accounts) {
		const handle = acc.handle?.trim().replace(/^@+/, "") || null;
		const url = acc.url?.trim() || accountProfileUrl(acc.platform, handle);
		if (acc.platform && handle) {
			const item = await addAccountToLibrary(supabase, {
				libraryId: opts.libraryId,
				userId: opts.userId,
				platform: acc.platform,
				handle,
				profileUrl: url,
				followingId: opts.followingId,
				notes: name || null,
			});
			if (item) written.push(item);
			continue;
		}
		const handleOrUrl = url || (handle ? `@${handle}` : "");
		if (!handleOrUrl) continue;
		const item = await addAccountToLibrary(supabase, {
			libraryId: opts.libraryId,
			userId: opts.userId,
			handleOrUrl,
			followingId: opts.followingId,
			notes: name || null,
		});
		if (item) written.push(item);
	}
	if (!written.length) throw new Error("That person has no social accounts to add.");
	return written;
}

export async function removeLibraryItem(
	supabase: Supa,
	opts: { libraryId: string; userId: string; itemId: string },
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.userId, "editor");
	const { error } = await supabase
		.from("inspiration_library_items")
		.delete()
		.eq("id", opts.itemId)
		.eq("library_id", opts.libraryId);
	if (error) throw new Error(error.message);
}

/**
 * The Clip Ideas style line from an account list, read as the job's user: ""
 * when they can no longer open it or nothing is written on it. For jobs whose
 * prompts are still built here.
 */
export async function accountSteerLine(supabase: Supa, userId: string, choice: unknown): Promise<string> {
	const parsed = parseSteerChoice(choice);
	if (!parsed || parsed.where !== "account") return "";
	if (isPlanSteer(parsed.listId)) return parsed.listId === planSteerId(userId) ? planIdeasLine(await readPlan(supabase as SupabaseClient, userId).catch(() => null)) : "";
	try {
		const membership = await assertInspirationAccess(supabase, parsed.listId, userId, "viewer");
		const items = (await listLibraryItems(supabase, parsed.listId)) as SteerListItem[];
		const library = membership.library as { name?: string | null; purpose?: string | null };
		return buildSteerLine({ name: library.name ?? "", purpose: library.purpose ?? "", items });
	} catch {
		return "";
	}
}

export async function listLibraryItems(supabase: Supa, libraryId: string) {
	const { data } = await supabase
		.from("inspiration_library_items")
		.select("*")
		.eq("library_id", libraryId)
		.order("created_at", { ascending: false });
	return data ?? [];
}

export async function shareLibrary(
	supabase: Supa,
	opts: {
		libraryId: string;
		ownerId: string;
		targetUserId: string;
		role: Exclude<InspirationRole, "owner">;
	},
) {
	const membership = await assertInspirationAccess(supabase, opts.libraryId, opts.ownerId, "owner");
	if (opts.targetUserId === membership.ownerId) throw new Error("Owner already has access");
	const { error } = await supabase.from("inspiration_library_shares").upsert(
		{
			library_id: opts.libraryId,
			user_id: opts.targetUserId,
			role: opts.role,
			added_by: opts.ownerId,
		},
		{ onConflict: "library_id,user_id" },
	);
	if (error) throw new Error(error.message);
}

export async function mintLibraryInvite(
	supabase: Supa,
	opts: {
		libraryId: string;
		ownerId: string;
		role: Exclude<InspirationRole, "owner">;
		email?: string | null;
	},
) {
	await assertInspirationAccess(supabase, opts.libraryId, opts.ownerId, "owner");
	const token = generateInviteToken();
	const { data, error } = await supabase
		.from("inspiration_library_invites")
		.insert({
			library_id: opts.libraryId,
			role: opts.role,
			token,
			email: opts.email?.trim().toLowerCase() || null,
			created_by: opts.ownerId,
		})
		.select("id, token, role, email")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Failed to mint invite");
	return { ...data, path: `/inspiration-invite/${token}` };
}

export function publicMembership(m: InspirationMembership) {
	return {
		libraryId: m.libraryId,
		role: m.role,
		ownerId: m.ownerId,
		name: m.library.name,
	};
}
