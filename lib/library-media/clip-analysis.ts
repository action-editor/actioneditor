import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ownsLibrary } from "@/lib/account/library";
import { fileTranscript } from "@/lib/transcript/file";

/**
 * Clip Analysis API
 *
 * GET    /api/library/media/clip-analysis
 *   ?itemId=...              → suggested clips for a single item
 *   ?status=queued           → items needing LLM analysis (for idle runner)
 *
 * PATCH  /api/library/media/clip-analysis
 *   Update analysis status + suggested clips after LLM processing.
 *
 * POST   /api/library/media/clip-analysis
 *   Manually queue items for LLM clip analysis.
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
	const itemId = searchParams.get("itemId");
	const statusFilter = searchParams.get("status");
	const limit = Math.min(parseInt(searchParams.get("limit") ?? "10"), 50);

	// Single item lookup
	if (itemId) {
		const { data, error } = await fileTranscript(supabase, "library_items", "id, name, media_type, url, transcript_status, transcript_json, clip_analysis_status, suggested_clips, clip_analysis_updated_at, duration_seconds")
			.eq("library_id", projectId)
			.eq("id", itemId)
			.single();

		if (error || !data) {
			return Response.json({ error: "Not found" }, { status: 404 });
		}
		return Response.json({ item: data });
	}

	// Items needing analysis (for the idle runner)
	if (statusFilter) {
		const statuses = statusFilter.split(",").map((s) => s.trim());

		const { data, error } = await fileTranscript(supabase, "library_items", "id, name, media_type, url, transcript_status, transcript_json, clip_analysis_status, suggested_clips, duration_seconds")
			.eq("library_id", projectId)
			.eq("transcript_status", "done")
			.in("media_type", ["video", "audio"])
			.in("clip_analysis_status", statuses)
			.order("created_at", { ascending: true })
			.limit(limit);

		if (error) {
			return Response.json({ error: error.message }, { status: 500 });
		}
		return Response.json({ items: data ?? [] });
	}

	// Default: all items with their analysis status
	const { data, error } = await supabase
		.from("library_items")
		.select("id, name, media_type, url, thumbnail_url, transcript_status, clip_analysis_status, suggested_clips, clip_analysis_updated_at, duration_seconds")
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

	const { itemId, status, suggestedClips, error: analysisError } = body as {
		itemId?: string;
		status?: string;
		suggestedClips?: unknown;
		error?: string;
	};

	if (!itemId) {
		return Response.json({ error: "itemId is required" }, { status: 400 });
	}

	const validStatuses = ["none", "queued", "processing", "done", "failed"];
	if (status && !validStatuses.includes(status)) {
		return Response.json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, { status: 400 });
	}

	// Verify item belongs to this project
	const { data: existing } = await supabase
		.from("library_items")
		.select("id")
		.eq("id", itemId)
		.eq("library_id", projectId)
		.single();

	if (!existing) {
		return Response.json({ error: "Media item not found in project" }, { status: 404 });
	}

	const updates: Record<string, unknown> = {
		clip_analysis_updated_at: new Date().toISOString(),
	};

	if (status) {
		updates.clip_analysis_status = status;
	}

	if (status === "done" && suggestedClips) {
		updates.suggested_clips = suggestedClips;
	}

	if ((status === "failed") && analysisError) {
		// Store error in the suggested_clips field for now
		updates.suggested_clips = { error: String(analysisError).slice(0, 1000) };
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

// ─── POST ────────────────────────────────────────────────────────────────────

export async function POST(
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

	const { itemIds } = body as { itemIds?: string[] };

	if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
		return Response.json({ error: "itemIds array is required" }, { status: 400 });
	}

	if (itemIds.length > 100) {
		return Response.json({ error: "Maximum 100 items per batch" }, { status: 400 });
	}

	// Queue items for analysis — supports both first-time and re-analysis (multi-pass)
	const { data: updated, error } = await supabase
		.from("library_items")
		.update({
			clip_analysis_status: "queued",
			clip_analysis_updated_at: new Date().toISOString(),
		})
		.eq("library_id", projectId)
		.in("id", itemIds)
		.eq("transcript_status", "done")
		.in("clip_analysis_status", ["none", "failed", "done"])
		.select("id");

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({
		ok: true,
		queued: (updated ?? []).length,
		total: itemIds.length,
	});
}
