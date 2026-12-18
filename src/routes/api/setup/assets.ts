import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { HELD_FOLDER, heldMarkerName, LEGACY_MANIFEST, pendingEditorFiles } from "@/lib/setup/editor-files";
import { checkSetupAccess } from "@/lib/admin/session";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import manifest from "@/scripts/tanstack/remote-assets.json";

/**
 * Setup step for an install on HighLevel AI Studio (docs/self-host-ai-studio.md):
 * puts the editor's heavy files (scripts/tanstack/remote-assets.json, the
 * `remote` list of asset-split.json) into this install's own Cloud storage,
 * public bucket `assets`, where the build loads them from
 * (PUBLIC_ASSET_ORIGIN, set by scripts/tanstack/ai-studio-export.mjs).
 *
 *   GET                  what is still to copy: { total, pending: [path], … }
 *   POST {paths: […]}    copy up to 4 files
 *
 * Both need the header `x-setup-token` equal to the SETUP_TOKEN secret, of at
 * least 32 characters (lib/setup/setup-token.ts: without one, every caller gets
 * the same 401; wrong tokens are limited per address). It uses Cloud's own server key, which
 * AI Studio puts on the server, and needs no sign-in: a new install has no
 * users yet. Files come from ASSET_SOURCE (a URL prefix; default: the public
 * Hugging Face dataset actioneditor/editor-files) and each is checked against the SHA-256 in the
 * manifest before it is stored, so a source cannot hand over a different file.
 * Each copied file leaves a marker in the bucket's `_held/` folder
 * (lib/setup/editor-files.ts): running the step again after an update copies
 * only the files that changed.
 */

const BUCKET = "assets";
/** Action Editor's public copy on Hugging Face (scripts/tanstack/publish-editor-files.py). */
const DEFAULT_SOURCE = "https://huggingface.co/datasets/actioneditor/editor-files/resolve/main";
const MAX_PATHS = 4;

type ManifestFile = { path: string; size: number; sha256: string };
const FILES = new Map((manifest as { files: ManifestFile[] }).files.map((f) => [f.path, f]));

const TYPES: Record<string, string> = {
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	wasm: "application/wasm",
	json: "application/json",
	md: "text/markdown; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	png: "image/png",
	gif: "image/gif",
	ttf: "font/ttf",
	vrm: "model/gltf-binary",
	gz: "application/gzip",
};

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

/** The storage of this install's Cloud project, or a Response saying why not. */
async function openStorage(request: Request) {
	const refused = await checkSetupAccess(request);
	if (refused) return json(refused.body, refused.status);
	// Cloud's own project, which AI Studio puts on the server at run time.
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

/** The old single list of held files, from installs set up before the markers (read only). */
async function readLegacyManifest(client: SupabaseClient): Promise<Record<string, string>> {
	try {
		const bytes = await supabaseBucket(BUCKET, client).read(LEGACY_MANIFEST);
		return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as Record<string, string>) : {};
	} catch {
		return {};
	}
}

/** The markers in `_held/`: a listing, current at once (a read of one object can be stale). */
async function readMarkers(client: SupabaseClient): Promise<Set<string>> {
	const storage = supabaseBucket(BUCKET, client);
	const names = new Set<string>();
	for (let offset = 0; ; offset += 1000) {
		const page = await storage.list(HELD_FOLDER, { limit: 1000, offset });
		for (const entry of page) names.add(entry.name);
		if (page.length < 1000) return names;
	}
}

function source(): string {
	return (process.env.ASSET_SOURCE || DEFAULT_SOURCE).replace(/\/+$/, "");
}

export const Route = createFileRoute("/api/setup/assets")({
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
				const legacy = await readLegacyManifest(opened.client);
				const pending = (await pendingEditorFiles([...FILES.values()], markers, legacy)).map((f) => f.path);
				const bytes = pending.reduce((n, p) => n + (FILES.get(p)?.size ?? 0), 0);
				return json({
					total: FILES.size,
					pending,
					pendingBytes: bytes,
					source: source(),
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
				if (unknown.length) return json({ error: "Not in the list of editor files.", unknown }, 400);

				const storage = supabaseBucket(BUCKET, opened.client);
				const from = source();
				const results: Array<{ path: string; bytes?: number; error?: string }> = [];
				for (const path of paths) {
					const want = FILES.get(path) as ManifestFile;
					try {
						const resp = await fetch(`${from}/${path.split("/").map(encodeURIComponent).join("/")}`);
						if (!resp.ok) throw new Error(`the source answered ${resp.status}`);
						const bytes = await resp.arrayBuffer();
						if ((await sha256(bytes)) !== want.sha256) throw new Error("the source's copy differs from this version's file");
						const ext = path.split(".").pop()?.toLowerCase() ?? "";
						await storage.upload(path, bytes, {
							contentType: TYPES[ext] ?? "application/octet-stream",
							cacheControl: "31536000",
							upsert: true,
						});
						// The file first, then its marker: a marker never names a file that is not there.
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
