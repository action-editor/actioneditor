import type { AppRequest } from "@/src/web/http";
import { othersFiles } from "@/lib/media/access";
import {
	normalizeSelectedFileSource,
	selectedFileCompositeKey,
} from "@/lib/pipeline/selected-files";
import { verifyRecorderToken } from "@/lib/recorder/auth";
import { ledgerHeldByAnother, recordStorageObject } from "@/lib/storage/object-ledger";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/recorder/complete
 *
 * Called by the standalone recorder once a take is safely in storage. The upload
 * itself already landed the bytes and the media row; this is the part only the
 * signed token knows about: which pipeline the recording was minted for, and
 * whether it was a voice-clone reference.
 *
 * Both come from the token's claims, never the body. A link handed to a user is
 * a URL they can edit, and "which pipeline do I write into" is not a decision to
 * hand them.
 *
 * Body: { token, url, name, contentType?, mediaType?, sizeBytes?, fileId? }
 */
export async function POST(request: AppRequest) {
	let body: {
		token?: string;
		url?: string;
		name?: string;
		contentType?: string;
		mediaType?: "video" | "audio" | "image";
		sizeBytes?: number;
		fileId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const claims = verifyRecorderToken(
		body.token ?? request.headers.get("x-recorder-token"),
	);
	if (!claims) {
		return Response.json({ error: "invalid_recorder_token" }, { status: 401 });
	}

	const url = (body.url ?? "").trim();
	const name = (body.name ?? "").trim();
	if (!url || !name) {
		return Response.json(
			{ error: "url and name are required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();
	const attached: string[] = [];

	// Re-record with the kind this take actually is, so a voice-clone reference is
	// findable later without trawling every recording the user ever made. The address
	// and the file id are the browser's word: another account's upload stays as recorded.
	if (!(await ledgerHeldByAnother(claims.userId, url, body.fileId || null))) await recordStorageObject(
		{
			userId: claims.userId,
			provider: "ghl",
			url,
			ghlMediaId: body.fileId || null,
			filename: name,
			contentType: body.contentType || null,
			sizeBytes: Number(body.sizeBytes) || null,
			kind: claims.voiceClone ? "voice-clone-sample" : "recording",
			projectId: claims.projectId || null,
		},
		supabase,
	);

	// Same selectedFiles shape source_select_for_pipeline writes, so the take is
	// already selected when the agent moves on to generate_run.
	if (claims.pipelineId) {
		const { data: pipeline } = await supabase
			.from("pipeline_configs")
			.select("generation_settings, user_id")
			.eq("id", claims.pipelineId)
			.maybeSingle();
		if (pipeline && pipeline.user_id === claims.userId) {
			const gen =
				(pipeline.generation_settings as Record<string, unknown>) ?? {};
			const selectedFiles = {
				...((gen.selectedFiles as Record<string, unknown>) ?? {}),
			};
			// The id is the browser's word: one that is somebody else's file does not go on the pipeline.
			const fileId = body.fileId && !(await othersFiles(supabase, claims.userId, [body.fileId])).has(body.fileId) ? body.fileId : url;
			const n = normalizeSelectedFileSource("HighLevel", "HighLevel", url);
			selectedFiles[selectedFileCompositeKey(n.sourceId, fileId)] = {
				fileId,
				sourceId: n.sourceId,
				provider: n.provider,
				name,
				url,
				contentType: body.contentType ?? null,
			};
			const { error } = await supabase
				.from("pipeline_configs")
				.update({
					generation_settings: { ...gen, selectedFiles },
					updated_at: new Date().toISOString(),
				})
				.eq("id", claims.pipelineId);
			if (!error) attached.push("pipeline");
		}
	}

	return Response.json({ ok: true, attached, voiceClone: !!claims.voiceClone });
}
