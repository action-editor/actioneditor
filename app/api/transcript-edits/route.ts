import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { fileTranscriptEdits } from "@/lib/transcript/file";

/**
 * Transcript User Edits — personal edit layer over shared transcripts.
 *
 * GET    /api/transcript-edits?sourceType=...&sourceId=...
 *   Returns the current user's edits for a given source.
 *
 * PUT    /api/transcript-edits
 *   Upsert the user's edits. Body: { sourceType, sourceId, editedWords, editedText }
 *
 * DELETE /api/transcript-edits?sourceType=...&sourceId=...
 *   Discard the user's edits (revert to shared original).
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const sourceType = searchParams.get("sourceType");
	const sourceId = searchParams.get("sourceId");

	if (!sourceType || !sourceId) {
		return Response.json({ error: "sourceType and sourceId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const { data, error } = await fileTranscriptEdits(supabase, { userId, sourceType, sourceId }, "edited_words, edited_text, updated_at");

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	if (!data) {
		return Response.json({ edit: null });
	}

	return Response.json({
		edit: {
			editedWords: data.edited_words,
			editedText: data.edited_text,
			updatedAt: data.updated_at,
		},
	});
}

// ─── PUT (upsert) ────────────────────────────────────────────────────────────

export async function PUT(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const body = await request.json();
	const { sourceType, sourceId, editedWords, editedText } = body;

	if (!sourceType || !sourceId || !editedWords) {
		return Response.json(
			{ error: "sourceType, sourceId, and editedWords required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();
	const { error } = await supabase
		.from("transcript_user_edits")
		.upsert(
			{
				user_id: userId,
				source_type: sourceType,
				source_id: sourceId,
				edited_words: editedWords,
				edited_text: editedText ?? "",
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,source_type,source_id" },
		);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

export async function DELETE(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const sourceType = searchParams.get("sourceType");
	const sourceId = searchParams.get("sourceId");

	if (!sourceType || !sourceId) {
		return Response.json({ error: "sourceType and sourceId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const { error } = await supabase
		.from("transcript_user_edits")
		.delete()
		.eq("user_id", userId)
		.eq("source_type", sourceType)
		.eq("source_id", sourceId);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}
