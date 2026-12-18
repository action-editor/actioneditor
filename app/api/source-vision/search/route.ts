import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { parseTranscriptWords } from "@/lib/mcp/tools/transcripts";
import { isClipSegmentModel, listSegmentIndexes, transcriptHits } from "@/lib/source/vision/segments";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { anyWordTerms } from "@/lib/media/search/search";
import { getServiceSupabase } from "@/lib/supabase/service";
import { fileTranscriptRow } from "@/lib/transcript/file";

export const maxDuration = 60;

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: {
		provider?: string;
		fileId?: string;
		query?: string;
		fromSec?: number;
		toSec?: number;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const provider = String(body.provider ?? "").trim();
	const fileId = String(body.fileId ?? "").trim();
	const query = String(body.query ?? "").trim();
	if (!provider || !fileId || !query) {
		return Response.json({ error: "provider, fileId, and query are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	// Any provider: the caller must reach the file (own, shared, or an index of
	// theirs on a pipeline they can still open).
	try {
		await assertFileReachable(supabase, userId, {
			provider,
			fileId,
			sourceId: String((body as { sourceId?: unknown }).sourceId ?? "") || undefined,
		});
	} catch {
		return Response.json({ error: "File not found" }, { status: 404 });
	}
	const { data } = await fileTranscriptRow(supabase, { provider, fileId }, "transcript_json");
	const words: Array<{ text: string; start: number; end: number }> = parseTranscriptWords(data?.transcript_json);
	// The phrase as said; failing that, each word of it, and the answer says which.
	let spoken = transcriptHits(words, query);
	const spokenAnyWord = spoken.length === 0 ? anyWordTerms(query) : [];
	if (spokenAnyWord.length > 0) {
		spoken = spokenAnyWord.flatMap((word) => transcriptHits(words, word));
	}
	const anyWord = spokenAnyWord.length > 0 && spoken.length > 0 ? { anyWord: true } : {};
	const indexes = await listSegmentIndexes(supabase, [{ provider, fileId }]);
	const index = indexes.get(`${provider}::${fileId}`);
	if (index?.status !== "done") {
		return Response.json({
			ok: true,
			status: "none",
			spoken,
			...anyWord,
			hits: [],
			hint: "Vision Index this video for visual matches.",
		});
	}
	// A CLIP index is searched in this tab too, on any plan. Windows from the
	// retired model cannot be searched: the file needs its index run again.
	if (!isClipSegmentModel(index.model)) {
		return Response.json({
			ok: true,
			status: "none",
			spoken,
			...anyWord,
			hits: [],
			hint: "Run the Vision Index again for visual matches: this video's look-alike windows are from a retired model.",
		});
	}
	const outcome = await dispatchBrowserJob({
		userId,
		tool: "source_search_vision",
		args: {
			provider,
			fileId,
			query,
			...(index.model ? { model: index.model } : {}),
			...(typeof body.fromSec === "number" ? { fromSec: body.fromSec } : {}),
			...(typeof body.toSec === "number" ? { toSec: body.toSec } : {}),
			preferContainer: true,
		},
		handoff: true,
		idleTimeoutMs: 3 * 60_000,
		hardCapMs: 4 * 60_000,
	});
	const answer = (outcome && typeof outcome === "object" ? outcome : {}) as { jobId?: unknown; hits?: unknown };
	// A job still running hands back its id. One the box finished inside the
	// handoff wait hands back its result, so its hits are here, with no id.
	const jobId = typeof answer.jobId === "string" ? answer.jobId : null;
	const hits = !jobId && Array.isArray(answer.hits) ? answer.hits : null;
	return Response.json({
		ok: true,
		status: jobId ? "running" : hits ? "done" : "error",
		jobId,
		spoken,
		...anyWord,
		hits: hits ?? [],
	});
}
