import { isAvatarMeshRef } from "@/lib/avatar/meshes";

export type AvatarSubjectKind = "ai" | "human";

export type AvatarMediaRef = {
	url: string;
	name?: string;
	fileId?: string;
	sourceId?: string;
	provider?: string;
	contentType?: string;
	kind?: "photo" | "glb_frame" | "model";
	/** Garment slug only, e.g. "t-shirt". */
	top?: string;
	/** Basic color word, stored lowercase. */
	topColor?: string;
	bottom?: string;
	bottomColor?: string;
	/** 0 = thinnest of this pose, 100 = heaviest. One decimal. */
	build?: number;
	/** Hip width / head width. The rank is derived from this. */
	buildRatio?: number;
	/** How this still entered the library. */
	origin?: "upload" | "library" | "generated";
	/** How many times an avatar photo was edited to produce this still. */
	editCount?: number;
	/** Photos this still was generated from. */
	editedFrom?: string[];
	/** Older rows: a vision job once refused to describe the still (the minor rule was dropped 2026-11-01). */
	looksSkipped?: "minor";
	activity?: string;
	action?: string;
	location?: string;
	/** Eligible as Auto Picture 1 when no still is marked source. */
	pinned?: boolean;
	/** This-session compose Picture 1. One still per avatar. */
	sourceStill?: boolean;
	/** ISO time when vision or a person last wrote look tags. */
	inspectedAt?: string;
	/** SHA-256 of file bytes. */
	contentHash?: string;
	/** Canonical URL when this row is a byte-identical copy. */
	duplicateOf?: string;
};

/** One place the avatar posts: its name there and the address, entered together. */
export type AvatarPlatform = { name: string; url: string };

/** Pairs with neither a name nor an address are dropped. */
export function parseAvatarPlatforms(raw: unknown): AvatarPlatform[] {
	if (!Array.isArray(raw)) return [];
	const out: AvatarPlatform[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name = typeof rec.name === "string" ? rec.name.trim() : "";
		const url = typeof rec.url === "string" ? rec.url.trim() : "";
		if (name || url) out.push({ name, url });
	}
	return out;
}

export type PipelineAvatarUniqueness = "off" | "generative" | "strict" | "strictest";
export type PipelineAvatarPresence = "full" | "appearance";

export type PipelineAvatarsSettings = {
	avatarIds: string[];
	requireInEveryVideo: boolean;
	requirePresence?: PipelineAvatarPresence;
	uniqueness: PipelineAvatarUniqueness;
};

/** Require-in-every-video policy for selected objects. Membership stays on `objectIds`. */
export type PipelineObjectsSettings = {
	requireInEveryVideo: boolean;
	requirePresence?: PipelineAvatarPresence;
};

export const DEFAULT_PIPELINE_AVATARS: PipelineAvatarsSettings = {
	avatarIds: [],
	requireInEveryVideo: false,
	uniqueness: "off",
};

export const DEFAULT_PIPELINE_OBJECTS: PipelineObjectsSettings = {
	requireInEveryVideo: false,
};

export function parsePipelineObjects(
	raw: unknown,
): PipelineObjectsSettings {
	if (!raw || typeof raw !== "object") return { ...DEFAULT_PIPELINE_OBJECTS };
	const o = raw as Record<string, unknown>;
	const requirePresence =
		o.requirePresence === "full" || o.requirePresence === "appearance"
			? o.requirePresence
			: undefined;
	return {
		requireInEveryVideo: o.requireInEveryVideo === true,
		requirePresence,
	};
}

export function parsePipelineAvatars(
	raw: unknown,
): PipelineAvatarsSettings {
	if (!raw || typeof raw !== "object") return { ...DEFAULT_PIPELINE_AVATARS };
	const o = raw as Record<string, unknown>;
	const uniqueness =
		o.uniqueness === "generative" ||
		o.uniqueness === "strict" ||
		o.uniqueness === "strictest" ||
		o.uniqueness === "off"
			? o.uniqueness
			: "off";
	const requirePresence =
		o.requirePresence === "full" || o.requirePresence === "appearance"
			? o.requirePresence
			: undefined;
	const avatarIds = Array.isArray(o.avatarIds)
		? o.avatarIds.filter((id): id is string => typeof id === "string" && id.length > 0)
		: [];
	return {
		avatarIds,
		requireInEveryVideo: o.requireInEveryVideo === true,
		requirePresence,
		uniqueness,
	};
}

function optLookText(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed ? trimmed : undefined;
}

function optLookColor(raw: unknown): string | undefined {
	const text = optLookText(raw);
	return text ? text.toLowerCase() : undefined;
}

function optLookBuild(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
	if (!Number.isFinite(n)) return undefined;
	return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function parseOneMediaRef(o: Record<string, unknown>): AvatarMediaRef | null {
	const url = typeof o.url === "string" ? o.url.trim() : "";
	if (!url) return null;
	const ref: AvatarMediaRef = { url };
	const name = optLookText(o.name);
	if (name) ref.name = name;
	const fileId = optLookText(o.fileId);
	if (fileId) ref.fileId = fileId;
	const sourceId = optLookText(o.sourceId);
	if (sourceId) ref.sourceId = sourceId;
	const provider = optLookText(o.provider);
	if (provider) ref.provider = provider;
	const contentType = optLookText(o.contentType);
	if (contentType) ref.contentType = contentType;
	if (o.kind === "glb_frame" || o.kind === "photo" || o.kind === "model") ref.kind = o.kind;
	const top = optLookText(o.top);
	if (top) ref.top = top;
	const topColor = optLookColor(o.topColor);
	if (topColor) ref.topColor = topColor;
	const bottom = optLookText(o.bottom);
	if (bottom) ref.bottom = bottom;
	const bottomColor = optLookColor(o.bottomColor);
	if (bottomColor) ref.bottomColor = bottomColor;
	const build = optLookBuild(o.build);
	if (build !== undefined) ref.build = build;
	const buildRatio = typeof o.buildRatio === "number" && Number.isFinite(o.buildRatio) ? o.buildRatio : undefined;
	if (buildRatio !== undefined && buildRatio > 0) ref.buildRatio = buildRatio;
	if (o.origin === "upload" || o.origin === "library" || o.origin === "generated") ref.origin = o.origin;
	if (typeof o.editCount === "number" && Number.isFinite(o.editCount) && o.editCount >= 0) {
		ref.editCount = Math.floor(o.editCount);
	}
	if (Array.isArray(o.editedFrom)) {
		const editedFrom = o.editedFrom.filter((url): url is string => typeof url === "string" && url.startsWith("http"));
		if (editedFrom.length) ref.editedFrom = editedFrom;
	}
	if (o.looksSkipped === "minor") ref.looksSkipped = "minor";
	const activity = optLookText(o.activity);
	if (activity) ref.activity = activity;
	const action = optLookText(o.action);
	if (action) ref.action = action;
	const location = optLookText(o.location);
	if (location) ref.location = location;
	if (o.pinned === true || o.pinned === false) ref.pinned = o.pinned;
	if (o.sourceStill === true || o.sourceStill === false) ref.sourceStill = o.sourceStill;
	const inspectedAt = optLookText(o.inspectedAt);
	if (inspectedAt) ref.inspectedAt = inspectedAt;
	const contentHash = optLookText(o.contentHash);
	if (contentHash) ref.contentHash = contentHash;
	if (o.duplicateOf === null || o.duplicateOf === "") ref.duplicateOf = "";
	else {
		const duplicateOf = optLookText(o.duplicateOf);
		if (duplicateOf) ref.duplicateOf = duplicateOf;
	}
	return ref;
}

export function parseMediaRefs(raw: unknown): AvatarMediaRef[] {
	if (!Array.isArray(raw)) return [];
	const out: AvatarMediaRef[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const ref = parseOneMediaRef(item as Record<string, unknown>);
		if (ref) out.push(ref);
	}
	return out;
}

const LOOK_KEEP_KEYS = [
	"top",
	"topColor",
	"bottom",
	"bottomColor",
	"build",
	"buildRatio",
	"origin",
	"editCount",
	"editedFrom",
	"looksSkipped",
	"activity",
	"action",
	"location",
	"pinned",
	"sourceStill",
	"inspectedAt",
	"contentHash",
	"duplicateOf",
] as const;

/**
 * Incoming non-empty look tags win. Blank or omitted tags keep the stored row
 * so a Save opened before Inspect finished cannot wipe writeback.
 * URLs the client omits are dropped (the owner removed that still).
 * Character GLBs are not stills. A photo-only save keeps them. A save that
 * includes any GLB replaces the mesh list with that save.
 */
export function mergeAvatarSourceImages(existingRaw: unknown, incomingRaw: unknown): AvatarMediaRef[] {
	const existing = parseMediaRefs(existingRaw);
	const incoming = parseMediaRefs(incomingRaw);
	const byUrl = new Map(existing.map((row) => [row.url, row]));
	const mergeOne = (next: AvatarMediaRef): AvatarMediaRef => {
		const prev = byUrl.get(next.url);
		if (!prev) return next;
		const merged: AvatarMediaRef = { ...prev, ...next };
		for (const key of LOOK_KEEP_KEYS) {
			if (next[key] === undefined && prev[key] !== undefined) {
				(merged as Record<string, unknown>)[key] = prev[key];
			}
		}
		if (next.duplicateOf === "") delete merged.duplicateOf;
		return merged;
	};
	const incomingModels = incoming.filter((row) => isAvatarMeshRef(row));
	const models = (incomingModels.length ? incomingModels : existing.filter((row) => isAvatarMeshRef(row))).map(
		mergeOne,
	);
	const stills = incoming.filter((row) => !isAvatarMeshRef(row)).map(mergeOne);
	const stillUrls = new Set(stills.map((row) => row.url));
	return [...stills, ...models.filter((row) => !stillUrls.has(row.url))];
}

export function parseStringList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
}
