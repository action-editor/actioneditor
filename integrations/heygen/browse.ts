/**
 * What a HeyGen account can list, one page at a time, and a fresh download for the entries that
 * are files. Every list is cursor-paged the same way: `limit` + `token` in, `has_more` +
 * `next_token` out. The cursor handed to core is HeyGen's own token (wrapped only for assets,
 * which also need the account's username on every page).
 *
 * Folders: `avatars` opens on the person's own avatar groups plus one "HeyGen avatars" folder
 * (the public library); a group opens into its looks, and a look's id is the `avatar_id` a video
 * is made with. `voices` opens on the person's own voices plus a "HeyGen voices" folder.
 *
 * HeyGen's file addresses are presigned and expire, so nothing here is kept: `resolveImport`
 * reads the entry again for a fresh one.
 */
import {
	type FetchLike,
	type ProviderBrowseItem,
	type ProviderBrowsePage,
	type ProviderBrowseRequest,
	ProviderError,
	type ProviderImportFile,
	type ProviderSecrets,
} from "@/lib/generators/types";
import { extOf, heygenCall, heygenData, isoFromUnix, type Json, list, mimeFrom, num, obj, seg, str } from "./client";

/** The folder that holds HeyGen's public library, in `avatars` and in `voices`. */
export const PUBLIC_FOLDER = "public";
/** An avatar group's folder id is this plus HeyGen's group id; a look's id is HeyGen's own. */
export const GROUP_PREFIX = "group:";

const DEFAULT_LIMIT = 20;
/** A page can be empty while more remain: read on a little before answering with nothing. */
const EMPTY_PAGE_READS = 3;

function clampLimit(limit: number | undefined, max: number): number {
	const n = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT;
	return Math.min(max, Math.max(1, n));
}

interface Rows {
	rows: Json[];
	next?: string;
}

async function listRows(
	secrets: ProviderSecrets,
	path: string,
	query: Record<string, string | number | undefined>,
	cursor: string | undefined,
	fetchImpl?: FetchLike,
): Promise<Rows> {
	let token = cursor;
	for (let read = 0; read < EMPTY_PAGE_READS; read++) {
		const res = await heygenCall<unknown>(secrets, { path, query: { ...query, token } }, fetchImpl);
		const rows = list(res.data).map(obj);
		const next = res.has_more ? str(res.next_token) : undefined;
		if (rows.length > 0 || !next) return { rows, next };
		token = next;
	}
	return { rows: [], next: token };
}

/** An entry with only the keys that hold something. */
function compact(item: ProviderBrowseItem): ProviderBrowseItem {
	return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) as unknown as ProviderBrowseItem;
}

function page(found: ProviderBrowseItem[], next: string | undefined): ProviderBrowsePage {
	const items = found.map(compact);
	return next ? { items, nextCursor: next } : { items };
}

/** Drop the keys that have nothing in them, so a tile shows no empty chips. */
function meta(values: Record<string, string | number | boolean | undefined>): ProviderBrowseItem["meta"] {
	const out: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined && value !== "") out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function withMeta(item: ProviderBrowseItem, values: Record<string, string | number | boolean | undefined>): ProviderBrowseItem {
	const m = meta(values);
	return m ? { ...item, meta: m } : item;
}

/** A state worth showing: anything but the finished one. */
function unfinished(status: unknown, done: string): string | undefined {
	const s = str(status)?.toLowerCase();
	return s && s !== done ? s : undefined;
}

// ── Avatars ──────────────────────────────────────────────────────────────────

function groupItem(g: Json): ProviderBrowseItem | null {
	const id = str(g.id);
	if (!id) return null;
	return withMeta(
		{
			id: `${GROUP_PREFIX}${id}`,
			kind: "avatars",
			name: str(g.name) ?? "Avatar",
			thumbnailUrl: str(g.preview_image_url),
			createdAt: isoFromUnix(g.created_at),
			status: unfinished(g.status, "completed"),
			isFolder: true,
		},
		{ looks: num(g.looks_count), gender: str(g.gender) },
	);
}

function lookItem(l: Json): ProviderBrowseItem | null {
	const id = str(l.id);
	if (!id) return null;
	const engines = list(l.supported_api_engines).filter((e): e is string => typeof e === "string");
	return withMeta(
		{
			id,
			kind: "avatars",
			name: str(l.name) ?? "Look",
			thumbnailUrl: str(l.preview_image_url),
			previewUrl: str(l.preview_video_url),
			width: num(l.image_width),
			height: num(l.image_height),
			status: unfinished(l.status, "completed"),
		},
		{
			type: str(l.avatar_type),
			gender: str(l.gender),
			orientation: str(l.preferred_orientation),
			// Read by a person, and by the generate form's help: which engines this look can use.
			engines: engines.join(", "),
			default_voice: Boolean(str(l.default_voice_id)),
		},
	);
}

async function browseAvatars(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const limit = clampLimit(req.limit, 50);
	const parent = req.parentId;
	if (parent?.startsWith(GROUP_PREFIX)) {
		const groupId = parent.slice(GROUP_PREFIX.length);
		const { rows, next } = await listRows(secrets, "/v3/avatars/looks", { group_id: groupId, limit }, req.cursor, fetchImpl);
		return page(rows.map(lookItem).filter((i): i is ProviderBrowseItem => i !== null), next);
	}
	if (parent && parent !== PUBLIC_FOLDER) throw new ProviderError("not_found", "HeyGen has no avatar folder called that.");
	const ownership = parent === PUBLIC_FOLDER ? "public" : "private";
	const { rows, next } = await listRows(secrets, "/v3/avatars", { ownership, limit }, req.cursor, fetchImpl);
	const items = rows.map(groupItem).filter((i): i is ProviderBrowseItem => i !== null);
	if (!parent && !req.cursor) {
		items.unshift({ id: PUBLIC_FOLDER, kind: "avatars", name: "HeyGen avatars", isFolder: true });
	}
	return page(items, next);
}

// ── Voices ───────────────────────────────────────────────────────────────────

function voiceItem(v: Json): ProviderBrowseItem | null {
	const id = str(v.voice_id);
	if (!id) return null;
	const preview = str(v.preview_audio_url);
	return withMeta(
		{
			id,
			kind: "voices",
			name: str(v.name) ?? "Voice",
			previewUrl: preview,
			mime: preview ? mimeFrom(preview, "audio/wav") : undefined,
			createdAt: isoFromUnix(v.created_at),
			status: unfinished(v.status, "active"),
		},
		{ language: str(v.language), locale: str(v.locale), gender: str(v.gender), mode: str(v.mode) },
	);
}

async function browseVoices(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	if (req.parentId && req.parentId !== PUBLIC_FOLDER) throw new ProviderError("not_found", "HeyGen has no voice folder called that.");
	const limit = clampLimit(req.limit, 100);
	const q = req.query?.trim().slice(0, 256);
	// HeyGen filters only its public library (a filter on private voices is a 400), so typed
	// text always searches there.
	const isPublic = req.parentId === PUBLIC_FOLDER || Boolean(q);
	const query = isPublic ? { type: "public", limit, query: q || undefined } : { type: "private", limit };
	const { rows, next } = await listRows(secrets, "/v3/models/audio/voices", query, req.cursor, fetchImpl);
	const items = rows.map(voiceItem).filter((i): i is ProviderBrowseItem => i !== null);
	if (!isPublic && !req.cursor) {
		items.unshift({ id: PUBLIC_FOLDER, kind: "voices", name: "HeyGen voices", isFolder: true });
	}
	return page(items, next);
}

// ── Templates, videos, translations, lipsyncs ────────────────────────────────

function templateItem(t: Json): ProviderBrowseItem | null {
	const id = str(t.id);
	if (!id) return null;
	return withMeta(
		{ id, kind: "templates", name: str(t.name) ?? "Template", thumbnailUrl: str(t.thumbnail_url), createdAt: isoFromUnix(t.created_at) },
		{ aspect_ratio: str(t.aspect_ratio) },
	);
}

function videoItem(v: Json): ProviderBrowseItem | null {
	const id = str(v.id);
	if (!id) return null;
	const url = str(v.video_url);
	return withMeta(
		{
			id,
			kind: "videos",
			name: str(v.title) ?? "Untitled video",
			thumbnailUrl: str(v.thumbnail_url),
			mediaUrl: url,
			mime: url ? mimeFrom(url, "video/mp4") : undefined,
			durationSec: num(v.duration),
			createdAt: isoFromUnix(v.created_at),
			status: unfinished(v.status, "completed"),
		},
		{ language: str(v.output_language) },
	);
}

function translationItem(t: Json): ProviderBrowseItem | null {
	const id = str(t.id);
	if (!id) return null;
	const file = translationFile(t);
	return withMeta(
		{
			id,
			kind: "translations",
			name: str(t.title) ?? str(t.output_language) ?? "Translation",
			mediaUrl: file?.url,
			mime: file?.mime,
			durationSec: num(t.duration),
			createdAt: isoFromUnix(t.created_at),
			status: unfinished(t.status, "completed"),
		},
		{ language: str(t.output_language), from: str(t.input_language), audio_only: t.translate_audio_only === true },
	);
}

function lipsyncItem(l: Json): ProviderBrowseItem | null {
	const id = str(l.id);
	if (!id) return null;
	const url = str(l.video_url);
	return {
		id,
		kind: "lipsyncs",
		name: str(l.title) ?? "Lipsync",
		mediaUrl: url,
		mime: url ? mimeFrom(url, "video/mp4") : undefined,
		durationSec: num(l.duration),
		createdAt: isoFromUnix(l.created_at),
		status: unfinished(l.status, "completed"),
	};
}

/** A translation's file: the video, or the audio track when only audio was translated. */
function translationFile(t: Json): { url: string; mime: string } | null {
	const video = str(t.video_url);
	if (video) return { url: video, mime: mimeFrom(video, "video/mp4") };
	const audio = str(t.audio_url);
	return audio ? { url: audio, mime: mimeFrom(audio, "audio/mpeg") } : null;
}

// ── Assets (beta at HeyGen) and brand kits ───────────────────────────────────

const ASSET_FALLBACK_MIME: Record<string, string> = { image: "image/png", video: "video/mp4", audio: "audio/mpeg" };

function assetMime(a: Json): string {
	const type = str(a.type)?.toLowerCase() ?? "";
	const fallback = ASSET_FALLBACK_MIME[type] ?? "application/octet-stream";
	return mimeFrom(str(a.name), mimeFrom(str(a.url), fallback));
}

function assetItem(a: Json): ProviderBrowseItem | null {
	const id = str(a.id);
	if (!id) return null;
	const url = str(a.url);
	const mime = assetMime(a);
	return withMeta(
		{
			id,
			kind: "assets",
			name: str(a.name) ?? "File",
			thumbnailUrl: mime.startsWith("image/") ? url : undefined,
			previewUrl: mime.startsWith("video/") || mime.startsWith("audio/") ? url : undefined,
			mediaUrl: url,
			mime,
			createdAt: isoFromUnix(a.uploaded_at),
		},
		{ type: str(a.type) },
	);
}

/** The asset list needs the member's username on every page, so the cursor carries it. */
function readAssetCursor(cursor: string | undefined): { username?: string; token?: string } {
	if (!cursor) return {};
	const p = new URLSearchParams(cursor);
	return { username: p.get("u") || undefined, token: p.get("t") || undefined };
}

async function browseAssets(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const from = readAssetCursor(req.cursor);
	let username = from.username;
	if (!username) {
		username = str(obj(await heygenData(secrets, { path: "/v3/users/me" }, fetchImpl)).username);
		if (!username) throw new ProviderError("unsupported", "HeyGen did not say whose files to list for this key.");
	}
	const limit = clampLimit(req.limit, 100);
	const { rows, next } = await listRows(secrets, "/v3/assets", { username, limit }, from.token, fetchImpl);
	const items = rows.map(assetItem).filter((i): i is ProviderBrowseItem => i !== null);
	return page(items, next ? new URLSearchParams({ u: username, t: next }).toString() : undefined);
}

function brandKitItem(b: Json): ProviderBrowseItem | null {
	const id = str(b.brand_kit_id);
	if (!id) return null;
	const logo = str(b.logo_url);
	const colors = list(b.colors).filter((c): c is string => typeof c === "string");
	return withMeta(
		{ id, kind: "brand_kits", name: str(b.name) ?? "Brand kit", thumbnailUrl: logo, mediaUrl: logo, mime: logo ? mimeFrom(logo, "image/png") : undefined },
		{ colors: colors.slice(0, 3).join(" ") },
	);
}

// ── The two entry points ─────────────────────────────────────────────────────

type SimpleList = { path: string; max: number; item: (row: Json) => ProviderBrowseItem | null; query?: (req: ProviderBrowseRequest) => Record<string, string | undefined> };

const SIMPLE_LISTS: Record<string, SimpleList> = {
	templates: { path: "/v3/templates", max: 100, item: templateItem },
	videos: { path: "/v3/videos", max: 100, item: videoItem, query: (req) => ({ title: req.query?.trim().slice(0, 200) || undefined }) },
	translations: { path: "/v3/video-translations", max: 100, item: translationItem },
	lipsyncs: { path: "/v3/lipsyncs", max: 100, item: lipsyncItem },
	brand_kits: { path: "/v3/brand-kits", max: 100, item: brandKitItem },
};

/** Every kind `browse` answers. The manifest's `provider.browse` lists the same ones. */
export const BROWSE_KINDS = ["avatars", "voices", ...Object.keys(SIMPLE_LISTS), "assets"] as const;

export async function browse(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	if (req.kind === "avatars") return browseAvatars(req, secrets, fetchImpl);
	if (req.kind === "voices") return browseVoices(req, secrets, fetchImpl);
	if (req.kind === "assets") return browseAssets(req, secrets, fetchImpl);
	const simple = Object.hasOwn(SIMPLE_LISTS, req.kind) ? SIMPLE_LISTS[req.kind] : undefined;
	if (!simple) throw new ProviderError("unsupported", "HeyGen has no list called that.");
	const query = { ...(simple.query?.(req) ?? {}), limit: clampLimit(req.limit, simple.max) };
	const { rows, next } = await listRows(secrets, simple.path, query, req.cursor, fetchImpl);
	return page(rows.map(simple.item).filter((i): i is ProviderBrowseItem => i !== null), next);
}

function fileName(title: string | undefined, fallback: string, url: string, mime: string): string {
	const base = (title ?? fallback).trim() || fallback;
	if (extOf(base)) return base;
	const ext = extOf(url) || mime.split("/")[1]?.replace("mpeg", "mp3").replace("quicktime", "mov") || "bin";
	return `${base}.${ext}`;
}

const notReady = () => new ProviderError("unsupported", "HeyGen has no finished file for this yet. Try again when it is done there.");

export async function resolveImport(item: { kind: string; id: string }, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderImportFile> {
	const id = seg(item.id);
	if (item.kind === "videos") {
		const v = obj(await heygenData(secrets, { path: `/v3/videos/${id}` }, fetchImpl));
		const url = str(v.video_url);
		if (!url) throw notReady();
		const mime = mimeFrom(url, "video/mp4");
		const file: ProviderImportFile = { url, mime, name: fileName(str(v.title), "HeyGen video", url, mime) };
		const duration = num(v.duration);
		if (duration !== undefined) file.durationSec = duration;
		return file;
	}
	if (item.kind === "translations") {
		const t = obj(await heygenData(secrets, { path: `/v3/video-translations/${id}` }, fetchImpl));
		const found = translationFile(t);
		if (!found) throw notReady();
		const file: ProviderImportFile = { ...found, name: fileName(str(t.title), "HeyGen translation", found.url, found.mime) };
		const duration = num(t.duration);
		if (duration !== undefined) file.durationSec = duration;
		return file;
	}
	if (item.kind === "lipsyncs") {
		const l = obj(await heygenData(secrets, { path: `/v3/lipsyncs/${id}` }, fetchImpl));
		const url = str(l.video_url);
		if (!url) throw notReady();
		const mime = mimeFrom(url, "video/mp4");
		const file: ProviderImportFile = { url, mime, name: fileName(str(l.title), "HeyGen lipsync", url, mime) };
		const duration = num(l.duration);
		if (duration !== undefined) file.durationSec = duration;
		return file;
	}
	if (item.kind === "assets") {
		const a = obj(await heygenData(secrets, { path: `/v3/assets/${id}` }, fetchImpl));
		const url = str(a.url);
		if (!url) throw notReady();
		const mime = assetMime(a);
		return { url, mime, name: fileName(str(a.name), "HeyGen file", url, mime) };
	}
	if (item.kind === "brand_kits") {
		const b = obj(await heygenData(secrets, { path: `/v3/brand-kits/${id}` }, fetchImpl));
		const logo = list(b.logos).map(obj).find((l) => str(l.url));
		const url = str(logo?.url);
		if (!url) throw new ProviderError("unsupported", "This HeyGen brand kit has no logo to copy.");
		const mime = mimeFrom(url, "image/png");
		return { url, mime, name: fileName(str(logo?.name) ?? str(b.name), "HeyGen logo", url, mime) };
	}
	throw new ProviderError("unsupported", "HeyGen has nothing to copy for that kind of entry.");
}
