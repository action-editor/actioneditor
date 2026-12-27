import type { AppRequest } from "@/src/web/http";
import { Qwen9ChatUnavailableError } from "@/lib/fleet/qwen9-chat-run";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { listReadableTranscriptFileIds } from "@/lib/media/access";
import {
	applySocialOp,
	clipHasTemplate,
	collectEditText,
	defaultSocialData,
	getSocialBoard,
	parseSocialId,
	readSocialPieces,
	resolveCopy,
	SOCIAL_BOARD_PROVIDER,
} from "@/lib/social/board";
import {
	cloneSocialTemplate,
	copyTranscriptToSocialBoard,
	postSocialClip,
	presentBoard,
	saveSocialBoard,
	saveSocialTemplateEdit,
	socialEditorContext,
} from "@/lib/social/board-actions";
import {
	canManageHiddenContentLinks,
	importSocialPlanToPipeline,
	PLAN_UNLOCK_COOKIE,
	planPasswordMatches,
	planPasswordRequired,
	planUnlockCookieHeader,
	planUnlockGranted,
	SocialPipelineError,
	setSocialPlanLink,
	syncSocialPlanToPipelines,
} from "@/lib/social/pipeline";
import {
	assembleSocialClipPieces,
	reviseClipWithQwen,
} from "@/lib/social/revision";
import {
	findFinishedRenders,
	lookupSocialTemplates,
	visibleFinishedVideosForPlan,
} from "@/lib/social/template-lookup";
import { getServiceSupabase } from "@/lib/supabase/service";
import { fileTranscriptRow } from "@/lib/transcript/file";

interface RouteContext {
	params: Promise<{ socialId: string }>;
}

export const maxDuration = 120;

export async function GET(request: AppRequest, { params }: RouteContext) {
	const parsed = parseSocialId((await params).socialId);
	if (!parsed.ok)
		return Response.json({ error: parsed.error }, { status: 400 });

	const { editor, userId } = await socialEditorContext();
	const jobId = request.nextUrl.searchParams.get("jobId");
	if (jobId) {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const supabase = getServiceSupabase();
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select("status, progress, result, error")
			.eq("id", jobId)
			.eq("user_id", userId)
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		if (!data)
			return Response.json({ error: "Job not found" }, { status: 404 });
		return Response.json({
			status: data.status,
			progress: data.progress ?? null,
			result: data.result ?? null,
			error: data.error ?? null,
		});
	}

	const lookup = request.nextUrl.searchParams.get("lookup");
	if (lookup != null) {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const found = await lookupSocialTemplates({ userId, query: lookup });
		return Response.json(found);
	}

	const finished = request.nextUrl.searchParams.get("finished");
	if (finished != null) {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const videos = await findFinishedRenders({
			userId,
			templateIds: finished.split(","),
		});
		return Response.json({ videos });
	}

	const clipId = request.nextUrl.searchParams.get("clipId");
	const sourceId = request.nextUrl.searchParams.get("sourceId");
	const supabase = getServiceSupabase();
	const row = await getSocialBoard(supabase, parsed.id);
	if (!row) return Response.json({ error: "Not found" }, { status: 404 });

	if (await planPasswordRequired(row.data)) {
		const cookie = request.cookies.get(PLAN_UNLOCK_COOKIE)?.value;
		if (!planUnlockGranted(cookie, parsed.id)) {
			return Response.json({ locked: true, id: parsed.id, title: row.title });
		}
	}

	if (clipId) {
		const clip = row.data.clips.find((c) => c.id === clipId);
		const requested =
			request.nextUrl.searchParams.get("templateId") || clip?.templateId || "";
		const allowed = !!clip && clipHasTemplate(clip, requested);
		if (!allowed) {
			return Response.json(
				{ error: "This clip has no template" },
				{ status: 404 },
			);
		}
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("id, edit")
			.eq("id", requested)
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		if (!data?.edit)
			return Response.json({ error: "Template not found" }, { status: 404 });
		return Response.json({ templateId: data.id, edit: data.edit });
	}

	if (sourceId) {
		const source = row.data.sources.find((s) => s.id === sourceId);
		if (!source)
			return Response.json({ error: "Source not found" }, { status: 404 });
		const { data } = await fileTranscriptRow(
			supabase,
			{ provider: SOCIAL_BOARD_PROVIDER, fileId: source.id },
			"transcript_json, transcript_text, transcript_status, clip_analysis_json",
		);
		return Response.json({
			status: data?.transcript_status ?? "none",
			text: data?.transcript_text ?? "",
			words:
				(data?.transcript_json as { words?: unknown[] } | null)?.words ?? [],
			ideas: data?.clip_analysis_json ?? [],
		});
	}

	const seeHidden = await canManageHiddenContentLinks(userId, row.data);
	const presented = presentBoard(row, editor, seeHidden);
	let finishedByClip: Awaited<ReturnType<typeof visibleFinishedVideosForPlan>> =
		{};
	try {
		finishedByClip = await visibleFinishedVideosForPlan(presented.data);
	} catch (err) {
		console.error("[/api/social] finished videos:", err);
	}
	return Response.json({ ...presented, finishedByClip });
}

export async function PUT(_request: AppRequest, { params }: RouteContext) {
	const parsed = parseSocialId((await params).socialId);
	if (!parsed.ok)
		return Response.json({ error: parsed.error }, { status: 400 });
	const { editor } = await socialEditorContext();
	if (!editor) {
		return Response.json(
			{ error: "Only the editor can create a plan" },
			{ status: 403 },
		);
	}
	const supabase = getServiceSupabase();
	const existing = await getSocialBoard(supabase, parsed.id);
	if (existing) return Response.json({ id: parsed.id, created: false });
	const { error } = await supabase.from("social_boards").insert({
		id: parsed.id,
		title: "",
		data: defaultSocialData(),
	});
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ id: parsed.id, created: true }, { status: 201 });
}

export async function PATCH(request: AppRequest, { params }: RouteContext) {
	const parsed = parseSocialId((await params).socialId);
	if (!parsed.ok)
		return Response.json({ error: parsed.error }, { status: 400 });

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { editor, userId } = await socialEditorContext();
	const role = editor ? "editor" : "viewer";
	const supabase = getServiceSupabase();
	const row = await getSocialBoard(supabase, parsed.id);
	if (!row) return Response.json({ error: "Not found" }, { status: 404 });

	if (body.op === "unlock") {
		const password = typeof body.password === "string" ? body.password : "";
		const matches = await planPasswordMatches(row.data, password);
		if (!matches) {
			return Response.json(
				{ error: "That password is not right." },
				{ status: 401 },
			);
		}
		try {
			return Response.json(
				{ ok: true },
				{ headers: { "Set-Cookie": planUnlockCookieHeader(parsed.id) } },
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Could not unlock";
			return Response.json({ error: message }, { status: 500 });
		}
	}

	if (await planPasswordRequired(row.data)) {
		const cookie = request.cookies.get(PLAN_UNLOCK_COOKIE)?.value;
		if (!planUnlockGranted(cookie, parsed.id)) {
			return Response.json(
				{ error: "This plan needs a password." },
				{ status: 401 },
			);
		}
	}

	if (body.op === "rename" || body.op === "setLink") {
		if (!userId) {
			return Response.json(
				{ error: "Only the pipeline owner can change this link" },
				{ status: 403 },
			);
		}
		const title =
			typeof body.title === "string" ? body.title.slice(0, 200) : row.title;
		const slug =
			body.op === "setLink" && typeof body.slug === "string"
				? body.slug
				: parsed.id;
		try {
			const linked = await setSocialPlanLink({
				userId,
				fromSlug: parsed.id,
				slug,
				title,
				data: row.data,
			});
			return Response.json(await presentSaved(supabase, linked.slug, editor, userId));
		} catch (err) {
			const status = err instanceof SocialPipelineError ? err.status : 400;
			const message =
				err instanceof Error ? err.message : "Could not save the link";
			return Response.json({ error: message }, { status });
		}
	}

	if (body.op === "copyTranscript") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const source = row.data.sources.find((s) => s.id === body.sourceId);
		if (!source)
			return Response.json({ error: "Source not found" }, { status: 404 });
		const fromProvider =
			typeof body.fromProvider === "string" ? body.fromProvider : "";
		const fromFileId =
			typeof body.fromFileId === "string" ? body.fromFileId : "";
		if (!fromProvider || !fromFileId) {
			return Response.json(
				{ error: "fromProvider and fromFileId are required" },
				{ status: 400 },
			);
		}
		// The browser names the file, so its words are copied only for someone who may read them.
		if (!(await listReadableTranscriptFileIds(supabase, userId, fromProvider, [fromFileId])).has(fromFileId)) {
			return Response.json({ error: "No completed transcript for that file" }, { status: 404 });
		}
		try {
			const copied = await copyTranscriptToSocialBoard({
				boardSourceId: source.id,
				fromProvider,
				fromFileId,
				filename: source.name,
				userId,
			});
			return Response.json(copied);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Copy failed";
			return Response.json({ error: message }, { status: 400 });
		}
	}

	if (body.op === "postClip") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const clipId = typeof body.clipId === "string" ? body.clipId : "";
		const channelId = typeof body.channelId === "string" ? body.channelId : "";
		try {
			const posted = await postSocialClip({
				userId,
				data: row.data,
				clipId,
				channelId,
			});
			const marked = applySocialOp(
				row.data,
				{
					op: "markPosted",
					clipId,
					channelId,
					ghlPostId: posted.ghlPostId,
					postedAt: new Date().toISOString(),
				},
				"editor",
			);
			if (!marked.ok) {
				return Response.json(
					{ error: marked.error },
					{ status: marked.status },
				);
			}
			await saveSocialBoard(parsed.id, marked.data);
			return Response.json(await presentSaved(supabase, parsed.id, true, userId));
		} catch (err) {
			const status = (err as { status?: number }).status ?? 400;
			const message = err instanceof Error ? err.message : "Post failed";
			return Response.json({ error: message }, { status });
		}
	}

	if (body.op === "startTranscribe") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const source = row.data.sources.find((s) => s.id === body.sourceId);
		if (!source?.url) {
			return Response.json({ error: "Source not found" }, { status: 404 });
		}
		try {
			const outcome = await dispatchBrowserJob({
				userId,
				tool: "source_transcribe",
				args: {
					provider: SOCIAL_BOARD_PROVIDER,
					fileId: source.id,
					url: source.url,
					mediaType: "video",
					name: source.name,
				},
				handoff: true,
				// The plan's editor, on a source of the plan.
				fileChecked: true,
			});
			return Response.json({ available: true, outcome });
		} catch (err) {
			const message = err instanceof Error ? err.message : "Transcribe failed";
			return Response.json({ error: message }, { status: 503 });
		}
	}

	if (body.op === "startExport" || body.op === "startExportRender") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const clip = row.data.clips.find((c) => c.id === body.clipId);
		if (!clip?.templateId) {
			return Response.json(
				{ error: "This clip has no template" },
				{ status: 400 },
			);
		}
		const tool =
			body.op === "startExport" ? "editor_open" : "editor_export_video";
		const args: Record<string, unknown> =
			tool === "editor_open"
				? { templateId: clip.templateId, preferContainer: true }
				: { preferContainer: true, __workerOnly: true };
		try {
			const outcome = await dispatchBrowserJob({
				userId,
				tool,
				args,
				handoff: true,
			});
			return Response.json({ available: true, outcome });
		} catch (err) {
			const message = err instanceof Error ? err.message : "Export failed";
			return Response.json({ error: message }, { status: 503 });
		}
	}

	if (body.op === "incorporateChanges") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const clip = row.data.clips.find((c) => c.id === body.clipId);
		if (!clip)
			return Response.json({ error: "Clip not found" }, { status: 404 });
		const channelId = typeof body.channelId === "string" ? body.channelId : "";
		const copy = channelId ? resolveCopy(clip, channelId) : clip.baseCopy;
		const comments = clip.comments.map(
			(item) => `${item.authorName}: ${item.body}`,
		);
		let onScreenText: string[] = [];
		if (clip.templateId) {
			const { data: template } = await supabase
				.from("shotstack_templates")
				.select("edit")
				.eq("id", clip.templateId)
				.maybeSingle();
			onScreenText = collectEditText(template?.edit);
		}
		try {
			const draft = await reviseClipWithQwen({
				userId,
				title: copy.title || clip.title,
				description: copy.description,
				hashtags: copy.hashtags,
				comments,
				onScreenText,
			});
			let templateId = clip.templateId;
			if (clip.templateId) {
				templateId = await cloneSocialTemplate({
					userId,
					templateId: clip.templateId,
					name: draft.title || clip.title,
					replacements: draft.replacements,
				});
			}
			const applied = applySocialOp(
				row.data,
				{
					op: "addRevision",
					clipId: clip.id,
					channelId,
					title: draft.title || copy.title || clip.title,
					description: draft.description,
					hashtags: draft.hashtags,
					templateId,
					note: draft.note,
					authorName: "Qwen",
				},
				"editor",
			);
			if (!applied.ok) {
				return Response.json(
					{ error: applied.error },
					{ status: applied.status },
				);
			}
			await saveSocialBoard(parsed.id, applied.data);
			return Response.json(await presentSaved(supabase, parsed.id, true, userId));
		} catch (err) {
			const unavailable = err instanceof Qwen9ChatUnavailableError;
			const message = err instanceof Error ? err.message : "Revision failed";
			return Response.json(
				{ error: message },
				{ status: unavailable ? 503 : 400 },
			);
		}
	}

	if (body.op === "assembleClipPieces") {
		if (!editor || !userId) {
			return Response.json(
				{ error: "Only the editor can do that" },
				{ status: 403 },
			);
		}
		const pieces = readSocialPieces(body.pieces);
		if (pieces.length < 2) return Response.json({ clips: null });
		try {
			const clips = await assembleSocialClipPieces({ userId, pieces });
			return Response.json({ clips });
		} catch (err) {
			const unavailable = err instanceof Qwen9ChatUnavailableError;
			const message =
				err instanceof Error ? err.message : "Could not group the pieces";
			return Response.json(
				{ clips: null, error: message },
				{ status: unavailable ? 503 : 400 },
			);
		}
	}

	if (body.op === "saveVersion") {
		// Writes a template into the owner's account: a session is the minimum.
		if (!userId) {
			return Response.json({ error: "Sign in to save a version" }, { status: 401 });
		}
		const clipId = typeof body.clipId === "string" ? body.clipId : "";
		const authorName =
			typeof body.authorName === "string" ? body.authorName.trim() : "";
		const editedTemplateId =
			typeof body.editedTemplateId === "string" ? body.editedTemplateId : "";
		const edit = body.edit;
		if (!authorName) {
			return Response.json({ error: "Name is required" }, { status: 400 });
		}
		if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
			return Response.json(
				{ error: "That edit could not be saved" },
				{ status: 400 },
			);
		}
		const clip = row.data.clips.find((item) => item.id === clipId);
		if (!clip || !clipHasTemplate(clip, editedTemplateId)) {
			return Response.json(
				{ error: "This clip has no template" },
				{ status: 404 },
			);
		}
		try {
			const templateId = await saveSocialTemplateEdit({
				templateId: editedTemplateId,
				name: `${authorName} · ${clip.title || "version"}`.slice(0, 160),
				edit: edit as Record<string, unknown>,
				userId,
				editor,
				pipelineLinks: row.data.pipelineLinks,
			});
			const applied = applySocialOp(
				row.data,
				{
					op: "addRevision",
					clipId,
					templateId,
					editedTemplateId,
					authorName,
				},
				"editor",
			);
			if (!applied.ok) {
				return Response.json(
					{ error: applied.error },
					{ status: applied.status },
				);
			}
			await saveSocialBoard(parsed.id, applied.data);
			return Response.json(await presentSaved(supabase, parsed.id, editor, userId));
		} catch (err) {
			const message =
				err instanceof Error ? err.message : "Could not save the version";
			const status = (err as { status?: number }).status ?? 400;
			return Response.json({ error: message }, { status });
		}
	}

	if (body.op === "importToPipeline") {
		if (!userId) {
			return Response.json(
				{ error: "A paying account can add this plan to its pipelines" },
				{ status: 403 },
			);
		}
		try {
			const imported = await importSocialPlanToPipeline({
				userId,
				slug: parsed.id,
				title: row.title,
				data: row.data,
			});
			const updated = await getSocialBoard(supabase, parsed.id);
			return Response.json({
				...(await presentForCaller(updated!, editor, userId)),
				pipelineId: imported.pipelineId,
				updatedPipeline: imported.updated,
			});
		} catch (err) {
			const status = err instanceof SocialPipelineError ? err.status : 400;
			const message =
				err instanceof Error ? err.message : "Could not add the plan";
			return Response.json({ error: message }, { status });
		}
	}

	const seeHidden = await canManageHiddenContentLinks(userId, row.data);
	const applied = applySocialOp(row.data, body, role, {
		purgeContentLinks:
			seeHidden &&
			body.op === "removeContentLink" &&
			row.data.contentLinks.some(
				(link) => link.id === body.id && link.hidden,
			),
	});
	if (!applied.ok) {
		return Response.json({ error: applied.error }, { status: applied.status });
	}
	await saveSocialBoard(parsed.id, applied.data);
	return Response.json(await presentSaved(supabase, parsed.id, editor, userId));
}

async function presentForCaller(
	row: NonNullable<Awaited<ReturnType<typeof getSocialBoard>>>,
	editor: boolean,
	userId: string | null,
) {
	const seeHidden = await canManageHiddenContentLinks(userId, row.data);
	return presentBoard(row, editor, seeHidden);
}

async function presentSaved(
	supabase: ReturnType<typeof getServiceSupabase>,
	id: string,
	editor: boolean,
	userId: string | null,
) {
	const updated = await getSocialBoard(supabase, id);
	if (updated) {
		try {
			await syncSocialPlanToPipelines({
				slug: updated.id,
				title: updated.title,
				data: updated.data,
			});
		} catch (err) {
			console.error("[/api/social] pipeline sync:", err);
		}
	}
	return {
		...(await presentForCaller(updated!, editor, userId)),
		slug: updated?.id ?? id,
	};
}
