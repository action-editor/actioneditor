/**
 * What a Higgsfield API key can list: the person's Soul IDs (trained characters) and four
 * system catalogues whose entries are inputs to a generation. Nothing here is a file: the API
 * has no call that lists past generations or uploaded files, so there is nothing to import.
 */
import { type FetchLike, type ProviderBrowseItem, type ProviderBrowsePage, type ProviderBrowseRequest, ProviderError, type ProviderSecrets } from "@/lib/generators/types";
import { higgsfieldCall, httpsUrl, list, num, obj, str } from "./client";

export const BROWSE_KINDS = ["soul_ids", "soul_styles_v2", "soul_styles", "restyle_presets", "marketing_presets", "influencer_options"] as const;
export type HiggsfieldBrowseKind = (typeof BROWSE_KINDS)[number];

/** The page size the Soul ID list documents. Its maximum is not published, so no more is asked. */
const SOUL_PAGE_SIZE = 20;
const DEFAULT_LIMIT = 24;

const limitOf = (req: ProviderBrowseRequest, max: number): number => {
	const n = typeof req.limit === "number" && Number.isFinite(req.limit) ? Math.floor(req.limit) : DEFAULT_LIMIT;
	return Math.min(max, Math.max(1, n));
};

/** A cursor that is a whole number at or above `min`; `min` when it is missing or anything else. */
const cursorNumber = (cursor: string | undefined, min: number): number => {
	const n = cursor && /^\d{1,9}$/.test(cursor) ? Number(cursor) : min;
	return Math.max(min, n);
};

/** One page cut from a list the API returns whole (the cursor is an offset). */
function slicePage(items: ProviderBrowseItem[], req: ProviderBrowseRequest): ProviderBrowsePage {
	const start = cursorNumber(req.cursor, 0);
	const end = start + limitOf(req, 100);
	return { items: items.slice(start, end), ...(end < items.length ? { nextCursor: String(end) } : {}) };
}

const thumb = (v: unknown) => {
	const url = httpsUrl(v);
	return url ? { thumbnailUrl: url } : {};
};

/** The person's Soul IDs: `GET /v1/custom-references/list?page=&page_size=`. */
async function soulIds(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const page = cursorNumber(req.cursor, 1);
	const pageSize = limitOf(req, SOUL_PAGE_SIZE);
	const root = obj(await higgsfieldCall(secrets, { path: "/v1/custom-references/list", query: { page, page_size: pageSize } }, fetchImpl));
	const items: ProviderBrowseItem[] = [];
	for (const entry of list(root.items)) {
		const e = obj(entry);
		const id = str(e.id);
		if (!id) continue;
		const status = str(e.status);
		const version = str(e.model_version);
		const createdAt = str(e.created_at);
		items.push({
			id,
			kind: "soul_ids",
			name: str(e.name) ?? "Soul ID",
			...thumb(e.thumbnail_url),
			...(createdAt ? { createdAt } : {}),
			// Only a finished Soul ID can be used; any other state is shown on the tile.
			...(status && status !== "completed" ? { status } : {}),
			...(version ? { meta: { version } } : {}),
		});
	}
	const totalPages = num(root.total_pages);
	const more = totalPages !== undefined ? page < totalPages : items.length >= pageSize;
	return { items, ...(more ? { nextCursor: String(page + 1) } : {}) };
}

/** Soul styles: `GET /v1/text2image/soul-styles` (Soul) or `/v2` (Soul V2). One array, no paging. */
async function soulStyles(kind: "soul_styles" | "soul_styles_v2", req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const path = kind === "soul_styles_v2" ? "/v1/text2image/soul-styles/v2" : "/v1/text2image/soul-styles";
	return slicePage(namedPreviews(list(await higgsfieldCall(secrets, { path }, fetchImpl)), kind), req);
}

function namedPreviews(entries: unknown[], kind: string): ProviderBrowseItem[] {
	const items: ProviderBrowseItem[] = [];
	for (const entry of entries) {
		const e = obj(entry);
		const id = str(e.id);
		if (!id) continue;
		items.push({ id, kind, name: str(e.name) ?? id, ...thumb(e.preview_url) });
	}
	return items;
}

/** Genjutsu Restyle's built-in styles: `{ model, items: [{ id, name, preview_url }] }`, no paging. */
async function restylePresets(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const root = obj(await higgsfieldCall(secrets, { path: "/models/higgsfield/genjutsu/restyle/v1.0/presets" }, fetchImpl));
	return slicePage(namedPreviews(list(root.items), "restyle_presets"), req);
}

/** Marketing Studio presets: `?search=&size=&cursor=`; the answer's `cursor` is null at the end. */
async function marketingPresets(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const search = req.query?.trim().slice(0, 100) || undefined;
	const root = obj(
		await higgsfieldCall(
			secrets,
			{ path: "/marketing-studio/image/presets", query: { search, size: limitOf(req, 100), cursor: cursorNumber(req.cursor, 0) } },
			fetchImpl,
		),
	);
	const items: ProviderBrowseItem[] = [];
	for (const entry of list(root.items)) {
		const e = obj(entry);
		const id = str(e.id);
		if (!id) continue;
		const meta: Record<string, string> = {};
		const info = obj(e.metadata);
		for (const [key, value] of [
			["group", str(info.group_name)],
			["aspect", str(info.aspect_ratio)],
			["type", str(e.type)],
		] as const) {
			if (value) meta[key] = value;
		}
		items.push({ id, kind: "marketing_presets", name: str(e.name) ?? id, ...thumb(e.cover_image), ...(Object.keys(meta).length ? { meta } : {}) });
	}
	const next = num(root.cursor);
	return { items, ...(next !== undefined ? { nextCursor: String(next) } : {}) };
}

/**
 * AI Influencer's options: categories that open into options. An option's id is
 * "category:option", which is what the model's `selection` is built from (requests.ts).
 */
async function influencerOptions(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	const root = obj(await higgsfieldCall(secrets, { path: "/models/higgsfield/ai-influencer/options" }, fetchImpl));
	const categories = list(root.categories).map(obj);
	if (!req.parentId) {
		const folders: ProviderBrowseItem[] = [];
		for (const c of categories) {
			const key = str(c.key);
			if (!key) continue;
			folders.push({ id: key, kind: "influencer_options", name: str(c.label) ?? key, isFolder: true });
		}
		return slicePage(folders, req);
	}
	const category = categories.find((c) => c.key === req.parentId);
	if (!category) throw new ProviderError("not_found", "Higgsfield has no AI Influencer category called that.");
	const items: ProviderBrowseItem[] = [];
	for (const entry of list(category.options)) {
		const o = obj(entry);
		const key = str(o.key);
		if (!key) continue;
		const tiers = list(o.tiers).filter((t): t is string => typeof t === "string");
		items.push({
			id: `${req.parentId}:${key}`,
			kind: "influencer_options",
			name: str(o.label) ?? key,
			...thumb(o.img),
			...(tiers.length ? { meta: { types: tiers.join(", ") } } : {}),
		});
	}
	return slicePage(items, req);
}

export async function browseHiggsfield(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage> {
	switch (req.kind) {
		case "soul_ids":
			return soulIds(req, secrets, fetchImpl);
		case "soul_styles":
		case "soul_styles_v2":
			return soulStyles(req.kind, req, secrets, fetchImpl);
		case "restyle_presets":
			return restylePresets(req, secrets, fetchImpl);
		case "marketing_presets":
			return marketingPresets(req, secrets, fetchImpl);
		case "influencer_options":
			return influencerOptions(req, secrets, fetchImpl);
		default:
			throw new ProviderError("unsupported", "Higgsfield's API has no list like that. It cannot list past generations or uploaded files.");
	}
}
