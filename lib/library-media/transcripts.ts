import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyNoSpeechGuard } from "@/lib/transcript/no-speech";
import { ownsLibrary } from "@/lib/account/library";
import { fileTranscript } from "@/lib/transcript/file";

/**
 * Library Media Transcripts
 *
 * GET    /api/library/media/transcripts
 *   ?status=none,queued,failed   → items in those states
 *   ?itemId=...                  → single transcript
 *   ?search=...                  → full-text search across transcripts
 *
 * PATCH  /api/library/media/transcripts
 *   Update transcript status + result after processing.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const { searchParams } = request.nextUrl;
	const statusFilter = searchParams.get("status");
	const itemId = searchParams.get("itemId");
	const searchQuery = searchParams.get("search");
	const limit = Math.min(parseInt(searchParams.get("limit") ?? "10"), 50);

	// Single item lookup
	if (itemId) {
		const { data, error } = await fileTranscript(supabase, "library_items", "id, name, media_type, url, transcript_status, transcript_json, transcript_text, transcript_error, transcript_attempts, transcript_updated_at")
			.eq("library_id", projectId)
			.eq("id", itemId)
			.single();

		if (error || !data) {
			return Response.json({ error: "Not found" }, { status: 404 });
		}
		return Response.json({ item: data });
	}

	// Full-text search across transcripts
	if (searchQuery) {
		const { data, error } = await supabase
			.from("library_items")
			.select("id, name, media_type, url, thumbnail_url, transcript_status, transcript_text, duration_seconds")
			.eq("library_id", projectId)
			.eq("transcript_status", "done")
			.textSearch("transcript_text", searchQuery, { type: "websearch" })
			.limit(limit);

		if (error) {
			return Response.json({ error: error.message }, { status: 500 });
		}
		return Response.json({ items: data ?? [] });
	}

	// Items needing transcription (for the idle runner)
	if (statusFilter) {
		const statuses = statusFilter.split(",").map((s) => s.trim());
		const MAX_ATTEMPTS = 3;

		let query = supabase
			.from("library_items")
			.select("id, name, media_type, url, source, duration_seconds, file_size, transcript_status, transcript_attempts, transcript_error")
			.eq("library_id", projectId)
			.in("media_type", ["video", "audio"])
			.in("transcript_status", statuses)
			.lt("transcript_attempts", MAX_ATTEMPTS)
			.order("created_at", { ascending: true })
			.limit(limit);

		const { data, error } = await query;

		if (error) {
			return Response.json({ error: error.message }, { status: 500 });
		}
		return Response.json({ items: data ?? [] });
	}

	// Default: return transcript status summary for all media items
	const { data, error } = await supabase
		.from("library_items")
		.select("id, name, media_type, url, thumbnail_url, transcript_status, transcript_updated_at, duration_seconds")
		.eq("library_id", projectId)
		.in("media_type", ["video", "audio"])
		.order("created_at", { ascending: false })
		.limit(100);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}
	return Response.json({ items: data ?? [] });
}

// ─── PATCH ───────────────────────────────────────────────────────────────────

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { itemId, status, transcript, error: transcriptError } = body as {
		itemId?: string;
		status?: string;
		transcript?: {
			model?: string;
			language?: string;
			text?: string;
			words?: Array<{ text: string; start: number; end: number }>;
			duration_sec?: number;
			version?: number;
		};
		error?: string;
	};

	if (!itemId) {
		return Response.json({ error: "itemId is required" }, { status: 400 });
	}

	const validStatuses = ["none", "queued", "processing", "done", "failed", "skipped"];
	if (status && !validStatuses.includes(status)) {
		return Response.json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, { status: 400 });
	}

	// Verify the item belongs to this project
	const { data: existing } = await supabase
		.from("library_items")
		.select("id, transcript_status, transcript_attempts")
		.eq("id", itemId)
		.eq("library_id", projectId)
		.single();

	if (!existing) {
		return Response.json({ error: "Media item not found in project" }, { status: 404 });
	}

	const updates: Record<string, unknown> = {
		transcript_updated_at: new Date().toISOString(),
	};

	if (status) {
		updates.transcript_status = status;
	}

	// One attempt per run, counted on the way in. A transcriber reports
	// `processing` again after every chunk to save partial text, so counting each
	// of those would burn a long video's whole retry budget on its first attempt
	// and permanently exclude it from the scan.
	if (status === "processing" && existing.transcript_status !== "processing") {
		updates.transcript_attempts = (existing.transcript_attempts ?? 0) + 1;
	}

	let noSpeech = false;
	if (transcript && (status === "done" || status === "processing")) {
		// Whisper's stock words over music or silence are saved as no speech.
		const guarded =
			status === "done" && typeof transcript === "object"
				? applyNoSpeechGuard(transcript)
				: transcript;
		noSpeech = (guarded as { noSpeech?: unknown }).noSpeech === true;
		updates.transcript_json = {
			model: guarded.model ?? "Xenova/whisper-tiny.en",
			language: guarded.language ?? "en",
			text: guarded.text ?? "",
			words: guarded.words ?? [],
			duration_sec: guarded.duration_sec ?? null,
			processed_at: new Date().toISOString(),
			version: guarded.version ?? 1,
			// Marks text that is still growing, so a reader can tell a transcript
			// interrupted halfway from a complete one.
			...(status === "processing" ? { partial: true } : {}),
			...(noSpeech ? { noSpeech: true } : {}),
		};
		updates.transcript_text = guarded.text ?? "";
	}

	if (status === "done") {
		// Auto-queue for LLM clip analysis after transcription completes
		updates.clip_analysis_status = "queued";
		updates.clip_analysis_updated_at = new Date().toISOString();
		// No speech: nothing to analyze, so nothing is queued.
		if (noSpeech) delete updates.clip_analysis_status;
	}

	if (status === "failed" && transcriptError) {
		updates.transcript_error = String(transcriptError).slice(0, 1000);
	}

	if (status === "skipped" && transcriptError) {
		updates.transcript_error = String(transcriptError).slice(0, 1000);
	}

	const { error: updateErr } = await supabase
		.from("library_items")
		.update(updates)
		.eq("id", itemId)
		.eq("library_id", projectId);

	if (updateErr) {
		return Response.json({ error: updateErr.message }, { status: 500 });
	}

	return Response.json({ ok: true, itemId, status });
}
