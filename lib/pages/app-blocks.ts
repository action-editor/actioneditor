/**
 * App blocks on a member's page:
 * clips from their library, finished exports, an editor template, a
 * storyline. Server only.
 *
 * - **Choices:** what the member's editor offers to pick (their own things only).
 * - **Checks:** a save may only name things that are the member's own.
 * - **Drawing:** what each block shows, loaded for the page being drawn. Files
 *   are shown through short-lived links (`/api/pages/media/<token>`, decision
 *   D3): nothing is copied; each request reads the file afresh from where the
 *   member keeps it, and answers only while the page is visible and still
 *   shows that file. A file whose storage was disconnected is "This clip
 *   isn't available".
 * - **Copies:** "Open a copy in the editor" gives a signed-in visitor their own
 *   copy of a template the member put on their page.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { readAccountS3File } from "@/integrations/s3";
import { readAccountLibraryId } from "@/lib/account/library";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { signState, verifyState } from "@/lib/ghl/sso";
import { storagePathFromUrl } from "@/lib/product-lab/resolve-file";
import { libraryItemIdFromToken, readLinkedItem } from "@/lib/share/links";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { readOutputFile } from "@/lib/storage/output-destination";
import { POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";
import type { ShareRead } from "@/lib/storage/providers/types";
import { serveStorageRead } from "@/lib/storage/serve-read";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isAppBlock } from "./blocks";
import { ids, str } from "./fields";
import { type AppBlockData, type AppMedia, type AppSource, type PageBlock, PageInputError } from "./types";

type Db = SupabaseClient;

/** How long a page's file link works: long enough to watch, short enough that a copied link soon stops. */
export const MEDIA_LINK_SECONDS = 6 * 60 * 60;

/** What a file link names. `r`: the thing the page's block chose (a storyline for its video or a scene). */
type MediaKind = "item" | "item-thumb" | "render" | "render-thumb" | "template-thumb" | "template-render" | "storyline-video" | "scene-frame";
interface MediaToken {
	k: "page-media";
	u: string;
	m: MediaKind;
	i: string;
	r: string;
	exp: number;
	/** Made for the member looking at their own draft or paused page. */
	d?: 1;
}

const MEDIA_KINDS: readonly MediaKind[] = ["item", "item-thumb", "render", "render-thumb", "template-thumb", "template-render", "storyline-video", "scene-frame"];

export function mediaToken(ownerId: string, m: MediaKind, id: string, ref: string, own: boolean, now = Date.now()): string {
	const t: MediaToken = { k: "page-media", u: ownerId, m, i: id, r: ref, exp: Math.floor(now / 1000) + MEDIA_LINK_SECONDS };
	if (own) t.d = 1;
	return signState(t);
}

export function readMediaToken(token: string, now = Date.now()): MediaToken | null {
	const t = verifyState<Partial<MediaToken>>(token);
	if (!t || t.k !== "page-media" || typeof t.u !== "string" || typeof t.i !== "string" || typeof t.r !== "string") return null;
	if (!MEDIA_KINDS.includes(t.m as MediaKind) || typeof t.exp !== "number" || t.exp * 1000 < now) return null;
	return t as MediaToken;
}

function mediaUrl(ownerId: string, m: MediaKind, id: string, ref: string, own: boolean): string {
	return `/api/pages/media/${mediaToken(ownerId, m, id, ref, own)}`;
}

/** The block type that chooses each kind of file, and the prop it chooses it in. */
const CHOSEN_IN: Record<MediaKind, { type: string; key: string }> = {
	item: { type: "clips", key: "items" },
	"item-thumb": { type: "clips", key: "items" },
	render: { type: "renders", key: "items" },
	// A finished video's picture: its template's, named by the render (`r`).
	"render-thumb": { type: "renders", key: "items" },
	"template-thumb": { type: "template", key: "template" },
	// A template's latest finished export, named by the template (`r`).
	"template-render": { type: "template", key: "template" },
	"storyline-video": { type: "storyline", key: "storyline" },
	"scene-frame": { type: "storyline", key: "storyline" },
};

/** Whether the page's shown blocks still choose `ref` for a file of kind `m`. */
export function blocksChoose(blocks: PageBlock[], m: MediaKind, ref: string): boolean {
	const where = CHOSEN_IN[m];
	return blocks.some((b) => !b.hidden && b.type === where.type && ids(b.props, where.key).includes(ref));
}

// ── Reading a stored file afresh ─────────────────────────────────────────────

const OUR_FILE_ROUTE = /^\/api\/(storage\/output|storage\/account|share-links\/file)\/([^/?#]+)$/;

/**
 * A fresh read of a file the member keeps, from the address stored with it:
 * their own storage connection, this site's account bucket, a pasted share
 * link, this site's Supabase (signed again when private), or a public https
 * file (HighLevel's CDN). null: it can't be read (gone, disconnected, a file
 * only on the member's computer).
 */
export async function freshRead(db: Db, url: string | null | undefined): Promise<ShareRead | null> {
	if (!url) return null;
	let parsed: URL;
	try {
		parsed = new URL(url, "https://this.site");
	} catch {
		return null;
	}
	const ours = parsed.pathname.match(OUR_FILE_ROUTE);
	if (ours) {
		const token = decodeURIComponent(ours[2]);
		if (ours[1] === "storage/output") return readOutputFile(db, token);
		if (ours[1] === "storage/account") return readAccountS3File(token);
		const itemId = libraryItemIdFromToken(token);
		return itemId ? readLinkedItem(db, itemId).catch(() => null) : null;
	}
	if (!/^https:\/\//i.test(url)) return null;
	const own = storagePathFromUrl(url);
	if (own) {
		if (own.bucket === POST_MEDIA_BUCKET_PUBLIC && !url.includes("/object/sign/")) return { url, portable: true };
		const signed = await supabaseBucket(own.bucket, db)
			.signRead(own.path, 15 * 60)
			.catch(() => "");
		return signed ? { url: signed, portable: true } : null;
	}
	if (/\/storage\/v1\/object\//.test(url)) return null;
	return { url, portable: true };
}

/** The address stored for one file a link names, read from the member's own rows only. */
async function storedUrl(db: Db, t: MediaToken): Promise<string | null> {
	switch (t.m) {
		case "item":
		case "item-thumb": {
			const libraryId = await readAccountLibraryId(db, t.u);
			if (!libraryId) return null;
			const { data } = await db.from("library_items").select("url, thumbnail_url").eq("id", t.i).eq("library_id", libraryId).maybeSingle();
			const row = data as { url?: string | null; thumbnail_url?: string | null } | null;
			return (t.m === "item" ? row?.url : row?.thumbnail_url) ?? null;
		}
		case "render":
			return (await exportById(db, t.u, t.i))?.url ?? null;
		case "template-thumb": {
			const { data } = await db.from("shotstack_templates").select("thumbnail_url").eq("id", t.i).eq("user_id", t.u).maybeSingle();
			return (data as { thumbnail_url?: string | null } | null)?.thumbnail_url ?? null;
		}
		case "render-thumb": {
			// The export (r) is the member's and was made from this template (i).
			if ((await exportById(db, t.u, t.r))?.templateId !== t.i) return null;
			const { data } = await db.from("shotstack_templates").select("thumbnail_url").eq("id", t.i).eq("user_id", t.u).maybeSingle();
			return (data as { thumbnail_url?: string | null } | null)?.thumbnail_url ?? null;
		}
		case "template-render": {
			// The export (i) is the member's, finished, and made from the template the block chose (r).
			const found = await exportById(db, t.u, t.i);
			return found?.templateId === t.r ? found.url : null;
		}
		case "storyline-video":
		case "scene-frame": {
			const { data: story } = await db.from("user_storylines").select("id").eq("id", t.r).eq("user_id", t.u).maybeSingle();
			if (!story) return null;
			if (t.m === "storyline-video") {
				const { data } = await db.from("storyline_outputs").select("url").eq("id", t.i).eq("storyline_id", t.r).maybeSingle();
				return (data as { url?: string | null } | null)?.url ?? null;
			}
			const { data } = await db.from("storyline_scenes").select("start_frame_url").eq("id", t.i).eq("storyline_id", t.r).maybeSingle();
			return (data as { start_frame_url?: string | null } | null)?.start_frame_url ?? null;
		}
	}
}

/**
 * GET /api/pages/media/<token>: one file on a member's page. Answers while
 * the link is fresh, the page is visible (or the link was made for its own
 * member) and the page still shows that file; then redirects to, or streams,
 * a fresh read of it.
 */
export async function servePageMedia(
	request: AppRequest,
	token: string,
	head: boolean,
	visibleBlocks: (ownerId: string, allowDraft: boolean) => Promise<PageBlock[] | null>,
): Promise<Response> {
	return serveStorageRead(
		request,
		async () => {
			const t = readMediaToken(token);
			if (!t) return null;
			const blocks = await visibleBlocks(t.u, t.d === 1);
			if (!blocks || !blocksChoose(blocks, t.m, t.r)) return null;
			const db = getServiceSupabase();
			return freshRead(db, await storedUrl(db, t));
		},
		{ head, notFound: "This clip isn't available", where: "pages/media" },
	);
}

// ── What the member's editor offers ──────────────────────────────────────────

export interface AppChoice {
	id: string;
	name: string;
	/** For library files. */
	kind?: "video" | "image";
}

const shortDate = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");

/** The member's own things a pick field offers, newest first. */
export async function appChoices(userId: string, source: AppSource): Promise<AppChoice[]> {
	const db = getServiceSupabase();
	switch (source) {
		case "library": {
			const libraryId = await readAccountLibraryId(db, userId);
			if (!libraryId) return [];
			const { data, error } = await db
				.from("library_items")
				.select("id, name, media_type, url")
				.eq("library_id", libraryId)
				.in("media_type", ["video", "image"])
				.not("url", "is", null)
				.order("created_at", { ascending: false })
				.limit(300);
			if (error) throw new Error(error.message);
			return ((data ?? []) as { id: string; name: string | null; media_type: "video" | "image" }[]).map((r) => ({
				id: r.id,
				name: r.name || "Untitled",
				kind: r.media_type,
			}));
		}
		case "renders":
			return renderChoices(db, userId, null);
		case "templates": {
			const { data, error } = await db
				.from("shotstack_templates")
				.select("id, name")
				.eq("user_id", userId)
				.eq("is_builtin", false)
				.order("updated_at", { ascending: false })
				.limit(200);
			if (error) throw new Error(error.message);
			return ((data ?? []) as { id: string; name: string | null }[]).map((r) => ({ id: r.id, name: r.name || "Untitled template" }));
		}
		case "storylines": {
			const { data, error } = await db.from("user_storylines").select("id, name").eq("user_id", userId).order("updated_at", { ascending: false }).limit(100);
			if (error) throw new Error(error.message);
			return ((data ?? []) as { id: string; name: string | null }[]).map((r) => ({ id: r.id, name: r.name || "Untitled storyline" }));
		}
	}
}

// ── Finished exports ─────────────────────────────────────────────────────────
//
// Two places hold them: an export saved to the member's files (a library_items
// video whose source_meta.export_of_template names the template it was made
// from; the editor's Export writes it), and the older shotstack_renders rows
// (status ready). Both ids are uuids and never collide.

interface ExportRow {
	id: string;
	templateId: string | null;
	url: string;
	createdAt: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The member's finished exports, newest first: `only` these ids, else those of `templateId`, else the latest 100. */
export async function exportRows(db: Db, userId: string, opts: { only?: string[] | null; templateId?: string } = {}): Promise<ExportRow[]> {
	const only = opts.only ? opts.only.filter((id) => UUID.test(id)) : null;
	if (only && only.length === 0) return [];
	const out: ExportRow[] = [];
	let renders = db.from("shotstack_renders").select("id, request_json, output_url, created_at").eq("user_id", userId).eq("status", "ready").not("output_url", "is", null);
	if (only) renders = renders.in("id", only);
	if (opts.templateId) renders = renders.eq("request_json->>template_id", opts.templateId);
	const { data: r, error: renderError } = await renders.order("created_at", { ascending: false }).limit(100);
	if (renderError) throw new Error(renderError.message);
	for (const row of (r ?? []) as { id: string; request_json: { template_id?: unknown } | null; output_url: string; created_at: string | null }[]) {
		const tid = row.request_json?.template_id;
		out.push({ id: row.id, templateId: typeof tid === "string" ? tid : null, url: row.output_url, createdAt: row.created_at });
	}
	const libraryId = await readAccountLibraryId(db, userId);
	if (libraryId) {
		let items = db
			.from("library_items")
			.select("id, url, source_meta, created_at")
			.eq("library_id", libraryId)
			.eq("media_type", "video")
			.not("url", "is", null)
			.not("source_meta->>export_of_template", "is", null);
		if (only) items = items.in("id", only);
		if (opts.templateId) items = items.eq("source_meta->>export_of_template", opts.templateId);
		const { data: l, error: itemError } = await items.order("created_at", { ascending: false }).limit(100);
		if (itemError) throw new Error(itemError.message);
		for (const row of (l ?? []) as { id: string; url: string; source_meta: { export_of_template?: unknown } | null; created_at: string | null }[]) {
			const tid = row.source_meta?.export_of_template;
			out.push({ id: row.id, templateId: typeof tid === "string" ? tid : null, url: row.url, createdAt: row.created_at });
		}
	}
	return out.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")).slice(0, 100);
}

async function exportById(db: Db, userId: string, id: string): Promise<ExportRow | null> {
	return (await exportRows(db, userId, { only: [id] }))[0] ?? null;
}

/** Finished exports, named after their template and day ("Spring promo · 2026-12-12"). `only`: just these ids. */
async function renderChoices(db: Db, userId: string, only: string[] | null): Promise<AppChoice[]> {
	return (await renderRows(db, userId, only)).map(({ id, name }) => ({ id, name }));
}

/** renderChoices with each export's template and whether that template has a picture (a finished video's own thumbnail). */
async function renderRows(db: Db, userId: string, only: string[] | null): Promise<{ id: string; name: string; templateId: string | null; thumb: boolean }[]> {
	const rows = await exportRows(db, userId, { only });
	const templateIds = [...new Set(rows.map((r) => r.templateId).filter((v): v is string => typeof v === "string"))];
	const names = new Map<string, string>();
	const thumbs = new Set<string>();
	if (templateIds.length) {
		const { data: t } = await db.from("shotstack_templates").select("id, name, thumbnail_url").eq("user_id", userId).in("id", templateIds.slice(0, 200));
		for (const row of (t ?? []) as { id: string; name: string | null; thumbnail_url: string | null }[]) {
			if (row.name) names.set(row.id, row.name);
			if (row.thumbnail_url) thumbs.add(row.id);
		}
	}
	return rows.map((r) => {
		const tid = r.templateId;
		const base = (tid && names.get(tid)) || "Export";
		return { id: r.id, name: [base, shortDate(r.createdAt)].filter(Boolean).join(" · "), templateId: tid, thumb: tid !== null && thumbs.has(tid) };
	});
}

// ── Saving: only the member's own things ─────────────────────────────────────

const SOURCE_OF: Record<string, { key: string; source: AppSource }> = {
	clips: { key: "items", source: "library" },
	renders: { key: "items", source: "renders" },
	template: { key: "template", source: "templates" },
	storyline: { key: "storyline", source: "storylines" },
};

/** Which of `wanted` are the member's own, for one source. */
async function ownedIds(db: Db, userId: string, source: AppSource, wanted: string[]): Promise<Set<string>> {
	if (wanted.length === 0) return new Set();
	let rows: { id: string }[] = [];
	if (source === "library") {
		const libraryId = await readAccountLibraryId(db, userId);
		if (!libraryId) return new Set();
		const { data } = await db.from("library_items").select("id").eq("library_id", libraryId).in("id", wanted);
		rows = (data ?? []) as { id: string }[];
	} else if (source === "renders") {
		rows = (await exportRows(db, userId, { only: wanted })).map(({ id }) => ({ id }));
	} else if (source === "templates") {
		const { data } = await db.from("shotstack_templates").select("id").eq("user_id", userId).eq("is_builtin", false).in("id", wanted);
		rows = (data ?? []) as { id: string }[];
	} else {
		const { data } = await db.from("user_storylines").select("id").eq("user_id", userId).in("id", wanted);
		rows = (data ?? []) as { id: string }[];
	}
	return new Set(rows.map((r) => r.id));
}

/**
 * Throws PageInputError when an app block names something that is not the
 * member's own. Things that were saved before and since went away are let
 * through (the page shows "This clip isn't available"), so deleting a file
 * never stops the member saving their page.
 */
export async function checkAppRefs(userId: string, blocks: PageBlock[], before: PageBlock[]): Promise<void> {
	const known = new Set(before.filter((b) => isAppBlock(b.type)).flatMap((b) => ids(b.props, SOURCE_OF[b.type].key)));
	const wanted = new Map<AppSource, Set<string>>();
	for (const b of blocks) {
		const where = SOURCE_OF[b.type];
		if (!where) continue;
		for (const id of ids(b.props, where.key)) {
			if (known.has(id)) continue;
			if (!wanted.has(where.source)) wanted.set(where.source, new Set());
			wanted.get(where.source)?.add(id);
		}
	}
	const db = getServiceSupabase();
	for (const [source, set] of wanted) {
		const owned = await ownedIds(db, userId, source, [...set]);
		if ([...set].some((id) => !owned.has(id))) {
			throw new PageInputError(
				source === "library"
					? "One of the chosen clips isn't in your library."
					: source === "renders"
						? "One of the chosen videos isn't one of your exports."
						: source === "templates"
							? "The chosen template isn't one of yours."
							: "The chosen storyline isn't one of yours.",
			);
		}
	}
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/**
 * What each shown app block on a member's page shows, by block id. `own`:
 * the member is looking at their own page (links then also work while it is
 * a draft). A thing that is gone, or not theirs, shows as unavailable.
 */
export async function loadAppData(ownerId: string, blocks: PageBlock[], own: boolean): Promise<Record<string, AppBlockData>> {
	const shown = blocks.filter((b) => !b.hidden && isAppBlock(b.type));
	if (shown.length === 0) return {};
	const db = getServiceSupabase();
	const out: Record<string, AppBlockData> = {};
	const link = (m: MediaKind, id: string, ref: string) => mediaUrl(ownerId, m, id, ref, own);

	const clipIds = [...new Set(shown.filter((b) => b.type === "clips").flatMap((b) => ids(b.props, "items")))];
	const clips = new Map<string, AppMedia>();
	if (clipIds.length) {
		const libraryId = await readAccountLibraryId(db, ownerId);
		if (libraryId) {
			const { data } = await db.from("library_items").select("id, name, media_type, url, thumbnail_url").eq("library_id", libraryId).in("id", clipIds);
			for (const r of (data ?? []) as { id: string; name: string | null; media_type: string; url: string | null; thumbnail_url: string | null }[]) {
				const kind = r.media_type === "image" ? "image" : r.media_type === "audio" ? "audio" : "video";
				clips.set(r.id, {
					id: r.id,
					name: r.name ?? "",
					kind,
					src: r.url ? link("item", r.id, r.id) : null,
					poster: r.thumbnail_url && kind === "video" ? link("item-thumb", r.id, r.id) : null,
				});
			}
		}
	}

	const renderIds = [...new Set(shown.filter((b) => b.type === "renders").flatMap((b) => ids(b.props, "items")))];
	const renders = new Map<string, AppMedia>();
	if (renderIds.length) {
		for (const r of await renderRows(db, ownerId, renderIds)) {
			renders.set(r.id, {
				id: r.id,
				name: r.name,
				kind: "video",
				src: link("render", r.id, r.id),
				poster: r.thumb && r.templateId ? link("render-thumb", r.templateId, r.id) : null,
			});
		}
	}

	const missing = (id: string): AppMedia => ({ id, name: "", kind: "video", src: null, poster: null });

	for (const b of shown) {
		if (b.type === "clips") out[b.id] = { type: "media", items: ids(b.props, "items").map((id) => clips.get(id) ?? missing(id)) };
		else if (b.type === "renders") out[b.id] = { type: "media", items: ids(b.props, "items").map((id) => renders.get(id) ?? missing(id)) };
		else if (b.type === "template") out[b.id] = await templateData(db, ownerId, ids(b.props, "template")[0], str(b.props, "preview") !== "picture", link);
		else if (b.type === "storyline") out[b.id] = await storylineData(db, ownerId, ids(b.props, "storyline")[0], str(b.props, "show") === "scenes", link);
	}
	return out;
}

type Link = (m: MediaKind, id: string, ref: string) => string;

/** A template's latest finished export (exportRows), or null. */
export async function latestTemplateRender(db: Db, ownerId: string, templateId: string): Promise<string | null> {
	return (await exportRows(db, ownerId, { templateId }))[0]?.id ?? null;
}

async function templateData(db: Db, ownerId: string, id: string | undefined, withVideo: boolean, link: Link): Promise<AppBlockData> {
	if (!id) return { type: "template", name: "", thumb: null, video: null, available: false };
	const { data } = await db.from("shotstack_templates").select("id, name, thumbnail_url").eq("id", id).eq("user_id", ownerId).eq("is_builtin", false).maybeSingle();
	const row = data as { id: string; name: string | null; thumbnail_url: string | null } | null;
	if (!row) return { type: "template", name: "", thumb: null, video: null, available: false };
	const thumb = row.thumbnail_url ? link("template-thumb", row.id, row.id) : null;
	const renderId = withVideo ? await latestTemplateRender(db, ownerId, row.id).catch(() => null) : null;
	const video: AppMedia | null = renderId ? { id: renderId, name: row.name ?? "", kind: "video", src: link("template-render", renderId, row.id), poster: thumb } : null;
	return { type: "template", name: row.name ?? "", thumb, video, available: true };
}

async function storylineData(db: Db, ownerId: string, id: string | undefined, withScenes: boolean, link: Link): Promise<AppBlockData> {
	const gone: AppBlockData = { type: "storyline", name: "", video: null, scenes: [], available: false };
	if (!id) return gone;
	const { data } = await db.from("user_storylines").select("id, name").eq("id", id).eq("user_id", ownerId).maybeSingle();
	const story = data as { id: string; name: string | null } | null;
	if (!story) return gone;
	const { data: outputs } = await db
		.from("storyline_outputs")
		.select("id, url")
		.eq("storyline_id", id)
		.eq("kind", "joined")
		.not("url", "is", null)
		.order("created_at", { ascending: false })
		.limit(1);
	const output = ((outputs ?? []) as { id: string; url: string }[])[0];
	const video: AppMedia | null = output ? { id: output.id, name: story.name ?? "", kind: "video", src: link("storyline-video", output.id, id), poster: null } : null;
	let scenes: { id: string; script: string; frame: string | null }[] = [];
	if (withScenes) {
		const { data: rows } = await db.from("storyline_scenes").select("id, lines, start_frame_url").eq("storyline_id", id).order("sort_order").limit(60);
		scenes = ((rows ?? []) as { id: string; lines: unknown; start_frame_url: string | null }[]).map((s) => ({
			id: s.id,
			script: parseSceneLines(s.lines, null)
				.map((l) => l.script.trim())
				.filter(Boolean)
				.join(" "),
			frame: s.start_frame_url ? link("scene-frame", s.id, id) : null,
		}));
	}
	return { type: "storyline", name: story.name ?? "", video, scenes, available: true };
}

// ── "Open a copy in the editor" ──────────────────────────────────────────────

/**
 * A copy, for `viewerId`, of the template a member's page shows in block
 * `blockId`; returns the copy's id. Only a shown template block on a visible
 * page counts: taking it off the page stops new copies. The member's own
 * template is never changed, and the copy does not point back at it.
 */
export async function copyTemplateFromPage(
	viewerId: string,
	handle: string,
	blockId: string,
	ownerOf: (handle: string) => Promise<string | null>,
	visibleBlocks: (ownerId: string, allowDraft: boolean) => Promise<PageBlock[] | null>,
): Promise<string> {
	const ownerId = await ownerOf(handle);
	if (!ownerId) throw new PageInputError("This page isn't available.");
	const blocks = await visibleBlocks(ownerId, ownerId === viewerId);
	const block = blocks?.find((b) => b.id === blockId && b.type === "template" && !b.hidden);
	const templateId = block ? ids(block.props, "template")[0] : undefined;
	if (!templateId) throw new PageInputError("This template is no longer on the page.");
	const db = getServiceSupabase();
	const { data } = await db.from("shotstack_templates").select("name, edit, default_env").eq("id", templateId).eq("user_id", ownerId).eq("is_builtin", false).maybeSingle();
	const source = data as { name: string | null; edit: unknown; default_env: string | null } | null;
	if (!source) throw new PageInputError("This template is no longer available.");
	const { data: row, error } = await db
		.from("shotstack_templates")
		.insert({
			user_id: viewerId,
			name: `${source.name || "Template"} (copy)`.slice(0, 200),
			edit: source.edit ?? {},
			default_env: source.default_env === "stage" ? "stage" : "v1",
			is_builtin: false,
			kind: "master",
			updated_at: new Date().toISOString(),
		})
		.select("id")
		.single();
	if (error || !row) throw new Error(error?.message ?? "The copy was not made.");
	return (row as { id: string }).id;
}
