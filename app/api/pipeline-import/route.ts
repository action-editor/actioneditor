import { after, type AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { listReadableTranscriptFileIds } from "@/lib/media/access";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { type FileImportPayload, importFileData } from "@/lib/pipeline/bundle/file-import";
import { exportWebSources, importWebSources } from "@/lib/pipeline/bundle/web-import";
import { readWebSources } from "@/lib/pipeline/bundle/web-sources";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE } from "@/lib/storage/post-media";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 300;

/**
 * POST /api/pipeline-import
 *
 * Moving a pipeline into an account, one file's data at a time
 * (packages/actioneditor-editor/services/pipeline-transfer.ts). A file's transcript
 * and vision index with its vectors can be tens of megabytes, past what a
 * request body takes, so the browser puts it in storage first:
 *
 *   { stage: true }                      → { path, signedUrl, token }
 *     a signed upload to a private object under this account's folder
 *   { path, provider, fileId, sourceId?, pipelineId? }
 *     → { ok, sections, failed }
 *     reads the object, writes its sections onto the file
 *     (lib/pipeline/bundle/file-import.ts) and deletes the object.
 *   { path, webSourcesFor: pipelineId }
 *     → { ok, feeds, items, sites, pages, failed } (old id → new id pairs)
 *     reads staged feeds and websites (lib/pipeline/bundle/web-sources.ts)
 *     and writes them, every kept item and page included, onto a pipeline
 *     the person may edit (lib/pipeline/bundle/web-import.ts).
 *   { exportWebSources: pipelineId }     → { url, path } or { empty: true }
 *     the pipeline's feeds and websites as a JSON object, for a download;
 *     { removeStaged: path } removes it once the browser has read it.
 *
 * The file must be one the person can reach: the browser uploads the video
 * to their storage before it sends the data.
 */

const STAGE_PREFIX = "pipeline-import";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

async function accessError(supabase: ReturnType<typeof getServiceSupabase>, pipelineId: string, userId: string, role: "viewer" | "editor") {
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, role);
		return null;
	} catch (e) {
		if (e instanceof PipelineAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	const bucket = supabaseBucket(POST_MEDIA_BUCKET_PRIVATE, supabase);
	const drop = (p: string) => bucket.remove([p]).catch(() => undefined);

	if (body.stage === true) {
		const path = `${STAGE_PREFIX}/${userId}/${crypto.randomUUID()}.json`;
		try {
			const { signedUrl, token } = await bucket.signUpload(path);
			return Response.json({ path, signedUrl, token });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : "Could not make an upload address" }, { status: 500 });
		}
	}

	const exportFor = text(body.exportWebSources);
	if (exportFor) {
		const denied = await accessError(supabase, exportFor, userId, "viewer");
		if (denied) return denied;
		const web = await exportWebSources(supabase, exportFor);
		if (!web.feeds.length && !web.sites.length) return Response.json({ empty: true });
		const out = `${STAGE_PREFIX}/${userId}/${crypto.randomUUID()}.json`;
		try {
			await bucket.upload(out, new Blob([JSON.stringify(web)], { type: "application/json" }), { contentType: "application/json" });
			return Response.json({ url: await bucket.signRead(out, 600), path: out });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : "Could not stage the export" }, { status: 500 });
		}
	}

	// The browser has read an export: it is removed.
	const done = text(body.removeStaged);
	if (done) {
		if (!done.startsWith(`${STAGE_PREFIX}/${userId}/`) || done.includes("..")) {
			return Response.json({ error: "Not your upload" }, { status: 403 });
		}
		await drop(done);
		return Response.json({ ok: true });
	}

	const path = text(body.path);
	const webFor = text(body.webSourcesFor);
	if (path && webFor) {
		if (!path.startsWith(`${STAGE_PREFIX}/${userId}/`) || path.includes("..")) {
			return Response.json({ error: "Not your upload" }, { status: 403 });
		}
		let ownerId: string;
		try {
			ownerId = (await assertPipelineAccess(supabase, webFor, userId, "editor")).ownerId;
		} catch (e) {
			if (e instanceof PipelineAccessError) return Response.json({ error: e.message }, { status: e.status });
			throw e;
		}
		const read = await bucket.text(path).then(
			(t) => ({ t }),
			(e: unknown) => ({ error: e instanceof Error ? e.message : "The staged data was not found" }),
		);
		if ("error" in read) return Response.json({ error: read.error }, { status: 404 });
		let raw: unknown;
		try {
			raw = JSON.parse(read.t);
		} catch {
			await drop(path);
			return Response.json({ error: "The staged data is not JSON" }, { status: 400 });
		}
		const result = await importWebSources(supabase, ownerId, webFor, readWebSources(raw));
		await drop(path);
		return Response.json({ ok: result.failed.length === 0, ...result });
	}

	const provider = text(body.provider);
	const fileId = text(body.fileId);
	const sourceId = text(body.sourceId) || null;
	const pipelineId = text(body.pipelineId) || null;
	if (!path || !provider || !fileId) {
		return Response.json({ error: "path, provider and fileId required" }, { status: 400 });
	}
	// Only an object this account staged.
	if (!path.startsWith(`${STAGE_PREFIX}/${userId}/`) || path.includes("..")) {
		return Response.json({ error: "Not your upload" }, { status: 403 });
	}
	const readable = await listReadableTranscriptFileIds(supabase, userId, provider, [fileId], sourceId);
	if (!readable.has(fileId)) {
		return Response.json({ error: "That file is not one you can reach" }, { status: 403 });
	}

	const read = await bucket.text(path).then(
		(t) => ({ t }),
		(e: unknown) => ({ error: e instanceof Error ? e.message : "The staged data was not found" }),
	);
	if ("error" in read) return Response.json({ error: read.error }, { status: 404 });
	let staged: Partial<FileImportPayload>;
	try {
		staged = JSON.parse(read.t) as Partial<FileImportPayload>;
	} catch {
		await drop(path);
		return Response.json({ error: "The staged data is not JSON" }, { status: 400 });
	}
	// The file is the one the request names, whatever the object says.
	const payload: FileImportPayload = {
		...staged,
		provider,
		fileId,
		sourceId,
		name: text(staged.name) || fileId,
	};
	const result = await importFileData(supabase, userId, payload, { pipelineId });
	await drop(path);

	if (result.transcriptDone) {
		after(async () => {
			await recordsAfterPass(supabase, [{ provider, fileId }], "pipeline import");
			const { ensureFileCards } = await import("@/lib/cards/store");
			await ensureFileCards(supabase, userId, { provider, fileId, name: payload.name });
		});
	}
	return Response.json({ ok: result.failed.length === 0, sections: result.sections, failed: result.failed });
}
