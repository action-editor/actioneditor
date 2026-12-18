/**
 * One product category → each platform's own chart / taxonomy id.
 * The user picks "Gaming"; ingest and filters use YouTube 20, TikTok Games, etc.
 */

export type UnifiedCategoryId =
	| "creators"
	| "howto"
	| "education"
	| "gaming"
	| "sports"
	| "tech"
	| "comedy"
	| "entertainment"
	| "travel"
	| "food"
	| "autos"
	| "pets"
	| "music"
	| "news";

export type UnifiedCategory = {
	id: UnifiedCategoryId;
	label: string;
	youtubeIds: string[];
	tiktok: string[];
	queryRe: RegExp;
};

export const UNIFIED_CATEGORIES: UnifiedCategory[] = [
	{
		id: "creators",
		label: "Creators",
		youtubeIds: ["22"],
		tiktok: ["Life Services"],
		queryRe: /\b(creator|vlog|people|blogs?)\b/i,
	},
	{
		id: "howto",
		label: "How-to & style",
		youtubeIds: ["26"],
		tiktok: ["Beauty & Personal Care", "Home Improvement"],
		queryRe: /\b(beauty|fashion|howto|how to|diy|style|tutorial)\b/i,
	},
	{
		id: "education",
		label: "Education",
		youtubeIds: ["27"],
		tiktok: ["Education"],
		queryRe: /\b(educat|school|learn|course)\b/i,
	},
	{
		id: "gaming",
		label: "Gaming",
		youtubeIds: ["20"],
		tiktok: ["Games"],
		queryRe: /\b(game|gaming|esport)\b/i,
	},
	{
		id: "sports",
		label: "Sports & fitness",
		youtubeIds: ["17"],
		tiktok: ["Sports & Outdoor", "Health"],
		queryRe: /\b(sport|nfl|nba|soccer|football|fitness|gym|workout)\b/i,
	},
	{
		id: "tech",
		label: "Tech",
		youtubeIds: ["28"],
		tiktok: ["Tech & Electronics"],
		queryRe: /\b(science|tech|ai|software|coding|product)\b/i,
	},
	{
		id: "comedy",
		label: "Comedy",
		youtubeIds: ["23"],
		tiktok: [],
		queryRe: /\b(comedy|stand[- ]?up|funny)\b/i,
	},
	{
		id: "entertainment",
		label: "Entertainment",
		youtubeIds: ["24", "1"],
		tiktok: ["News & Entertainment"],
		queryRe: /\b(entertainment|celebrity|film|movie|animation)\b/i,
	},
	{
		id: "travel",
		label: "Travel",
		youtubeIds: ["19"],
		tiktok: ["Travel"],
		queryRe: /\b(travel|vacation|tourism)\b/i,
	},
	{
		id: "food",
		label: "Food",
		youtubeIds: [],
		tiktok: ["Food & Beverage"],
		queryRe: /\b(food|cook|recipe|restaurant)\b/i,
	},
	{
		id: "autos",
		label: "Cars",
		youtubeIds: ["2"],
		tiktok: [],
		queryRe: /\b(auto|car|vehicle|motor)\b/i,
	},
	{
		id: "pets",
		label: "Pets",
		youtubeIds: ["15"],
		tiktok: [],
		queryRe: /\b(pet|dog|cat|animal)\b/i,
	},
	{
		id: "music",
		label: "Music",
		youtubeIds: ["10"],
		tiktok: [],
		queryRe: /\b(music|song|album| rap |hip[- ]?hop)\b/i,
	},
	{
		id: "news",
		label: "News",
		youtubeIds: ["25"],
		tiktok: [],
		queryRe: /\b(news|politics)\b/i,
	},
];

const BY_ID = new Map(UNIFIED_CATEGORIES.map((c) => [c.id, c]));
const BY_YOUTUBE = new Map<string, UnifiedCategory>();
const BY_TIKTOK = new Map<string, UnifiedCategory>();
for (const c of UNIFIED_CATEGORIES) {
	for (const id of c.youtubeIds) BY_YOUTUBE.set(id, c);
	for (const name of c.tiktok) BY_TIKTOK.set(name.toLowerCase(), c);
}

export function parseUnifiedCategoryId(raw: string | null | undefined): UnifiedCategoryId | null {
	const key = raw?.trim().toLowerCase();
	if (!key) return null;
	return BY_ID.has(key as UnifiedCategoryId) ? (key as UnifiedCategoryId) : null;
}

export function unifiedFromYoutubeCategoryId(id: string | null | undefined): UnifiedCategory | null {
	if (!id) return null;
	return BY_YOUTUBE.get(String(id).trim()) ?? null;
}

export function unifiedFromTiktokCategory(name: string | null | undefined): UnifiedCategory | null {
	if (!name) return null;
	return BY_TIKTOK.get(name.trim().toLowerCase()) ?? null;
}

export function unifiedFromQuery(raw: string | null | undefined): UnifiedCategory | null {
	const q = raw?.trim();
	if (!q) return null;
	const asId = parseUnifiedCategoryId(q);
	if (asId) return BY_ID.get(asId) ?? null;
	const yt = unifiedFromYoutubeCategoryId(q);
	if (yt) return yt;
	for (const c of UNIFIED_CATEGORIES) {
		if (c.queryRe.test(q)) return c;
	}
	return null;
}

/** Tags stored on a row so one chip matches YouTube ids, TikTok names, and the slug. */
export function categoryTagAliases(id: UnifiedCategoryId): string[] {
	const c = BY_ID.get(id);
	if (!c) return [id];
	return [c.id, ...c.youtubeIds, ...c.tiktok];
}

export function mergeCategoryTags(
	existing: string[] | null | undefined,
	extra: Array<string | null | undefined>,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of [...(existing ?? []), ...extra]) {
		const t = raw?.trim();
		if (!t) continue;
		const unified = unifiedFromQuery(t);
		const slug = unified?.id ?? t;
		if (seen.has(slug)) continue;
		seen.add(slug);
		out.push(slug);
	}
	return out;
}
