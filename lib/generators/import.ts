/**
 * Copy a file out of a person's third-party AI account into their library (My Files), stamped
 * with where it came from (lib/media/provenance.ts).
 *
 * Where it goes is where a generated clip goes (lib/mcp/persist-generated.ts): the bytes through
 * `uploadForUser` (the person's own HighLevel location, else their folder of the shared one, else
 * Supabase when HighLevel fails), filed in the ledger as `generated`, and a `library_items` row in
 * their own library (`users.library_id`). Unlike a clip our GPUs made, the storage cap is checked:
 * nothing of ours was spent, so a full account is refused (`storage_full`).
 *
 * The vendor's file address is a third party's word, so it is read like an address a stranger
 * typed: https only, public addresses only, each redirect checked again, the request sent to the
 * address that was checked (requestPublicUrl, lib/rss/public-url.ts). The storage uploaders take
 * the whole file as bytes, so the copy cannot be streamed through: it is read into memory up to
 * {@link PROVIDER_IMPORT_MAX_BYTES} and refused past that (`too_large`), from the Content-Length
 * when the vendor sends one and from the bytes counted when it does not.
 *
 * Importing the same entry twice gives the row made the first time (`alreadyImported: true`).
 * The marker is `library_items.source_meta.providerItem` ("<provider>:<kind>:<id>"), looked up
 * in the person's own library: deleting the row lets the entry be imported again.
 *
 * A file whose provenance could not be written gets no library row: an imported file with no
 * stamp would read as a plain upload and pass the training check.
 *
 * Server only.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration } from "@/integrations/index";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { uploadForUser } from "@/lib/my-files/upload";
import { mapProviderError } from "@/lib/generators/provider-errors";
import { generatorProvider } from "@/lib/generators/registry";
import type { FetchLike, GeneratorProvider, ProviderErrorCode, ProviderImportFile } from "@/lib/generators/types";
import { recordProvenance } from "@/lib/media/provenance";
import { getProviderSecrets, markProviderNeedsReconnect } from "@/lib/credentials/provider-credentials";
import { PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";
import { StorageFullError } from "@/lib/storage/usage";
import { isHighLevelFileHost } from "@/lib/storage/urls";
import { bytesUpTo, SERVER_COPY_MAX_BYTES, SERVER_COPY_TIMEOUT_MS, UrlReadError } from "@/lib/util/url-bytes";

export interface ImportedProviderFile {
	/** The library row, as other tools address it. */
	mediaId: string | null;
	url: string;
	name: string;
	mediaType: "image" | "video" | "audio";
	mime: string;
}

export type ImportProviderResult =
	| { ok: true; file: ImportedProviderFile; alreadyImported: boolean }
	| {
			ok: false;
			code: "not_connected" | "unknown_provider" | "not_importable" | "storage_full" | "too_large" | "provider_error" | "failed";
			message: string;
			/** With `provider_error`: what the vendor's refusal was, so a route can answer the right status. */
			providerCode?: ProviderErrorCode;
	  };

/**
 * The most one imported file may be: what our server reads for a copy of someone else's file
 * (lib/util/url-bytes.ts, 400 MB). The bytes are held about twice while they upload.
 */
export const PROVIDER_IMPORT_MAX_BYTES = SERVER_COPY_MAX_BYTES;

/** Redirects followed on a download, each checked like the first address. */
const MAX_REDIRECTS = 5;

/** Stand-ins for everything outside this file, under the names of what they replace. Tests only. */
export interface ProviderImportDeps {
	generatorProvider?: (id: string) => GeneratorProvider | null;
	/** The provider's name as a person reads it ("HeyGen"): the default folder's name. */
	providerLabel?: (id: string) => string;
	getProviderSecrets?: typeof getProviderSecrets;
	markProviderNeedsReconnect?: typeof markProviderNeedsReconnect;
	/** Handed to the adapter, so no test calls a vendor. */
	fetchImpl?: FetchLike;
	/** One checked request for the file's bytes. */
	requestPublicUrl?: typeof requestPublicUrl;
	uploadForUser?: typeof uploadForUser;
	recordProvenance?: typeof recordProvenance;
	maxBytes?: number;
	timeoutMs?: number;
}

type Failure = Extract<ImportProviderResult, { ok: false }>;

const fail = (code: Failure["code"], message: string, providerCode?: ProviderErrorCode): Failure => ({
	ok: false,
	code,
	message,
	...(providerCode ? { providerCode } : {}),
});

const MB = 1024 * 1024;

function labelOf(provider: string, deps: ProviderImportDeps): string {
	return deps.providerLabel?.(provider) ?? getIntegration(provider)?.label ?? provider;
}

const EXT_BY_MIME: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"audio/mpeg": "mp3",
	"audio/mp4": "m4a",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/ogg": "ogg",
	"audio/webm": "weba",
	"audio/flac": "flac",
};

const MIME_BY_EXT: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
	gif: "image/gif",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	ogg: "audio/ogg",
	flac: "audio/flac",
};

const bareMime = (raw: string | null | undefined) => (raw ?? "").split(";")[0].trim().toLowerCase();

/** `image`, `video` or `audio` from a mime, or null for anything a library row cannot hold. */
export function mediaTypeOfMime(mime: string): "image" | "video" | "audio" | null {
	const m = bareMime(mime);
	// A picture that can carry script is not taken as a picture.
	if (m === "image/svg+xml") return null;
	if (m.startsWith("image/")) return "image";
	if (m.startsWith("video/")) return "video";
	if (m.startsWith("audio/")) return "audio";
	return null;
}

/**
 * The mime a file is stored under: what the adapter said, else what the download answered, else
 * what the name or the address ends in. Null when none of them is a picture, a clip or a sound.
 */
export function importMime(file: Pick<ProviderImportFile, "mime" | "name" | "url">, answered?: string | null): string | null {
	for (const candidate of [file.mime, answered]) {
		const m = bareMime(candidate);
		if (m && mediaTypeOfMime(m)) return m;
	}
	let path = "";
	try {
		path = new URL(file.url).pathname;
	} catch {
		// The address is refused later; the name may still say what the file is.
	}
	for (const name of [file.name, path]) {
		const ext = /\.([a-z0-9]{2,5})$/i.exec(name ?? "")?.[1]?.toLowerCase();
		if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
	}
	return null;
}

/** A display name and a storage filename (ASCII, with the mime's extension) from the vendor's name. */
export function importNames(rawName: string, mime: string, fallback: string): { display: string; filename: string } {
	const display = (rawName ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120) || fallback;
	const ext = EXT_BY_MIME[mime] ?? mime.split("/")[1]?.replace(/[^a-z0-9]/g, "").slice(0, 5) ?? "bin";
	const stem =
		display
			.replace(/\.[a-z0-9]{2,5}$/i, "")
			.normalize("NFKD")
			.replace(/[^a-zA-Z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.toLowerCase()
			.slice(0, 60) || "file";
	return { display, filename: `${stem}-${Date.now()}.${ext}` };
}

type Download = { ok: true; bytes: ArrayBuffer; contentType: string | null } | Failure;

/**
 * The file's bytes, or why not. https only at every hop, public addresses only (the check is
 * requestPublicUrl's), at most `cap` bytes. The adapter's headers (which may carry the key) go
 * only to the host the adapter named: a redirect to another host is followed without them.
 */
async function downloadProviderFile(file: ProviderImportFile, label: string, deps: ProviderImportDeps): Promise<Download> {
	const cap = deps.maxBytes ?? PROVIDER_IMPORT_MAX_BYTES;
	const request = deps.requestPublicUrl ?? requestPublicUrl;
	const refused = () => fail("not_importable", `${label} gave an address for this file that cannot be read from here, so it was not copied.`);
	const tooLarge = () => fail("too_large", `This file is over ${Math.round(cap / MB)} MB, the most that can be copied into your library.`);
	const unanswered = () => fail("provider_error", `${label} did not send the file. Try again.`, "unavailable");

	let current: URL;
	try {
		current = new URL(file.url);
	} catch {
		return refused();
	}
	const origin = current.origin;
	const signal = AbortSignal.timeout(deps.timeoutMs ?? SERVER_COPY_TIMEOUT_MS);

	let res: Response | null = null;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		if (current.protocol !== "https:") return refused();
		const headers = file.headers && current.origin === origin ? file.headers : undefined;
		let answer: Response;
		try {
			answer = await request(current, { signal, ...(headers ? { headers } : {}) });
		} catch (err) {
			if (err instanceof PublicUrlRefused) return refused();
			return unanswered();
		}
		const location = [301, 302, 303, 307, 308].includes(answer.status) ? answer.headers.get("location") : null;
		if (!location) {
			res = answer;
			break;
		}
		await answer.body?.cancel().catch(() => {});
		try {
			current = new URL(location, current);
		} catch {
			return refused();
		}
	}
	if (!res) return refused();
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		if (res.status === 404 || res.status === 410 || res.status === 403) {
			return fail("provider_error", `${label} no longer has this file at the address it gave. Try again.`, "not_found");
		}
		return unanswered();
	}
	const declared = Number(res.headers.get("content-length"));
	if (declared > cap) {
		await res.body?.cancel().catch(() => {});
		return tooLarge();
	}
	let bytes: ArrayBuffer;
	try {
		bytes = res.body ? await bytesUpTo(res.body, cap) : new ArrayBuffer(0);
	} catch (err) {
		if (err instanceof UrlReadError && err.reason === "too-large") return tooLarge();
		return unanswered();
	}
	if (bytes.byteLength === 0) return fail("provider_error", `${label} sent an empty file, so nothing was copied.`, "unavailable");
	return { ok: true, bytes, contentType: res.headers.get("content-type") };
}

/** The marker a second import finds: `library_items.source_meta.providerItem`. */
export function providerItemKey(provider: string, kind: string, id: string): string {
	return `${provider}:${kind}:${id}`;
}

interface LibraryRow {
	id: string;
	url: string;
	name: string;
	media_type: string;
	mime_type: string | null;
}

async function findImported(supabase: SupabaseClient, libraryId: string, userId: string, key: string): Promise<ImportedProviderFile | null> {
	const { data, error } = await supabase
		.from("library_items")
		.select("id, url, name, media_type, mime_type")
		.eq("library_id", libraryId)
		.eq("user_id", userId)
		.contains("source_meta", { providerItem: key })
		.order("created_at", { ascending: true })
		.limit(1);
	if (error) throw new Error(error.message);
	const row = (data as LibraryRow[] | null)?.[0];
	if (!row) return null;
	const mediaType = row.media_type === "video" || row.media_type === "audio" ? row.media_type : "image";
	return { mediaId: row.id, url: row.url, name: row.name, mediaType, mime: row.mime_type ?? "" };
}

/** The folder a file lands in: the one asked for when it is in this library, else the provider's own at the root, made on first use. */
async function importFolder(
	supabase: SupabaseClient,
	libraryId: string,
	userId: string,
	label: string,
	folderId: string | undefined,
): Promise<{ id: string } | Failure> {
	const wanted = folderId?.trim();
	if (wanted) {
		const { data } = await supabase.from("library_folders").select("id").eq("id", wanted).eq("library_id", libraryId).maybeSingle();
		if (!data) return fail("failed", "That folder is not in your library.");
		return { id: data.id as string };
	}
	const { data: existing } = await supabase
		.from("library_folders")
		.select("id")
		.eq("library_id", libraryId)
		.eq("name", label)
		.is("parent_id", null)
		.limit(1);
	const found = (existing as { id: string }[] | null)?.[0];
	if (found?.id) return { id: found.id };
	const { data: created, error } = await supabase
		.from("library_folders")
		.insert({ library_id: libraryId, name: label, parent_id: null, created_by: userId })
		.select("id")
		.single();
	if (error || !created) return fail("failed", "Could not make the folder for this file in your library.");
	return { id: created.id as string };
}

/** Import one entry of a browse list (`kind` + `id`) with the acting user's own key. */
export async function importProviderItem(
	opts: {
		supabase: SupabaseClient;
		userId: string;
		provider: string;
		kind: string;
		id: string;
		/** Library folder to put it in; default is the provider's own folder ("HeyGen"). */
		folderId?: string;
	},
	deps: ProviderImportDeps = {},
): Promise<ImportProviderResult> {
	const adapter = (deps.generatorProvider ?? generatorProvider)(opts.provider);
	if (!adapter) return fail("unknown_provider", "That AI account is not offered here.");
	const label = labelOf(opts.provider, deps);
	if (!opts.kind || !opts.id) return fail("not_importable", "Say which entry to import.");

	let secrets: Awaited<ReturnType<typeof getProviderSecrets>>;
	try {
		secrets = await (deps.getProviderSecrets ?? getProviderSecrets)(opts.supabase, opts.userId, opts.provider);
	} catch (err) {
		console.error("[provider-import] key read failed:", err instanceof Error ? err.message : err);
		return fail("failed", `Could not read your ${label} connection. Try again.`);
	}
	if (!secrets) return fail("not_connected", `Connect your ${label} account in Settings first.`);

	// Before the vendor is asked for anything: a second import costs no download.
	try {
		const libraryId = await ensureAccountLibraryId(opts.supabase, opts.userId);
		const existing = await findImported(opts.supabase, libraryId, opts.userId, providerItemKey(opts.provider, opts.kind, opts.id));
		if (existing) return { ok: true, file: existing, alreadyImported: true };
	} catch (err) {
		console.error("[provider-import] library read failed:", err instanceof Error ? err.message : err);
		return fail("failed", "Could not read your library. Try again.");
	}

	let file: ProviderImportFile;
	try {
		file = await adapter.resolveImport({ kind: opts.kind, id: opts.id }, secrets, deps.fetchImpl);
	} catch (err) {
		const mapped = mapProviderError(err, label, secrets);
		if (mapped.code === "bad_key") {
			await (deps.markProviderNeedsReconnect ?? markProviderNeedsReconnect)(opts.supabase, opts.userId, opts.provider, mapped.message).catch(() => {});
		}
		if (mapped.code === "unsupported") return fail("not_importable", mapped.message);
		return fail("provider_error", mapped.message, mapped.code === "provider_error" ? undefined : mapped.code);
	}

	return storeFile({ ...opts, file, model: opts.kind, item: { kind: opts.kind, id: opts.id } }, deps);
}

/**
 * Copy one file a provider made or holds into the user's storage and stamp it. Used by
 * importProviderItem and by job settling, so both count against the storage cap the same way.
 */
export async function storeProviderFile(
	opts: {
		supabase: SupabaseClient;
		userId: string;
		provider: string;
		file: ProviderImportFile;
		/** The provider's model or list kind, kept in the provenance row. */
		model?: string;
		jobId?: string;
		folderId?: string;
	},
	deps: ProviderImportDeps = {},
): Promise<ImportProviderResult> {
	return storeFile(opts, deps);
}

async function storeFile(
	opts: {
		supabase: SupabaseClient;
		userId: string;
		provider: string;
		file: ProviderImportFile;
		model?: string;
		jobId?: string;
		folderId?: string;
		/** The browse entry this file is, for the marker a second import finds. */
		item?: { kind: string; id: string };
	},
	deps: ProviderImportDeps,
): Promise<ImportProviderResult> {
	const { supabase, userId, provider, file } = opts;
	const label = labelOf(provider, deps);
	if (!userId) return fail("failed", "No account to store this file for.");

	let libraryId: string;
	try {
		libraryId = await ensureAccountLibraryId(supabase, userId);
	} catch (err) {
		console.error("[provider-import] library read failed:", err instanceof Error ? err.message : err);
		return fail("failed", "Could not read your library. Try again.");
	}
	const folder = await importFolder(supabase, libraryId, userId, label, opts.folderId);
	if ("ok" in folder) return folder;

	const downloaded = await downloadProviderFile(file, label, deps);
	if (!downloaded.ok) return downloaded;

	const mime = importMime(file, downloaded.contentType);
	const mediaType = mime ? mediaTypeOfMime(mime) : null;
	if (!mime || !mediaType) return fail("not_importable", "This file is not a picture, a video or a sound, so it was not copied.");
	const names = importNames(file.name, mime, `${label} ${mediaType}`);

	let uploaded: Awaited<ReturnType<typeof uploadForUser>>;
	try {
		uploaded = await (deps.uploadForUser ?? uploadForUser)({
			internalUserId: userId,
			filename: names.filename,
			contentType: mime,
			bytes: downloaded.bytes,
			// Something made for the person by a provider: their own storage for outputs.
			role: "output",
			// Nothing of ours was spent making it, so a full account is refused like any upload.
			checkRoom: true,
			ledgerKind: "generated",
		});
	} catch (err) {
		if (err instanceof StorageFullError) return fail("storage_full", err.message);
		console.error("[provider-import] upload failed:", err instanceof Error ? err.message : err);
		return fail("failed", "Could not save this file to your storage. Try again.");
	}

	// The stamp comes before the row: a file that could not be stamped is not offered as media.
	try {
		const stamped = await (deps.recordProvenance ?? recordProvenance)(supabase, {
			userId,
			storageRef: uploaded.url,
			contentSha256: createHash("sha256").update(new Uint8Array(downloaded.bytes)).digest("hex"),
			provider,
			...(opts.model ? { model: opts.model } : {}),
			...(opts.jobId ? { jobId: opts.jobId } : {}),
		});
		if (!stamped) throw new Error("no provenance row was written");
	} catch (err) {
		console.error("[provider-import] provenance failed:", err instanceof Error ? err.message : err);
		return fail("failed", "Could not record where this file came from, so it was not added to your library. Try again.");
	}

	const ghlMediaId = uploaded.ghl?.mediaId ?? null;
	let onHighLevel = false;
	try {
		onHighLevel = isHighLevelFileHost(new URL(uploaded.url).hostname);
	} catch {
		// Not an address of HighLevel's.
	}
	const { data, error } = await supabase
		.from("library_items")
		.insert({
			library_id: libraryId,
			user_id: userId,
			source: ghlMediaId || onHighLevel ? "ghl" : "url",
			source_id: ghlMediaId,
			name: names.display,
			media_type: mediaType,
			mime_type: mime,
			file_size: downloaded.bytes.byteLength,
			url: uploaded.url,
			folder_id: folder.id,
			duration_seconds: typeof file.durationSec === "number" && Number.isFinite(file.durationSec) ? file.durationSec : null,
			width: typeof file.width === "number" && Number.isFinite(file.width) ? Math.round(file.width) : null,
			height: typeof file.height === "number" && Number.isFinite(file.height) ? Math.round(file.height) : null,
			// The vendor's address is short-lived and may be signed: it is not kept.
			source_meta: {
				generated: true,
				provider,
				storage: uploaded.storage,
				...(opts.model ? { providerModel: opts.model } : {}),
				...(opts.jobId ? { providerJobId: opts.jobId } : {}),
				...(opts.item ? { providerItem: providerItemKey(provider, opts.item.kind, opts.item.id), providerKind: opts.item.kind, providerItemId: opts.item.id } : {}),
			},
		})
		.select("id, url")
		.single();
	if (error || !data) {
		console.error("[provider-import] library row failed:", error?.message);
		return fail("failed", "The file was saved to your storage, but could not be added to your library. Try again.");
	}
	return {
		ok: true,
		file: { mediaId: data.id as string, url: data.url as string, name: names.display, mediaType, mime },
		alreadyImported: false,
	};
}
