/**
 * Pipeline / project brand guide — colors, fonts, logo, watermark, and notes
 * that generations and MCP read as the effective style.
 *
 * The project stores a full guide. A pipeline may store a sparse patch
 * (`null` clears a field). Detached pipelines store a full guide in
 * `generation_settings.brandGuide`.
 */

import { isKnownFontFamily, isSafeFontFamilyName } from "@/lib/fonts/font-packs";

export const BRAND_WATERMARK_POSITIONS = [
	"top-left",
	"top-right",
	"bottom-left",
	"bottom-right",
] as const;

export type BrandWatermarkPosition = (typeof BRAND_WATERMARK_POSITIONS)[number];

export type BrandAsset = {
	url: string;
	name?: string;
	fileId?: string;
	contentType?: string;
};

export type BrandWatermark = BrandAsset & {
	position?: BrandWatermarkPosition;
	opacity?: number;
	scale?: number;
};

export type BrandFontRole = {
	family?: string;
	size?: number;
	weight?: number;
	color?: string;
};

/** The motion-graphics Look a brand defaults to (lib/template/components/motion.ts). */
export const BRAND_LOOKS = ["clean", "punchy", "playful", "corporate", "cinematic"] as const;
export type BrandLook = (typeof BRAND_LOOKS)[number];

export type BrandColors = {
	primary?: string;
	secondary?: string;
	accent?: string;
	accent2?: string;
};

export type BrandGuide = {
	colors?: BrandColors;
	fonts?: {
		heading?: BrandFontRole;
		body?: BrandFontRole;
	};
	brandName?: string;
	tagline?: string;
	/** Where to send people: the end card shows it. */
	website?: string;
	logo?: BrandAsset;
	watermark?: BrandWatermark;
	voiceNotes?: string;
	visualNotes?: string;
	/** Default Look for motion graphics and captions; the project may override it. */
	look?: BrandLook;
};

/** Pipeline patch: omitted keys inherit; `null` clears. */
export type BrandGuidePatch = {
	colors?: {
		primary?: string | null;
		secondary?: string | null;
		accent?: string | null;
		accent2?: string | null;
	} | null;
	fonts?: {
		heading?: BrandFontRole | null;
		body?: BrandFontRole | null;
	} | null;
	brandName?: string | null;
	tagline?: string | null;
	website?: string | null;
	logo?: BrandAsset | null;
	watermark?: BrandWatermark | null;
	voiceNotes?: string | null;
	visualNotes?: string | null;
	look?: BrandLook | null;
};

export const EMPTY_BRAND_GUIDE: BrandGuide = {};

export const BRAND_GUIDE_PROMPT_MARK = "Brand guide:";

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const NOTE_MAX = 2000;
const NAME_MAX = 120;
const DEFAULT_WATERMARK_OPACITY = 0.85;
const DEFAULT_WATERMARK_SCALE = 0.12;

function trimStr(raw: unknown, max: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const t = raw.trim();
	if (!t) return undefined;
	return t.length > max ? t.slice(0, max) : t;
}

function parseHex(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const t = raw.trim();
	if (!HEX_RE.test(t)) return undefined;
	return t.toLowerCase();
}

/**
 * Which font families a guide may name beyond the built-in catalogue.
 *
 * A guide's family is written into prompts, canvas font strings, CSS and font
 * stylesheet URLs, so it is never taken as typed: it must be a family this
 * code knows. The catalogue always is. A font pack's family
 * (lib/fonts/font-packs.ts) is known in the page that registered the pack and
 * nowhere else, so on a server, where no pack is registered, the caller names
 * the families it has grounds to accept in `knownFonts` (for a stored guide
 * read back, `brandGuideFontFamilies(row)`: they passed this check when they
 * were written). A known family outside the catalogue must still be a plain
 * name (`isSafeFontFamilyName`); nothing is accepted for its shape alone.
 */
export type BrandGuideParseOptions = {
	knownFonts?: Iterable<string> | null;
};

function parseFontFamily(raw: unknown, opts?: BrandGuideParseOptions): string | undefined {
	if (typeof raw !== "string") return undefined;
	const t = raw.trim();
	return isKnownFontFamily(t, opts?.knownFonts) ? t : undefined;
}

/**
 * The plain family names a raw guide or patch gives its heading and body, for
 * a caller that vouches for them as `knownFonts`: a row read back from
 * storage, or a request whose sender the caller trusts to have the pack.
 * Names that are not plain are left out, so they are refused as before.
 */
export function brandGuideFontFamilies(raw: unknown): string[] {
	const fonts = raw && typeof raw === "object" ? (raw as { fonts?: unknown }).fonts : null;
	if (!fonts || typeof fonts !== "object") return [];
	const out: string[] = [];
	for (const role of [(fonts as { heading?: unknown }).heading, (fonts as { body?: unknown }).body]) {
		const family = role && typeof role === "object" ? (role as { family?: unknown }).family : null;
		const name = typeof family === "string" ? family.trim() : "";
		if (isSafeFontFamilyName(name) && !out.includes(name)) out.push(name);
	}
	return out;
}

function parseSize(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return undefined;
	const rounded = Math.round(n);
	if (rounded < 8 || rounded > 200) return undefined;
	return rounded;
}

function parseWeight(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return undefined;
	const stepped = Math.round(n / 100) * 100;
	if (stepped < 100 || stepped > 900) return undefined;
	return stepped;
}

function parseOpacity(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return undefined;
	return Math.min(1, Math.max(0, Math.round(n * 100) / 100));
}

function parseScale(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return undefined;
	return Math.min(0.5, Math.max(0.02, Math.round(n * 1000) / 1000));
}

function parsePosition(raw: unknown): BrandWatermarkPosition | undefined {
	if (typeof raw !== "string") return undefined;
	return (BRAND_WATERMARK_POSITIONS as readonly string[]).includes(raw)
		? (raw as BrandWatermarkPosition)
		: undefined;
}

function parseLook(raw: unknown): BrandLook | undefined {
	if (typeof raw !== "string") return undefined;
	return (BRAND_LOOKS as readonly string[]).includes(raw) ? (raw as BrandLook) : undefined;
}

function parseAsset(raw: unknown): BrandAsset | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const url = typeof o.url === "string" ? o.url.trim() : "";
	if (!url) return undefined;
	const name = trimStr(o.name, 200);
	const fileId = trimStr(o.fileId, 200);
	const contentType = trimStr(o.contentType, 120);
	return {
		url,
		...(name ? { name } : {}),
		...(fileId ? { fileId } : {}),
		...(contentType ? { contentType } : {}),
	};
}

function parseWatermark(raw: unknown): BrandWatermark | undefined {
	const asset = parseAsset(raw);
	if (!asset) return undefined;
	const o = raw as Record<string, unknown>;
	const position = parsePosition(o.position);
	const opacity = parseOpacity(o.opacity);
	const scale = parseScale(o.scale);
	return {
		...asset,
		...(position ? { position } : {}),
		...(opacity !== undefined ? { opacity } : {}),
		...(scale !== undefined ? { scale } : {}),
	};
}

function parseFontRole(raw: unknown, opts?: BrandGuideParseOptions): BrandFontRole | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const family = parseFontFamily(o.family, opts);
	const size = parseSize(o.size);
	const weight = parseWeight(o.weight);
	const color = parseHex(o.color);
	if (!family && size === undefined && weight === undefined && !color) {
		return undefined;
	}
	return {
		...(family ? { family } : {}),
		...(size !== undefined ? { size } : {}),
		...(weight !== undefined ? { weight } : {}),
		...(color ? { color } : {}),
	};
}

function parseColors(raw: unknown): BrandColors | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const colors: BrandColors = {};
	const primary = parseHex(o.primary);
	const secondary = parseHex(o.secondary);
	const accent = parseHex(o.accent);
	const accent2 = parseHex(o.accent2);
	if (primary) colors.primary = primary;
	if (secondary) colors.secondary = secondary;
	if (accent) colors.accent = accent;
	if (accent2) colors.accent2 = accent2;
	return Object.keys(colors).length ? colors : undefined;
}

function dropEmpty<T extends object>(obj: T): T | undefined {
	const keys = Object.keys(obj).filter(
		(k) => (obj as Record<string, unknown>)[k] !== undefined,
	);
	return keys.length ? obj : undefined;
}

/** Parse a stored full guide. Invalid / empty fields are dropped. */
export function parseBrandGuide(raw: unknown, opts?: BrandGuideParseOptions): BrandGuide {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {};
	}
	const o = raw as Record<string, unknown>;
	const colors = parseColors(o.colors);
	const fontsRaw =
		o.fonts && typeof o.fonts === "object"
			? (o.fonts as Record<string, unknown>)
			: null;
	const heading = fontsRaw ? parseFontRole(fontsRaw.heading, opts) : undefined;
	const body = fontsRaw ? parseFontRole(fontsRaw.body, opts) : undefined;
	const fonts = dropEmpty({
		...(heading ? { heading } : {}),
		...(body ? { body } : {}),
	});
	const brandName = trimStr(o.brandName, NAME_MAX);
	const tagline = trimStr(o.tagline, NAME_MAX);
	const website = trimStr(o.website, NAME_MAX);
	const logo = parseAsset(o.logo);
	const watermark = parseWatermark(o.watermark);
	const voiceNotes = trimStr(o.voiceNotes, NOTE_MAX);
	const visualNotes = trimStr(o.visualNotes, NOTE_MAX);
	const look = parseLook(o.look);
	return compactBrandGuide({
		...(colors ? { colors } : {}),
		...(fonts ? { fonts } : {}),
		...(brandName ? { brandName } : {}),
		...(tagline ? { tagline } : {}),
		...(website ? { website } : {}),
		...(logo ? { logo } : {}),
		...(watermark ? { watermark } : {}),
		...(voiceNotes ? { voiceNotes } : {}),
		...(visualNotes ? { visualNotes } : {}),
		...(look ? { look } : {}),
	});
}

function hexOrNull(raw: unknown): string | null | undefined {
	if (raw === null) return null;
	if (raw === undefined) return undefined;
	return parseHex(raw) ?? undefined;
}

function stringOrNull(raw: unknown, max: number): string | null | undefined {
	if (raw === null) return null;
	if (raw === undefined) return undefined;
	return trimStr(raw, max) ?? null;
}

function fontRoleOrNull(raw: unknown, opts?: BrandGuideParseOptions): BrandFontRole | null | undefined {
	if (raw === null) return null;
	if (raw === undefined) return undefined;
	return parseFontRole(raw, opts) ?? null;
}

function assetOrNull(raw: unknown): BrandAsset | null | undefined {
	if (raw === null) return null;
	if (raw === undefined) return undefined;
	return parseAsset(raw) ?? null;
}

function watermarkOrNull(raw: unknown): BrandWatermark | null | undefined {
	if (raw === null) return null;
	if (raw === undefined) return undefined;
	return parseWatermark(raw) ?? null;
}

/** Parse a pipeline patch, preserving `null` clears. */
export function parseBrandGuidePatch(raw: unknown, opts?: BrandGuideParseOptions): BrandGuidePatch {
	if (raw === null) return {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const o = raw as Record<string, unknown>;
	const patch: BrandGuidePatch = {};

	if (o.colors === null) {
		patch.colors = null;
	} else if (o.colors && typeof o.colors === "object") {
		const c = o.colors as Record<string, unknown>;
		const colors: NonNullable<BrandGuidePatch["colors"]> = {};
		if ("primary" in c) colors.primary = hexOrNull(c.primary) ?? null;
		if ("secondary" in c) colors.secondary = hexOrNull(c.secondary) ?? null;
		if ("accent" in c) colors.accent = hexOrNull(c.accent) ?? null;
		if ("accent2" in c) colors.accent2 = hexOrNull(c.accent2) ?? null;
		if (Object.keys(colors).length) patch.colors = colors;
	}

	if (o.fonts === null) {
		patch.fonts = null;
	} else if (o.fonts && typeof o.fonts === "object") {
		const f = o.fonts as Record<string, unknown>;
		const fonts: NonNullable<BrandGuidePatch["fonts"]> = {};
		if ("heading" in f) fonts.heading = fontRoleOrNull(f.heading, opts) ?? null;
		if ("body" in f) fonts.body = fontRoleOrNull(f.body, opts) ?? null;
		if (Object.keys(fonts).length) patch.fonts = fonts;
	}

	if ("brandName" in o)
		patch.brandName = stringOrNull(o.brandName, NAME_MAX) ?? null;
	if ("tagline" in o) patch.tagline = stringOrNull(o.tagline, NAME_MAX) ?? null;
	if ("website" in o) patch.website = stringOrNull(o.website, NAME_MAX) ?? null;
	if ("logo" in o) patch.logo = assetOrNull(o.logo) ?? null;
	if ("watermark" in o) patch.watermark = watermarkOrNull(o.watermark) ?? null;
	if ("voiceNotes" in o)
		patch.voiceNotes = stringOrNull(o.voiceNotes, NOTE_MAX) ?? null;
	if ("visualNotes" in o)
		patch.visualNotes = stringOrNull(o.visualNotes, NOTE_MAX) ?? null;
	if ("look" in o) patch.look = o.look === null ? null : (parseLook(o.look) ?? null);

	return patch;
}

export function isBrandGuideEmpty(
	guide: BrandGuide | null | undefined,
): boolean {
	if (!guide) return true;
	return (
		!guide.colors &&
		!guide.fonts &&
		!guide.brandName &&
		!guide.tagline &&
		!guide.website &&
		!guide.logo &&
		!guide.watermark &&
		!guide.voiceNotes &&
		!guide.visualNotes &&
		!guide.look
	);
}

export function isBrandGuidePatchEmpty(
	patch: BrandGuidePatch | null | undefined,
): boolean {
	if (!patch) return true;
	return Object.keys(patch).length === 0;
}

function compactBrandGuide(guide: BrandGuide): BrandGuide {
	const out: BrandGuide = {};
	if (guide.colors && Object.keys(guide.colors).length)
		out.colors = guide.colors;
	if (guide.fonts && (guide.fonts.heading || guide.fonts.body)) {
		out.fonts = guide.fonts;
	}
	if (guide.brandName) out.brandName = guide.brandName;
	if (guide.tagline) out.tagline = guide.tagline;
	if (guide.website) out.website = guide.website;
	if (guide.logo) out.logo = guide.logo;
	if (guide.watermark) out.watermark = guide.watermark;
	if (guide.voiceNotes) out.voiceNotes = guide.voiceNotes;
	if (guide.visualNotes) out.visualNotes = guide.visualNotes;
	if (guide.look) out.look = guide.look;
	return out;
}

function mergeHexField(
	base: string | undefined,
	patch: string | null | undefined,
): string | undefined {
	if (patch === undefined) return base;
	if (patch === null) return undefined;
	return patch;
}

function mergeFontRole(
	base: BrandFontRole | undefined,
	patch: BrandFontRole | null | undefined,
): BrandFontRole | undefined {
	if (patch === undefined) return base;
	if (patch === null) return undefined;
	// Both sides were parsed already: a family either of them holds was accepted
	// then, in a page that knew its pack or by a caller that vouched for it.
	const known = [base?.family, patch.family].filter((family): family is string => typeof family === "string");
	const next = parseFontRole({ ...base, ...patch }, { knownFonts: known });
	return next;
}

function mergeColors(
	base: BrandColors | undefined,
	patch: BrandGuidePatch["colors"],
): BrandColors | undefined {
	if (patch === undefined) return base;
	if (patch === null) return undefined;
	const next: BrandColors = {};
	const primary = mergeHexField(base?.primary, patch.primary);
	const secondary = mergeHexField(base?.secondary, patch.secondary);
	const accent = mergeHexField(base?.accent, patch.accent);
	const accent2 = mergeHexField(base?.accent2, patch.accent2);
	if (primary) next.primary = primary;
	if (secondary) next.secondary = secondary;
	if (accent) next.accent = accent;
	if (accent2) next.accent2 = accent2;
	return Object.keys(next).length ? next : undefined;
}

/**
 * Apply a sparse pipeline patch on top of a project (or empty) guide.
 * `null` on a patch field clears it.
 */
export function mergeBrandGuide(
	base: BrandGuide | null | undefined,
	patch: BrandGuidePatch | null | undefined,
): BrandGuide {
	const b = base ?? {};
	if (!patch || isBrandGuidePatchEmpty(patch)) return compactBrandGuide(b);

	const colors = mergeColors(b.colors, patch.colors);

	let fonts: BrandGuide["fonts"];
	if (patch.fonts === undefined) {
		fonts = b.fonts;
	} else if (patch.fonts === null) {
		fonts = undefined;
	} else {
		const heading = mergeFontRole(b.fonts?.heading, patch.fonts.heading);
		const body = mergeFontRole(b.fonts?.body, patch.fonts.body);
		fonts = dropEmpty({
			...(heading ? { heading } : {}),
			...(body ? { body } : {}),
		});
	}

	const brandName =
		patch.brandName === undefined
			? b.brandName
			: patch.brandName === null
				? undefined
				: patch.brandName;
	const tagline =
		patch.tagline === undefined
			? b.tagline
			: patch.tagline === null
				? undefined
				: patch.tagline;
	const website =
		patch.website === undefined
			? b.website
			: patch.website === null
				? undefined
				: patch.website;
	const logo =
		patch.logo === undefined
			? b.logo
			: patch.logo === null
				? undefined
				: patch.logo;
	const watermark =
		patch.watermark === undefined
			? b.watermark
			: patch.watermark === null
				? undefined
				: patch.watermark;
	const voiceNotes =
		patch.voiceNotes === undefined
			? b.voiceNotes
			: patch.voiceNotes === null
				? undefined
				: patch.voiceNotes;
	const visualNotes =
		patch.visualNotes === undefined
			? b.visualNotes
			: patch.visualNotes === null
				? undefined
				: patch.visualNotes;
	const look =
		patch.look === undefined ? b.look : patch.look === null ? undefined : patch.look;

	return compactBrandGuide({
		...(colors ? { colors } : {}),
		...(fonts ? { fonts } : {}),
		...(brandName ? { brandName } : {}),
		...(tagline ? { tagline } : {}),
		...(website ? { website } : {}),
		...(logo ? { logo } : {}),
		...(watermark ? { watermark } : {}),
		...(voiceNotes ? { voiceNotes } : {}),
		...(visualNotes ? { visualNotes } : {}),
		...(look ? { look } : {}),
	});
}

/**
 * Merge two pipeline patches, keeping `null` clears. Incoming wins per field.
 */
export function mergeBrandGuidePatch(
	existing: BrandGuidePatch | null | undefined,
	incoming: BrandGuidePatch | null | undefined,
): BrandGuidePatch {
	const a = existing ?? {};
	const b = incoming ?? {};
	const out: BrandGuidePatch = { ...a };

	if (b.colors === null) {
		out.colors = null;
	} else if (b.colors) {
		out.colors =
			a.colors && a.colors !== null
				? { ...a.colors, ...b.colors }
				: { ...b.colors };
	}

	if (b.fonts === null) {
		out.fonts = null;
	} else if (b.fonts) {
		out.fonts =
			a.fonts && a.fonts !== null ? { ...a.fonts, ...b.fonts } : { ...b.fonts };
	}

	if ("brandName" in b) out.brandName = b.brandName;
	if ("tagline" in b) out.tagline = b.tagline;
	if ("website" in b) out.website = b.website;
	if ("logo" in b) out.logo = b.logo;
	if ("watermark" in b) out.watermark = b.watermark;
	if ("voiceNotes" in b) out.voiceNotes = b.voiceNotes;
	if ("visualNotes" in b) out.visualNotes = b.visualNotes;
	if ("look" in b) out.look = b.look;
	return out;
}

function formatFontRole(
	label: string,
	role: BrandFontRole | undefined,
): string | null {
	if (!role) return null;
	const bits: string[] = [];
	if (role.family) bits.push(role.family);
	if (role.size) bits.push(`${role.size}px`);
	if (role.weight) bits.push(`weight ${role.weight}`);
	if (role.color) bits.push(role.color);
	return bits.length ? `${label}: ${bits.join(" ")}` : null;
}

/** Compact visual block for image / motion prompts. */
export function formatBrandGuideForPrompt(guide: BrandGuide): string {
	if (isBrandGuideEmpty(guide)) return "";
	const lines: string[] = [];
	const title = [guide.brandName, guide.tagline ? `— "${guide.tagline}"` : ""]
		.filter(Boolean)
		.join(" ");
	lines.push(
		title ? `${BRAND_GUIDE_PROMPT_MARK} ${title}` : BRAND_GUIDE_PROMPT_MARK,
	);

	if (guide.colors) {
		const parts = (
			[
				["primary", guide.colors.primary],
				["secondary", guide.colors.secondary],
				["accent", guide.colors.accent],
				["accent2", guide.colors.accent2],
			] as const
		)
			.filter(([, v]) => v)
			.map(([k, v]) => `${k} ${v}`);
		if (parts.length) lines.push(`Colors: ${parts.join(", ")}`);
	}

	const heading = formatFontRole("Heading", guide.fonts?.heading);
	const body = formatFontRole("Body", guide.fonts?.body);
	if (heading) lines.push(heading);
	if (body) lines.push(body);

	if (guide.logo?.url) lines.push(`Logo: ${guide.logo.url}`);
	if (guide.watermark?.url) {
		const pos = guide.watermark.position ?? "bottom-right";
		const opacity = guide.watermark.opacity ?? DEFAULT_WATERMARK_OPACITY;
		const scale = guide.watermark.scale ?? DEFAULT_WATERMARK_SCALE;
		lines.push(
			`Watermark: ${guide.watermark.url} at ${pos}, opacity ${opacity}, scale ${scale}`,
		);
	}
	if (guide.visualNotes) lines.push(`Visual: ${guide.visualNotes}`);
	return lines.join("\n");
}

/** Brand name + voice notes for social copy (no hex / fonts). */
export function formatBrandGuideForCopy(guide: BrandGuide): string {
	if (!guide.brandName && !guide.tagline && !guide.voiceNotes) return "";
	const lines: string[] = [];
	const title = [guide.brandName, guide.tagline ? `— "${guide.tagline}"` : ""]
		.filter(Boolean)
		.join(" ");
	if (title) lines.push(`Brand: ${title}`);
	if (guide.voiceNotes) lines.push(`Voice: ${guide.voiceNotes}`);
	return lines.join("\n");
}

/** Append the visual block once. Empty guide is a no-op. */
export function applyBrandGuideToPrompt(
	prompt: string,
	guide: BrandGuide | null | undefined,
): string {
	const block = guide ? formatBrandGuideForPrompt(guide) : "";
	if (!block) return prompt;
	if (prompt.includes(BRAND_GUIDE_PROMPT_MARK)) return prompt;
	const trimmed = prompt.trim();
	return trimmed ? `${trimmed}\n\n${block}` : block;
}

/** Shared MCP field: the agent writes this object on create and on edit. */
export const BRAND_GUIDE_FIELD_SCHEMA = {
	type: "object",
	additionalProperties: true,
	description:
		"Colors primary, secondary, accent, accent2 as #rrggbb. fonts.heading and fonts.body are { family, size, weight, color }. logo and watermark are { url, name?, fileId?, contentType? }. watermark also takes position (top-left, top-right, bottom-left, bottom-right), opacity (0-1), and scale (0.02-0.5). Also brandName, tagline, website (the end card shows it), voiceNotes, visualNotes. On edit, omit a field to keep it and pass null to clear that field.",
} as const;

export function brandGuideToJson(guide: BrandGuide): Record<string, unknown> {
	return compactBrandGuide(guide) as Record<string, unknown>;
}
