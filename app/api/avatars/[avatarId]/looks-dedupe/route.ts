import { createHash } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { AvatarAccessError, assertAvatarAccess, mapAvatarRow, publicAvatar } from "@/lib/avatar/access";
import { parseMediaRefs } from "@/lib/avatar/types";
import { readStoredOrPublicUrlBytes } from "@/lib/util/url-bytes";
import { countExactUrls, markByteDuplicates, rewriteExactUrls } from "@/lib/avatar/looks";

/** A still is a few MB; the cap keeps a wrong URL from filling memory. */
const STILL_MAX_BYTES = 40 * 1024 * 1024;

/** The URLs are the avatar owner's to type: read through the public-only reader (or our own storage). */
async function hashUrl(url: string): Promise<string | null> {
	try {
		const read = await readStoredOrPublicUrlBytes(url, { cap: STILL_MAX_BYTES, timeoutMs: 60_000 });
		return createHash("sha256").update(Buffer.from(read.bytes)).digest("hex");
	} catch {
		return null;
	}
}

/** Hash stills, hide byte-identical copies, rewrite exact template URLs. Never deletes files. */
export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const { data: row, error } = await supabase
		.from("user_avatars")
		.select("*")
		.eq("id", avatarId)
		.maybeSingle();
	if (error || !row) return Response.json({ error: error?.message ?? "Not found" }, { status: 404 });

	const refs = parseMediaRefs(row.source_images);
	const hashed = [];
	for (const ref of refs) {
		if (ref.contentHash || !ref.url.startsWith("http")) {
			hashed.push(ref);
			continue;
		}
		const contentHash = await hashUrl(ref.url);
		hashed.push(contentHash ? { ...ref, contentHash } : ref);
	}
	const { data: templates } = await supabase
		.from("shotstack_templates")
		.select("id, edit")
		.eq("user_id", userId);
	const urlHits = new Map<string, number>();
	for (const template of templates ?? []) countExactUrls(template.edit, urlHits);
	const marked = markByteDuplicates(hashed, urlHits);
	const aliases = new Map<string, string>();
	for (const ref of marked) {
		if (ref.duplicateOf) aliases.set(ref.url, ref.duplicateOf);
	}

	if (aliases.size > 0) {
		for (const template of templates ?? []) {
			const next = rewriteExactUrls(template.edit, aliases);
			if (JSON.stringify(next) === JSON.stringify(template.edit)) continue;
			// The edit changed, so the version moves: an editor holding the older
			// one is told on its next save, where it used to write the old URLs back.
			await supabase
				.from("shotstack_templates")
				.update({ edit: next, updated_at: new Date().toISOString() })
				.eq("id", template.id);
		}
		const { data: pipelines } = await supabase
			.from("pipeline_configs")
			.select("id, generation_settings")
			.eq("user_id", userId);
		for (const pipeline of pipelines ?? []) {
			const next = rewriteExactUrls(pipeline.generation_settings, aliases);
			if (JSON.stringify(next) === JSON.stringify(pipeline.generation_settings)) continue;
			await supabase
				.from("pipeline_configs")
				.update({ generation_settings: next })
				.eq("id", pipeline.id);
		}
		const { data: storylines } = await supabase
			.from("user_storylines")
			.select("id")
			.eq("user_id", userId);
		const storylineIds = (storylines ?? []).map((row) => row.id as string).filter(Boolean);
		if (storylineIds.length > 0) {
			const { data: scenes } = await supabase
				.from("storyline_scenes")
				.select("id, start_frame_url, end_frame_url, lines")
				.in("storyline_id", storylineIds);
			for (const scene of scenes ?? []) {
				const start = typeof scene.start_frame_url === "string" ? scene.start_frame_url : "";
				const end = typeof scene.end_frame_url === "string" ? scene.end_frame_url : "";
				const nextStart = aliases.get(start) ?? start;
				const nextEnd = aliases.get(end) ?? end;
				const nextLines = rewriteExactUrls(scene.lines, aliases);
				if (
					nextStart === start &&
					nextEnd === end &&
					JSON.stringify(nextLines) === JSON.stringify(scene.lines)
				) {
					continue;
				}
				await supabase
					.from("storyline_scenes")
					.update({
						start_frame_url: nextStart || null,
						end_frame_url: nextEnd || null,
						lines: nextLines,
					})
					.eq("id", scene.id);
			}
		}
	}

	const { data: updated, error: writeErr } = await supabase
		.from("user_avatars")
		.update({ source_images: marked, updated_at: new Date().toISOString() })
		.eq("id", avatarId)
		.select("*")
		.single();
	if (writeErr) return Response.json({ error: writeErr.message }, { status: 500 });
	const mapped = mapAvatarRow(updated as Record<string, unknown>);
	return Response.json({
		ok: true,
		rewritten: aliases.size,
		avatar: publicAvatar({ ...mapped, shared: false, role: "owner", clips: [] }),
	});
}
