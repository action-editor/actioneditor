/**
 * User graphic kinds: "Save as my graphic" turns a few clips on the timeline
 * into a kind the Graphics panel, an MCP client and the Director can insert
 * again. Pure and browser-safe: the guest editor keeps these in IndexedDB
 * under `GUEST_GRAPHICS_STORE_KEY`; a signed-in account keeps them in
 * template_components (lib/template/components/user-kinds-db.ts).
 */

import type { GraphicGroup } from "./graphics-catalog";
import { isMotionSpec, type MotionSpec } from "./motion";
import type { SlotDef, ZoneRect } from "./types";

/** IndexedDB database / localStorage key for a guest's saved graphics. */
export const GUEST_GRAPHICS_STORE_KEY = "ec.guest.graphics";

export const USER_KIND_PREFIX = "user_";

/** The Director's enum stays short: builtin picks plus the freshest user kinds. */
export const DIRECTOR_KIND_CAP = 40;

/** How a clip of a graphic looks and sounds beside its content; whatever is left out, the insert decides. */
export interface UserKindLook {
	/** Rest zone as canvas fractions, when known. */
	zone?: ZoneRect;
	/** A text's whole style, its font size as on a canvas 1080 px on the short side. */
	style?: Record<string, unknown>;
	/** Where in its file a video or sound starts, seconds. */
	trimStart?: number;
	/** A video's or sound's volume, 1 as recorded. */
	volume?: number;
}

/** One clip of a graphic being saved, as the editor describes it. */
export interface UserKindClipInput extends UserKindLook {
	id: string;
	/** Editor clip kind: media, video, image, text, svg, shape, sticker, lottie, particle, sound… */
	kind: string;
	text?: string;
	src?: string;
	motion?: Partial<MotionSpec> | "custom" | null;
	/** Seconds on screen. */
	duration?: number;
	/** Offset from the graphic's first clip, seconds. */
	offsetSec?: number;
}

/** A saved user kind. Same shape the catalog's `GraphicKindDef` exposes to pickers, plus the recipe. */
export interface UserGraphicKind {
	slug: string;
	name: string;
	description: string;
	family: "graphic";
	group: GraphicGroup;
	slots: SlotDef[];
	defaultMotion: Partial<MotionSpec>;
	defaultSeconds: number;
	minGapSec: number;
	directorPick: boolean;
	/** Dominant colours, for the panel tile. */
	colors?: string[];
	/** Thumbnail data URL or https URL. */
	preview?: string;
	/** The clips the kind re-inserts, slot keys attached. */
	pieces: UserKindPiece[];
	createdAt: string;
	lastUsedAt?: string;
	useCount?: number;
}

export interface UserKindPiece extends UserKindLook {
	kind: string;
	/** Slot this piece is filled from (MEDIA, MEDIA_2, TEXT_1…), or none for a fixed piece. */
	slot?: string;
	/** Fixed content when the piece has no slot (a sticker, a shape). */
	text?: string;
	src?: string;
	motion?: Partial<MotionSpec> | "custom";
	durationSec: number;
	offsetSec: number;
}

const MEDIA_KINDS = new Set(["media", "video", "image"]);
const TEXT_KINDS = new Set(["text"]);

export function isUserKindSlug(slug: string): boolean {
	return slug.startsWith(USER_KIND_PREFIX);
}

/** A slug-safe id: lower-case letters, digits and underscores. */
export function userKindSlug(id: string): string {
	const safe = id
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return `${USER_KIND_PREFIX}${safe || "graphic"}`;
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

/**
 * Build a user kind from the clips a person selected. Media clips become
 * MEDIA, MEDIA_2, …; text clips TEXT_1, TEXT_2, …; everything else (stickers,
 * shapes, Lotties, particles, sounds) is kept as a fixed piece. The first
 * clip's motion spec is the kind's default motion; "custom" or none leaves
 * the default empty so the Look decides.
 */
export function inferUserKind(input: {
	clips: UserKindClipInput[];
	name: string;
	id: string;
	description?: string;
	preview?: string;
	colors?: string[];
	now?: Date;
}): UserGraphicKind {
	const clips = input.clips.filter((c) => c && typeof c.id === "string");
	if (clips.length === 0) throw new Error("A graphic needs at least one clip");
	const slots: SlotDef[] = [];
	const pieces: UserKindPiece[] = [];
	let mediaCount = 0;
	let textCount = 0;
	const starts = clips.map((c) => c.offsetSec ?? 0);
	const first = Math.min(...starts);
	for (const clip of clips) {
		const kind = String(clip.kind || "media").toLowerCase();
		const durationSec = round1(
			typeof clip.duration === "number" && clip.duration > 0 ? clip.duration : 4,
		);
		const offsetSec = round1((clip.offsetSec ?? 0) - first);
		const motion =
			clip.motion === "custom"
				? "custom"
				: clip.motion && typeof clip.motion === "object"
					? clip.motion
					: undefined;
		const base: UserKindPiece = {
			kind,
			durationSec,
			offsetSec,
			...(motion ? { motion } : {}),
			...(clip.zone ? { zone: clip.zone } : {}),
			...(clip.style ? { style: clip.style } : {}),
			...(clip.trimStart ? { trimStart: clip.trimStart } : {}),
			...(clip.volume !== undefined && clip.volume !== 1 ? { volume: clip.volume } : {}),
		};
		if (MEDIA_KINDS.has(kind)) {
			mediaCount += 1;
			const key = mediaCount === 1 ? "MEDIA" : `MEDIA_${mediaCount}`;
			slots.push({ key, type: "media", required: true, ...(clip.src ? { hint: clip.src } : {}) });
			pieces.push({ ...base, slot: key, ...(clip.src ? { src: clip.src } : {}) });
		} else if (TEXT_KINDS.has(kind)) {
			textCount += 1;
			const key = `TEXT_${textCount}`;
			const maxLength = Math.max(24, Math.min(140, (clip.text?.length ?? 0) * 2 || 40));
			slots.push({
				key,
				type: "text",
				required: true,
				maxLength,
				...(clip.text ? { hint: clip.text.slice(0, 40) } : {}),
			});
			pieces.push({ ...base, slot: key, ...(clip.text ? { text: clip.text } : {}) });
		} else {
			pieces.push({
				...base,
				...(clip.text ? { text: clip.text } : {}),
				...(clip.src ? { src: clip.src } : {}),
			});
		}
	}
	const firstMotion = clips.find((c) => c.motion && c.motion !== "custom" && isMotionSpec(c.motion))?.motion;
	const defaultMotion: Partial<MotionSpec> =
		firstMotion && typeof firstMotion === "object" ? { ...firstMotion } : {};
	const defaultSeconds = round1(
		Math.max(...pieces.map((p) => p.offsetSec + p.durationSec), 1),
	);
	const group: GraphicGroup =
		mediaCount > 0 ? "media" : textCount > 0 ? "text" : "shape";
	const name = input.name.trim() || "My graphic";
	return {
		slug: userKindSlug(input.id),
		name,
		description:
			input.description?.trim() ||
			`${name}: ${mediaCount} media, ${textCount} text, ${pieces.length - mediaCount - textCount} fixed piece(s).`,
		family: "graphic",
		group,
		slots,
		defaultMotion,
		defaultSeconds,
		minGapSec: 6,
		directorPick: true,
		...(input.colors?.length ? { colors: input.colors } : {}),
		...(input.preview ? { preview: input.preview } : {}),
		pieces,
		createdAt: (input.now ?? new Date()).toISOString(),
		useCount: 0,
	};
}

/**
 * The slugs the Director may pick: every builtin, then user kinds newest-used
 * first. When the list would pass `cap`, the oldest unused user kinds are
 * dropped first, then the least recently used ones.
 */
export function capDirectorKinds(
	builtin: string[],
	user: UserGraphicKind[],
	cap = DIRECTOR_KIND_CAP,
): string[] {
	const room = Math.max(0, cap - builtin.length);
	const ranked = [...user].sort((a, b) => {
		const aUsed = a.lastUsedAt ? Date.parse(a.lastUsedAt) : Number.NaN;
		const bUsed = b.lastUsedAt ? Date.parse(b.lastUsedAt) : Number.NaN;
		const aHas = Number.isFinite(aUsed);
		const bHas = Number.isFinite(bUsed);
		if (aHas && bHas) return bUsed - aUsed;
		if (aHas !== bHas) return aHas ? -1 : 1;
		return Date.parse(b.createdAt) - Date.parse(a.createdAt);
	});
	return [...builtin, ...ranked.slice(0, room).map((k) => k.slug)];
}

/** The compact shape `template_component_list { family: "graphic" }` returns for a user kind. */
export function compactUserKind(kind: UserGraphicKind): {
	slug: string;
	name: string;
	description: string;
	group: GraphicGroup;
	slots: SlotDef[];
	defaultMotion: Partial<MotionSpec>;
	defaultSeconds: number;
	minGapSec: number;
	user: true;
	preview?: string;
} {
	return {
		slug: kind.slug,
		name: kind.name,
		description: kind.description,
		group: kind.group,
		slots: kind.slots,
		defaultMotion: kind.defaultMotion,
		defaultSeconds: kind.defaultSeconds,
		minGapSec: kind.minGapSec,
		user: true,
		...(kind.preview ? { preview: kind.preview } : {}),
	};
}

/** Accept a kind from the wire (an MCP arg or a stored row); throws on a shape that is not a kind. */
export function parseUserGraphicKind(raw: unknown): UserGraphicKind {
	if (!raw || typeof raw !== "object") throw new Error("kind must be an object");
	const o = raw as Record<string, unknown>;
	const slug = typeof o.slug === "string" ? o.slug : "";
	if (!isUserKindSlug(slug)) throw new Error(`kind.slug must start with "${USER_KIND_PREFIX}"`);
	const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : "My graphic";
	const slots = Array.isArray(o.slots) ? (o.slots as SlotDef[]).filter((s) => s && typeof s.key === "string") : [];
	const pieces = Array.isArray(o.pieces) ? (o.pieces as UserKindPiece[]) : [];
	const group = (["media", "diagram", "text", "shape", "particle", "lottie"] as const).includes(
		o.group as GraphicGroup,
	)
		? (o.group as GraphicGroup)
		: "media";
	return {
		slug,
		name,
		description: typeof o.description === "string" ? o.description : name,
		family: "graphic",
		group,
		slots,
		defaultMotion:
			o.defaultMotion && typeof o.defaultMotion === "object" ? (o.defaultMotion as Partial<MotionSpec>) : {},
		defaultSeconds: typeof o.defaultSeconds === "number" && o.defaultSeconds > 0 ? o.defaultSeconds : 4,
		minGapSec: typeof o.minGapSec === "number" ? o.minGapSec : 6,
		directorPick: o.directorPick !== false,
		...(Array.isArray(o.colors) ? { colors: (o.colors as unknown[]).filter((c): c is string => typeof c === "string") } : {}),
		...(typeof o.preview === "string" ? { preview: o.preview } : {}),
		pieces,
		createdAt: typeof o.createdAt === "string" ? o.createdAt : new Date().toISOString(),
		...(typeof o.lastUsedAt === "string" ? { lastUsedAt: o.lastUsedAt } : {}),
		...(typeof o.useCount === "number" ? { useCount: o.useCount } : {}),
	};
}
