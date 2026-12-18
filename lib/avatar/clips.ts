/**
 * Writing rows of `avatar_clips`: every path that adds a clip goes through
 * insertAvatarClip, so each row carries the provider file id (`file_id`) a
 * file move rewrites (storage_ref_columns lists avatar_clips.file_id) and not
 * only its URL.
 *
 * recordGeneratedAvatarClip files a finished image-to-video take of an avatar
 * generation as one of that avatar's output clips, so a video made from the
 * avatar's photo shows up on the avatar without waiting to be posted.
 *
 * Server only: callers pass the service-role client.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { highLevelFileIdFromUrl } from "@/lib/storage/urls";

type Db = Pick<SupabaseClient, "from">;

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * The provider file id for a clip's URL: the one the caller knows, else the id
 * a HighLevel file address carries, else the storage ledger's record of the
 * upload (HighLevel id). Null for a file with no provider id (a
 * Supabase object or an outside link): its URL is its only reference.
 */
export async function resolveClipFileId(
	supabase: Db,
	url: string,
	given?: string | null,
): Promise<string | null> {
	const known = text(given);
	if (known) return known;
	const fromUrl = highLevelFileIdFromUrl(url);
	if (fromUrl) return fromUrl;
	const { data, error } = await supabase
		.from("storage_objects")
		.select("ghl_media_id")
		.eq("url", url)
		.maybeSingle();
	if (error || !data) return null;
	return text(data.ghl_media_id) || null;
}

export interface AvatarClipInsert {
	avatarId: string;
	url: string;
	kind?: "source" | "output";
	name?: string | null;
	fileId?: string | null;
	sourceId?: string | null;
	provider?: string | null;
	contentType?: string | null;
	origin?: string | null;
	usedClipIds?: string[];
}

/** Insert one clip, with its file id resolved. Returns the new row. */
export async function insertAvatarClip(
	supabase: Db,
	clip: AvatarClipInsert,
): Promise<Record<string, unknown>> {
	const url = clip.url.trim();
	if (!url) throw new Error("url is required");
	const { data, error } = await supabase
		.from("avatar_clips")
		.insert({
			avatar_id: clip.avatarId,
			kind: clip.kind === "output" ? "output" : "source",
			url,
			name: text(clip.name) || null,
			file_id: await resolveClipFileId(supabase, url, clip.fileId),
			source_id: text(clip.sourceId) || null,
			provider: text(clip.provider) || null,
			content_type: text(clip.contentType) || null,
			origin: text(clip.origin) || "source",
			used_clip_ids: clip.usedClipIds ?? [],
		})
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Could not add the clip");
	return data as Record<string, unknown>;
}

/**
 * File a finished take as an output clip of its generation's avatar, and point
 * the take at it (`avatar_generation_segments.clip_id`). Only image-to-video
 * generations: those start from the avatar's photo. A take already linked, or
 * whose URL the avatar already has as a clip, is not added twice.
 *
 * Returns the clip id, or null when the take is not an avatar's photo video.
 */
export async function recordGeneratedAvatarClip(
	supabase: Db,
	segmentId: string,
): Promise<string | null> {
	const { data: segment, error: segErr } = await supabase
		.from("avatar_generation_segments")
		.select("id, generation_id, status, output_url, clip_id")
		.eq("id", segmentId)
		.maybeSingle();
	if (segErr) throw new Error(segErr.message);
	if (!segment || segment.status !== "done") return null;
	if (text(segment.clip_id)) return segment.clip_id as string;
	const outputUrl = text(segment.output_url);
	if (!outputUrl) return null;

	const { data: generation, error: genErr } = await supabase
		.from("avatar_generations")
		.select("avatar_id, backend")
		.eq("id", segment.generation_id)
		.maybeSingle();
	if (genErr) throw new Error(genErr.message);
	const avatarId = text(generation?.avatar_id);
	if (!avatarId || generation?.backend !== "i2v") return null;

	const { data: existing } = await supabase
		.from("avatar_clips")
		.select("id")
		.eq("avatar_id", avatarId)
		.eq("url", outputUrl)
		.limit(1)
		.maybeSingle();
	const clipId = text(existing?.id)
		? (existing?.id as string)
		: ((
				await insertAvatarClip(supabase, {
					avatarId,
					url: outputUrl,
					kind: "output",
					origin: "generated",
				})
			).id as string);

	const { error: linkErr } = await supabase
		.from("avatar_generation_segments")
		.update({ clip_id: clipId })
		.eq("id", segmentId)
		.is("clip_id", null);
	if (linkErr) throw new Error(linkErr.message);
	return clipId;
}
