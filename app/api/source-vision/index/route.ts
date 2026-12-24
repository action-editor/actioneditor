import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { hasOwnCloud } from "@/lib/fleet/own-cloud";
import { enqueueSourceVisionIndex } from "@/lib/source/vision/enqueue";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";
import { featureAllowed, featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { userTabCanRun } from "@/lib/mcp/relay";
import { BACKGROUND_REQUEST_HEADER } from "@/lib/plan/upgrade-offers";

export const maxDuration = 60;

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	// A plan without cloud processing indexes in its own tab when that desktop
	// can (the same models, plus CLIP for sentence windows) and spends nothing.
	// Otherwise a trial credit, and when those are gone the upgrade prompt: but
	// only where a cloud worker could run it. With none, no credit or plan
	// helps, and the answer says what does (an open tab with room).
	let browserOnly = false;
	if (!(await featureAllowed(userId, "cloud_compute", "source-vision/index"))) {
		if (await userTabCanRun(userId, "source_index_vision")) {
			browserOnly = true;
		} else if (isContainerFallbackEnabled()) {
			const upgrade = await featureGateForRequest(request, userId, "cloud_compute", "source-vision/index", {
				trial: "vision_index",
			});
			if (upgrade) return upgrade;
		}
	}
	let body: {
		pipelineId?: string;
		folderId?: string;
		forceSegment?: boolean;
		/** Caption again a file whose captions were skipped. */
		captions?: "force";
		/** Run every pass again, finished or not. */
		reindex?: boolean;
		/** "only": just find who is talking (the previewer's Reframe); "force": again, even when done. */
		speakers?: "only" | "force";
		/** Run it on the person's own cloud machine (lib/fleet/own-machine-index.ts). Never chosen for them. */
		ownMachine?: boolean;
		files?: Array<{
			provider?: string;
			fileId?: string;
			url?: string;
			name?: string;
			contentType?: string;
			sourceId?: string;
		}>;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const files = (body.files ?? [])
		.filter(
			(f): f is { provider: string; fileId: string; url?: string; name?: string; contentType?: string; sourceId?: string } =>
				Boolean(f.provider && f.fileId),
		)
		.map((f) => ({
			provider: f.provider,
			fileId: f.fileId,
			url: f.url,
			name: f.name,
			contentType: f.contentType,
			sourceId: f.sourceId,
		}));
	if (!files.length) {
		return Response.json({ error: "files required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	// The caller must reach every file it asks to index: the URL in the body
	// is theirs to supply, so the file reference is what is checked.
	const unique = new Map(files.map((f) => [`${f.provider}::${f.fileId}`, f] as const));
	for (const f of unique.values()) {
		try {
			await assertFileReachable(supabase, userId, { provider: f.provider, fileId: f.fileId, sourceId: f.sourceId });
		} catch {
			return Response.json({ error: `File not found: ${f.provider} ${f.fileId}` }, { status: 404 });
		}
	}
	// Their own machine, asked for by name: its owner's work costs nothing, so no credit either.
	const ownMachine = body.ownMachine === true;
	if (ownMachine && !(await hasOwnCloud(supabase, userId).catch(() => false))) {
		return Response.json({ error: "No cloud machine of your own is connected." }, { status: 400 });
	}
	const out = await enqueueSourceVisionIndex({
		supabase,
		userId,
		pipelineId: body.pipelineId ?? null,
		files,
		forceSegment: body.forceSegment === true,
		...(body.captions === "force" ? { captions: "force" as const } : {}),
		...(body.reindex === true ? { reindex: true } : {}),
		...(body.speakers === "only" ? { speakersOnly: true } : {}),
		...(body.speakers === "force" ? { speakers: "force" as const, speakersOnly: true } : {}),
		// A button press, not indexing that followed an upload.
		trial: !ownMachine && request.headers.get(BACKGROUND_REQUEST_HEADER) !== "1",
		browserOnly: browserOnly && !ownMachine,
		...(ownMachine ? { ownMachine: true } : {}),
		folderHint: body.folderId
			? { provider: files[0].provider, folderId: body.folderId }
			: undefined,
	});
	// A credit is counted down only for a press that started work: one that was
	// refused, or found nothing left to do, used none.
	const started = out.available && (out.status === "running" || out.status === "done");
	return started ? withTrialNote(request, Response.json(out)) : Response.json(out);
}
