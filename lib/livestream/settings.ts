/**
 * OBS / editor-rail playlist settings. Pure helpers — no Supabase.
 * Membership lives in settings.items, not livestream_playlist_items.
 */

import {
	RATIO_PRESETS,
	dimensionsFor,
	normalizeRatioId,
	ratioParts,
} from "@/lib/mcp/video-format";
// Each kind of item, as a table. It imports this file too: neither uses the other while loading.
import { expandItem, PLAYLIST_ITEM_KIND_IDS, parseStoredItem } from "./item-kinds";

/** Any `w:h` id — presets (16:9, 9:16, 1:1, …) or a custom pair (16:10). */
export type CanvasRatio = string;

/** Presets shown in livestream settings. 3:4 is common in Generate but not the MCP catalog. */
export const LIVESTREAM_RATIO_PRESETS: readonly {
	id: string;
	label: string;
}[] = [
	...RATIO_PRESETS.map((p) => ({ id: p.id, label: p.label })),
	...[{ id: "3:4", label: "Portrait 3:4" }].filter(
		(p) => !RATIO_PRESETS.some((r) => r.id === p.id),
	),
];

const LIVESTREAM_PRESET_IDS = new Set(LIVESTREAM_RATIO_PRESETS.map((p) => p.id));

/** OBS Browser Source default — 1080 on the short side (same as today's 16:9 / 9:16). */
export const LIVESTREAM_SHORT_SIDE = 1080;

/** Closer than this is the same shape (4:5 vs 3:4 must stay distinct). */
const RATIO_MATCH_TOLERANCE = 0.03;

export type PlaylistItemKind = "source" | "template_group";

export type SourceMediaKind = "video" | "image" | "audio";

export const DEFAULT_IMAGE_HOLD_SEC = 8;

/** OBS player poll while the livestream is On. Player cuts locally; this only refreshes the queued next slot. */
export const LIVE_POLL_MS = 10_000;
/** OBS player poll while Off / awaiting a session restart. */
export const IDLE_POLL_MS = 60_000;
/** Reload the Browser Source player and start the playlist over. */
export const DEFAULT_RESTART_EVERY_HOURS = 24;

export function nextLivestreamName(existing: Iterable<string>): string {
	const used = new Set(
		[...existing].map((n) => n.trim().toLowerCase()).filter(Boolean),
	);
	let i = 1;
	while (used.has(`livestream ${i}`)) i += 1;
	return `Livestream ${i}`;
}

function evenPx(n: number): number {
	const v = Math.max(16, Math.round(n));
	return v % 2 === 0 ? v : v + 1;
}

export function parseCanvasRatio(raw: unknown): CanvasRatio | null {
	return normalizeRatioId(raw);
}

export function parseCanvasPx(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
	if (!Number.isFinite(n) || n < 16) return undefined;
	return evenPx(n);
}

export function canvasPixels(
	ratio: CanvasRatio,
	size?: { width?: number | null; height?: number | null } | null,
): { width: number; height: number } {
	const w = size?.width && size.width > 0 ? size.width : undefined;
	const h = size?.height && size.height > 0 ? size.height : undefined;
	if (w && h) return { width: evenPx(w), height: evenPx(h) };
	const parts = ratioParts(ratio) ?? { w: 16, h: 9 };
	if (w) return { width: evenPx(w), height: evenPx((w * parts.h) / parts.w) };
	if (h) return { width: evenPx((h * parts.w) / parts.h), height: evenPx(h) };
	return dimensionsFor(parts.w, parts.h, LIVESTREAM_SHORT_SIDE);
}

export function playlistCanvasPixels(settings: {
	canvasRatio: CanvasRatio;
	canvasWidth?: number | null;
	canvasHeight?: number | null;
}): { width: number; height: number } {
	return canvasPixels(settings.canvasRatio, {
		width: settings.canvasWidth,
		height: settings.canvasHeight,
	});
}

/** Nearest preset id, or the reduced custom `w:h`. Null if the frame is invalid. */
export function ratioFromPixels(
	width: number,
	height: number,
): CanvasRatio | null {
	if (!(width > 0) || !(height > 0)) return null;
	const a = width / height;
	let best: { id: string; dist: number } | null = null;
	for (const preset of LIVESTREAM_RATIO_PRESETS) {
		const parts = ratioParts(preset.id);
		if (!parts) continue;
		const dist = Math.abs(a - parts.w / parts.h);
		if (!best || dist < best.dist) best = { id: preset.id, dist };
	}
	if (best && best.dist < RATIO_MATCH_TOLERANCE) return best.id;
	return normalizeRatioId(`${Math.round(width)}:${Math.round(height)}`);
}

export function ratiosMatch(a: string, b: string): boolean {
	const pa = ratioParts(a);
	const pb = ratioParts(b);
	if (!pa || !pb) return a.trim() === b.trim();
	return Math.abs(pa.w / pa.h - pb.w / pb.h) < RATIO_MATCH_TOLERANCE;
}

export function matchingRatioKey(
	keys: Iterable<string>,
	canvas: string,
): string | null {
	const list = [...keys];
	const exact = list.find((k) => k === canvas);
	if (exact) return exact;
	return list.find((k) => ratiosMatch(k, canvas)) ?? null;
}

export function isLivestreamPresetRatio(ratio: string): boolean {
	return LIVESTREAM_PRESET_IDS.has(ratio);
}

export function canvasLabel(
	ratio: CanvasRatio,
	size?: { width?: number | null; height?: number | null } | null,
): string {
	const { width, height } = canvasPixels(ratio, size);
	return `${ratio} · ${width}×${height}`;
}

export function isGenericLivestreamName(name: string): boolean {
	const n = name.trim().toLowerCase();
	return (
		!n ||
		n === "new livestream" ||
		n === "stream-probe" ||
		n === "stream probe"
	);
}

export interface SourcePlaylistItem {
	id: string;
	kind: "source";
	name?: string;
	pipelineId?: string | null;
	fileId?: string | null;
	url?: string | null;
	mediaKind?: SourceMediaKind;
	/** Still / hold length. Required for photos; optional cap for audio. */
	durationSec?: number;
}

export interface TemplateGroupPlaylistItem {
	id: string;
	kind: "template_group";
	name?: string;
	pipelineId: string;
	groupId: string;
	localGroupId?: string | null;
}

export type PlaylistItem = SourcePlaylistItem | TemplateGroupPlaylistItem;

export interface PlaylistSettings {
	canvasRatio: CanvasRatio;
	/** Exact OBS pixels when the user picked a custom size. Absent → 1080 short side. */
	canvasWidth?: number;
	canvasHeight?: number;
	loop: boolean;
	endItem: PlaylistItem | null;
	items: PlaylistItem[];
	groups: Record<string, unknown>;
	/** Off → OBS player idles (60s poll, no slots). Missing on old rows parses as on. */
	enabled: boolean;
	/** Hours between player-session restarts. Null = never. */
	restartEveryHours: number | null;
	/** ISO time of the current On session (or last restart). */
	liveStartedAt: string | null;
	/** Bumped on On and on restart so the Browser Source reloads. */
	sessionEpoch: number;
	/** Static slate shown while Off. HTTPS image URL. */
	idleImageUrl: string | null;
	idleImageName: string | null;
}

export interface PlaylistPlayhead {
	nowPlayingItemId: string | null;
	nowPlayingSlotIndex: number;
	playheadSec: number;
	skipEpoch: number;
}

export interface MergeRowHint {
	id: string;
	title: string;
	ignored?: boolean;
}

export interface ExpandedSlot {
	slotIndex: number;
	itemId: string;
	kind: PlaylistItemKind;
	rowId: string | null;
	rowIndex: number | null;
	title: string;
	isBumper: boolean;
}

export function defaultSettings(loop = true): PlaylistSettings {
	return {
		canvasRatio: "16:9",
		loop,
		endItem: null,
		items: [],
		groups: {},
		enabled: false,
		restartEveryHours: DEFAULT_RESTART_EVERY_HOURS,
		liveStartedAt: null,
		sessionEpoch: 0,
		idleImageUrl: null,
		idleImageName: null,
	};
}

export function parseIdleImageUrl(raw: unknown): string | null {
	if (raw === null || raw === "") return null;
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	if (!url) return null;
	try {
		const u = new URL(url);
		if (u.protocol !== "https:") return null;
		return u.toString();
	} catch {
		return null;
	}
}

export function livestreamPollMs(enabled: boolean): number {
	return enabled ? LIVE_POLL_MS : IDLE_POLL_MS;
}

export function parseRestartEveryHours(
	raw: unknown,
	fallback: number | null = DEFAULT_RESTART_EVERY_HOURS,
): number | null {
	if (raw === undefined) return fallback;
	if (raw === null || raw === 0 || raw === "0" || raw === false) return null;
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
	if (!Number.isFinite(n) || n <= 0) return null;
	return Math.min(168, Math.max(1, Math.round(n)));
}

function parseLiveStartedAt(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseSessionEpoch(raw: unknown): number {
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
	if (!Number.isFinite(n) || n < 0) return 0;
	return Math.floor(n);
}

export function nextRestartAtMs(
	settings: Pick<
		PlaylistSettings,
		"enabled" | "restartEveryHours" | "liveStartedAt"
	>,
	now = Date.now(),
): number | null {
	if (!settings.enabled || !settings.restartEveryHours || !settings.liveStartedAt) {
		return null;
	}
	const start = Date.parse(settings.liveStartedAt);
	if (!Number.isFinite(start)) return null;
	return start + settings.restartEveryHours * 3600 * 1000;
}

export function restartDue(
	settings: Pick<
		PlaylistSettings,
		"enabled" | "restartEveryHours" | "liveStartedAt"
	>,
	now = Date.now(),
): boolean {
	const at = nextRestartAtMs(settings, now);
	return at != null && now >= at;
}

export function applyEnabledChange(
	settings: PlaylistSettings,
	enabled: boolean,
	now = Date.now(),
): PlaylistSettings {
	if (enabled === settings.enabled) return settings;
	if (enabled) {
		return {
			...settings,
			enabled: true,
			liveStartedAt: new Date(now).toISOString(),
			sessionEpoch: settings.sessionEpoch + 1,
		};
	}
	return {
		...settings,
		enabled: false,
		liveStartedAt: null,
	};
}

export function applyLivestreamRestart(
	settings: PlaylistSettings,
	playhead: PlaylistPlayhead,
	now = Date.now(),
): { settings: PlaylistSettings; playhead: PlaylistPlayhead } {
	return {
		settings: {
			...settings,
			enabled: true,
			liveStartedAt: new Date(now).toISOString(),
			sessionEpoch: settings.sessionEpoch + 1,
		},
		playhead: {
			nowPlayingItemId: null,
			nowPlayingSlotIndex: 0,
			playheadSec: 0,
			skipEpoch: playhead.skipEpoch + 1,
		},
	};
}

export function tickLivestreamClock(
	settings: PlaylistSettings,
	playhead: PlaylistPlayhead,
	now = Date.now(),
): {
	settings: PlaylistSettings;
	playhead: PlaylistPlayhead;
	changed: boolean;
	restarted: boolean;
} {
	if (!settings.enabled) {
		return { settings, playhead, changed: false, restarted: false };
	}
	if (!settings.liveStartedAt) {
		return {
			settings: { ...settings, liveStartedAt: new Date(now).toISOString() },
			playhead,
			changed: true,
			restarted: false,
		};
	}
	if (!restartDue(settings, now)) {
		return { settings, playhead, changed: false, restarted: false };
	}
	const next = applyLivestreamRestart(settings, playhead, now);
	return { ...next, changed: true, restarted: true };
}

export function newItemId(): string {
	return crypto.randomUUID();
}

function asRatio(raw: unknown): CanvasRatio {
	return parseCanvasRatio(raw) ?? "16:9";
}

function asOptionalPx(
	raw: unknown,
	fallback?: number,
): number | undefined {
	if (raw === null) return undefined;
	if (raw === undefined) return fallback;
	return parseCanvasPx(raw) ?? fallback;
}

function parseOneItem(raw: unknown, fallbackId?: string): PlaylistItem | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const id =
		typeof o.id === "string" && o.id.trim()
			? o.id.trim()
			: (fallbackId ?? newItemId());
	const name = typeof o.name === "string" ? o.name : undefined;
	return parseStoredItem(o, { id, name });
}

export function parseSettings(
	raw: unknown,
	loopColumn?: boolean,
): PlaylistSettings {
	const base = defaultSettings(loopColumn !== false);
	if (!raw || typeof raw !== "object") {
		if (typeof loopColumn === "boolean") base.loop = loopColumn;
		return base;
	}
	const o = raw as Record<string, unknown>;
	const items: PlaylistItem[] = [];
	if (Array.isArray(o.items)) {
		for (const row of o.items) {
			const item = parseOneItem(row);
			if (item) items.push(item);
		}
	}
	const groups =
		o.groups && typeof o.groups === "object" && !Array.isArray(o.groups)
			? { ...(o.groups as Record<string, unknown>) }
			: {};
	const loop =
		typeof o.loop === "boolean"
			? o.loop
			: typeof loopColumn === "boolean"
				? loopColumn
				: true;
	const canvasRatio = asRatio(o.canvasRatio);
	const canvasWidth = asOptionalPx(o.canvasWidth);
	const canvasHeight = asOptionalPx(o.canvasHeight);
	const idleImageUrl = parseIdleImageUrl(o.idleImageUrl);
	return {
		canvasRatio,
		canvasWidth,
		canvasHeight,
		loop,
		endItem: parseOneItem(o.endItem),
		items,
		groups,
		enabled: o.enabled === undefined ? true : o.enabled === true,
		restartEveryHours: parseRestartEveryHours(o.restartEveryHours),
		liveStartedAt: parseLiveStartedAt(o.liveStartedAt),
		sessionEpoch: parseSessionEpoch(o.sessionEpoch),
		idleImageUrl,
		idleImageName:
			idleImageUrl &&
			typeof o.idleImageName === "string" &&
			o.idleImageName.trim()
				? o.idleImageName.trim()
				: null,
	};
}

export function assertLoopValid(settings: PlaylistSettings): void {
	if (!settings.loop && !settings.endItem) {
		throw new Error(
			`loop:false requires endItem (${PLAYLIST_ITEM_KIND_IDS.join(" or ")} bumper)`,
		);
	}
}

export function parseMediaKind(raw: unknown): SourceMediaKind | undefined {
	return raw === "video" || raw === "image" || raw === "audio" ? raw : undefined;
}

export function parseDurationSec(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.min(3600, Math.max(0.5, n));
}

export function classifySourceMedia(
	name: string,
	url = "",
	contentType = "",
): SourceMediaKind {
	const ct = contentType.toLowerCase();
	const hay = `${name}\n${url}`.toLowerCase();
	if (ct.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif|bmp|svg)(\?|#|$)/im.test(hay)) {
		return "image";
	}
	if (
		ct.startsWith("audio/") ||
		/\.(mp3|wav|ogg|m4a|aac|flac|wma)(\?|#|$)/im.test(hay)
	) {
		return "audio";
	}
	return "video";
}

export function sourceItemInputValid(item: SourcePlaylistItem): boolean {
	const url = (item.url ?? "").trim();
	const fileId = (item.fileId ?? "").trim();
	return Boolean(url || fileId);
}

export function addItems(
	settings: PlaylistSettings,
	incoming: PlaylistItem[],
): PlaylistSettings {
	return { ...settings, items: [...settings.items, ...incoming] };
}

export function removeItems(
	settings: PlaylistSettings,
	itemIds: string[],
	playhead: PlaylistPlayhead,
): { settings: PlaylistSettings; removedNowPlaying: boolean } {
	const drop = new Set(itemIds);
	const next = settings.items.filter((i) => !drop.has(i.id));
	const removedNowPlaying = Boolean(
		playhead.nowPlayingItemId && drop.has(playhead.nowPlayingItemId),
	);
	return { settings: { ...settings, items: next }, removedNowPlaying };
}

export function sameMembership(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	const counts = new Map<string, number>();
	for (const id of a) counts.set(id, (counts.get(id) ?? 0) + 1);
	for (const id of b) {
		const n = counts.get(id);
		if (!n) return false;
		counts.set(id, n - 1);
	}
	return [...counts.values()].every((n) => n === 0);
}

export function reorderItems(
	settings: PlaylistSettings,
	itemIds: string[],
): PlaylistSettings {
	const currentIds = settings.items.map((i) => i.id);
	if (!sameMembership(currentIds, itemIds)) {
		throw new Error("reorder set differs from current membership");
	}
	const byId = new Map(settings.items.map((i) => [i.id, i]));
	return {
		...settings,
		items: itemIds.map((id) => byId.get(id)!),
	};
}

export function patchSettings(
	settings: PlaylistSettings,
	patch: Partial<
		Pick<
			PlaylistSettings,
			| "canvasRatio"
			| "canvasWidth"
			| "canvasHeight"
			| "loop"
			| "endItem"
			| "groups"
			| "enabled"
			| "restartEveryHours"
			| "liveStartedAt"
			| "sessionEpoch"
			| "idleImageUrl"
			| "idleImageName"
		>
	> & { name?: never },
): PlaylistSettings {
	return {
		...settings,
		...patch,
		items: settings.items,
		groups: patch.groups ?? settings.groups,
	};
}

export function expandPlaylist(
	settings: PlaylistSettings,
	groupRows: Record<string, MergeRowHint[]>,
): ExpandedSlot[] {
	const slots: ExpandedSlot[] = [];
	const pushItem = (item: PlaylistItem, isBumper: boolean) => {
		for (const seed of expandItem(item, groupRows[item.id] ?? [])) {
			slots.push({
				slotIndex: slots.length,
				itemId: item.id,
				...seed,
				isBumper,
			});
		}
	};
	for (const item of settings.items) pushItem(item, false);
	if (!settings.loop && settings.endItem) {
		pushItem(settings.endItem, true);
	}
	return slots;
}

export function advancePlayhead(
	slots: ExpandedSlot[],
	playhead: PlaylistPlayhead,
	opts: { skip?: boolean; ended?: boolean; loop: boolean },
): PlaylistPlayhead {
	if (slots.length === 0) {
		return {
			nowPlayingItemId: null,
			nowPlayingSlotIndex: 0,
			playheadSec: 0,
			skipEpoch: playhead.skipEpoch + (opts.skip ? 1 : 0),
		};
	}
	const cur = Math.min(
		Math.max(0, playhead.nowPlayingSlotIndex),
		slots.length - 1,
	);
	const current = slots[cur]!;
	if (current.isBumper && !opts.skip) {
		return {
			...playhead,
			nowPlayingItemId: current.itemId,
			nowPlayingSlotIndex: cur,
			playheadSec: opts.ended ? 0 : playhead.playheadSec,
			skipEpoch: playhead.skipEpoch,
		};
	}
	let next = cur + 1;
	if (next >= slots.length) {
		if (opts.loop) next = 0;
		else next = slots.length - 1;
	}
	const slot = slots[next]!;
	return {
		nowPlayingItemId: slot.itemId,
		nowPlayingSlotIndex: slot.slotIndex,
		playheadSec: 0,
		skipEpoch: playhead.skipEpoch + (opts.skip || opts.ended ? 1 : 0),
	};
}

/** Same advance as `ended` — bumper holds, loop wraps, once-through holds the last slot. */
export function slotIndexAfterEnded(
	slots: { isBumper?: boolean }[],
	currentIndex: number,
	loop: boolean,
): number {
	if (slots.length === 0) return 0;
	const cur = Math.min(Math.max(0, currentIndex), slots.length - 1);
	if (slots[cur]?.isBumper) return cur;
	let next = cur + 1;
	if (next >= slots.length) next = loop ? 0 : slots.length - 1;
	return next;
}

export function playheadAfterRemove(
	slots: ExpandedSlot[],
	playhead: PlaylistPlayhead,
	removedNowPlaying: boolean,
): PlaylistPlayhead {
	if (!removedNowPlaying) {
		const idx = slots.findIndex((s) => s.itemId === playhead.nowPlayingItemId);
		if (idx >= 0) {
			return {
				...playhead,
				nowPlayingSlotIndex: idx,
				nowPlayingItemId: slots[idx]!.itemId,
			};
		}
	}
	return advancePlayhead(slots, playhead, {
		skip: true,
		loop: true,
	});
}
