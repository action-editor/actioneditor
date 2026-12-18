import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { HELD_FOLDER, heldMarkerName, pendingEditorFiles } from "@/lib/setup/editor-files";
import { checkSetupAccess } from "@/lib/admin/session";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import manifest from "@/scripts/tanstack/browser-model-files.json";

/**
 * Setup step for an install on HighLevel AI Studio: puts the model files the browser loads from
 * this install's own Cloud storage, public bucket `models`, into place
 * (scripts/tanstack/browser-model-files.json): the talking-portrait pack
 * (packages/actioneditor-editor/services/browser-ai/model-bases.ts) and the nudity check's model
 * (packages/actioneditor-editor/services/browser-nudenet/client.ts). Both read
 * `${PUBLIC_SUPABASE_URL}/storage/v1/object/public/models/…`.
 *
 *   GET                  what is still to copy: { total, pending: [path], … }
 *   POST {paths: [path]} copy one file (up to 50 MB: one per call keeps a Worker's memory in bounds)
 *
 * Access, Cloud's own server key and the `_held/` markers work as in ./assets.ts. Each file
 * comes from its pinned Hugging Face URL in the list and is checked against the list's SHA-256
 * before it is stored.
 */

const BUCKET = "models";
const MAX_PATHS = 1;

type ModelFile = { path: string; source: string; size: number; sha256: string };
const FILES = new Map((manifest as { files: ModelFile[] }).files.map((f) => [f.path, f]));

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function openStorage(request: Request) {
	const refused = await checkSetupAccess(request);
	if (refused) return json(refused.body, refused.status);
	const url = process.env.SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) return json({ error: "Turn on Cloud for this project first." }, 503);
	const client: SupabaseClient = createClient(url, key, { auth: { persistSession: false } });
	return { client, publicBase: `${url.replace(/\/+$/, "")}/storage/v1/object/public/${BUCKET}` };
}

async function ensureBucket(client: SupabaseClient): Promise<string | null> {
	const { data } = await client.storage.getBucket(BUCKET);
	if (data) return data.public ? null : `The bucket "${BUCKET}" exists but is not public. Make it public in Cloud → Storage.`;
	const { error } = await client.storage.createBucket(BUCKET, { public: true });
	return error ? `Could not create the bucket "${BUCKET}": ${error.message}` : null;
}

async function readMarkers(client: SupabaseClient): Promise<Set<string>> {
	const storage = supabaseBucket(BUCKET, client);
	const names = new Set<string>();
	for (let offset = 0; ; offset += 1000) {
		const page = await storage.list(HELD_FOLDER, { limit: 1000, offset });
		for (const entry of page) names.add(entry.name);
		if (page.length < 1000) return names;
	}
}

export const Route = createFileRoute("/api/setup/models")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const opened = await openStorage(request);
				if (opened instanceof Response) return opened;
				const bucketError = await ensureBucket(opened.client);
				if (bucketError) return json({ error: bucketError }, 500);
				let markers: Set<string>;
				try {
					markers = await readMarkers(opened.client);
				} catch (e) {
					return json({ error: `Could not read what the bucket holds: ${e instanceof Error ? e.message : String(e)}` }, 500);
				}
				const pending = (await pendingEditorFiles([...FILES.values()], markers)).map((f) => f.path);
				return json({
					total: FILES.size,
					pending,
					pendingBytes: pending.reduce((n, p) => n + (FILES.get(p)?.size ?? 0), 0),
					source: "https://huggingface.co",
					destination: opened.publicBase,
					batch: MAX_PATHS,
				});
			},
			POST: async ({ request }) => {
				const opened = await openStorage(request);
				if (opened instanceof Response) return opened;
				const body = (await request.json().catch(() => null)) as { paths?: unknown } | null;
				const paths = Array.isArray(body?.paths) ? body.paths.filter((p): p is string => typeof p === "string") : [];
				if (paths.length === 0 || paths.length > MAX_PATHS) return json({ error: `Send 1 to ${MAX_PATHS} paths.` }, 400);
				const unknown = paths.filter((p) => !FILES.has(p));
				if (unknown.length) return json({ error: "Not in the list of model files.", unknown }, 400);

				const storage = supabaseBucket(BUCKET, opened.client);
				const results: Array<{ path: string; bytes?: number; error?: string }> = [];
				for (const path of paths) {
					const want = FILES.get(path) as ModelFile;
					try {
						const resp = await fetch(want.source);
						if (!resp.ok) throw new Error(`Hugging Face answered ${resp.status}`);
						const bytes = await resp.arrayBuffer();
						if ((await sha256(bytes)) !== want.sha256) throw new Error("the downloaded file differs from the pinned version");
						await storage.upload(path, bytes, {
							contentType: path.endsWith(".json") ? "application/json" : "application/octet-stream",
							cacheControl: "31536000",
							upsert: true,
						});
						await storage.upload(`${HELD_FOLDER}/${await heldMarkerName(want)}`, new Blob(["1"]), {
							contentType: "text/plain",
							cacheControl: "0",
							upsert: true,
						});
						results.push({ path, bytes: bytes.byteLength });
					} catch (e) {
						results.push({ path, error: e instanceof Error ? e.message : String(e) });
					}
				}
				return json({ results });
			},
		},
	},
});
