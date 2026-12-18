/**
 * Pure model behind the Motion graphics panel: grouping the catalog with a
 * user's own and team kinds, the form a tile opens and the values it makes, the
 * box a press on the preview means, the drag
 * payload a tile carries and the drop parser the timeline runs. No React and
 * no DOM, so test/graphics-panel-insert.test.ts drives it with fakes.
 */

import type { GraphicGroup, GraphicKindDef } from "@/lib/template/components/graphics-catalog";
import type { SlotDef } from "@/lib/template/components/types";

export type PanelGroupId = GraphicGroup | "mine" | "team";

export const PANEL_GROUPS: ReadonlyArray<{ id: PanelGroupId; label: string }> = [
	{ id: "media", label: "Media" },
	{ id: "diagram", label: "Diagrams" },
	{ id: "text", label: "Text" },
	{ id: "shape", label: "Shapes" },
	{ id: "particle", label: "Particles" },
	{ id: "lottie", label: "Lottie" },
	{ id: "mine", label: "Mine" },
	{ id: "team", label: "Team" },
];

/** A kind saved through "Save as my graphic" (the user's or a teammate's). */
export interface UserGraphicKind {
	slug: string;
	name: string;
	description?: string;
	slots?: SlotDef[];
	/** Saved by this account (Mine) rather than shared in (Team). */
	mine: boolean;
}

/** One tile in the panel. */
export interface PanelKind {
	slug: string;
	name: string;
	description: string;
	group: PanelGroupId;
	slots: SlotDef[];
	builtin: boolean;
}

export interface PanelGroup {
	id: PanelGroupId;
	label: string;
	kinds: PanelKind[];
}

/** The catalog grouped in panel order, the user's kinds under Mine and Team. Every group is present, empty or not. */
export function groupKinds(defs: readonly GraphicKindDef[], userKinds: readonly UserGraphicKind[] = []): PanelGroup[] {
	const byGroup = new Map<PanelGroupId, PanelKind[]>();
	for (const g of PANEL_GROUPS) byGroup.set(g.id, []);
	for (const def of defs) {
		byGroup.get(def.group)?.push({
			slug: def.slug,
			name: def.name,
			description: def.description,
			group: def.group,
			slots: def.slots,
			builtin: true,
		});
	}
	// template_component_list returns the catalog's kinds before the user's own,
	// without an isBuiltin flag: a catalog slug is never a user kind (user slugs
	// carry their own prefix), so those would show again, in English, under Team.
	const catalogSlugs = new Set(defs.map((d) => d.slug));
	for (const kind of userKinds) {
		if (catalogSlugs.has(kind.slug)) continue;
		const group: PanelGroupId = kind.mine ? "mine" : "team";
		byGroup.get(group)?.push({
			slug: kind.slug,
			name: kind.name,
			description: kind.description ?? "",
			group,
			slots: kind.slots ?? [],
			builtin: false,
		});
	}
	return PANEL_GROUPS.map((g) => ({ id: g.id, label: g.label, kinds: byGroup.get(g.id) ?? [] }));
}

/** Read `template_component_list { family: "graphic" }` tolerantly: anything not builtin is a user kind. */
export function parseUserKinds(raw: unknown): UserGraphicKind[] {
	const list = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray((raw as { kinds?: unknown }).kinds)
			? ((raw as { kinds: unknown[] }).kinds as unknown[])
			: [];
	const out: UserGraphicKind[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const k = item as Record<string, unknown>;
		if (typeof k.slug !== "string" || !k.slug) continue;
		if (k.isBuiltin === true) continue;
		if (typeof k.family === "string" && k.family !== "graphic") continue;
		const mine = k.mine === true || k.owner === "me" || k.scope === "mine" || k.shared === false;
		out.push({
			slug: k.slug,
			name: typeof k.name === "string" && k.name ? k.name : k.slug,
			description: typeof k.description === "string" ? k.description : undefined,
			slots: Array.isArray(k.slots) ? (k.slots as SlotDef[]) : undefined,
			mine,
		});
	}
	return out;
}

export interface LoadUserKindsDeps {
	guest: boolean;
	/** Guests: the kinds saved in this browser. */
	loadGuest: () => Promise<UserGraphicKind[]>;
	/** Signed in: `template_component_list { family: "graphic" }`. */
	callTool: (tool: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown }>;
}

/** The user's kinds for the Mine / Team groups: the browser's for a guest, the account's otherwise. */
export async function loadUserKinds(deps: LoadUserKindsDeps): Promise<UserGraphicKind[]> {
	if (deps.guest) return deps.loadGuest();
	const res = await deps.callTool("template_component_list", { family: "graphic" });
	if (!res.ok) return [];
	return parseUserKinds(res.result);
}

export interface ClickContext {
	/** The media item highlighted in the Media Library, as the URL a recipe takes. */
	highlightedMediaUrl?: string | null;
	/** What the panel's form holds, by slot key. A kind with no fields has none. */
	answers?: Record<string, string>;
}

export type ClickValues =
	| { ok: true; values: Record<string, string | string[]> }
	| { ok: false; reason: "no-media" | "missing" | "invalid"; message: string; field?: string };

/** One field of the form a tile opens: a text, target or Lottie slot. Media slots fill from the library. */
export interface GraphicFormField {
	key: string;
	label: string;
	control: "line" | "area" | "target";
	required: boolean;
	multi: boolean;
	maxLength?: number;
	placeholder?: string;
	/** A target's named choices, from its hint ("face | hand | x,y,w,h"). */
	choices: string[];
}

const FIELD_LABELS: Record<string, string> = { URL: "URL", SVG: "SVG" };
const TARGET_CHOICES = ["face", "hand"];
/** Longer than this gets a text area rather than one line. */
const LINE_MAX_LENGTH = 80;

function fieldLabel(key: string): string {
	if (FIELD_LABELS[key]) return FIELD_LABELS[key];
	const words = key.toLowerCase().replace(/_/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The fields a kind's form shows, in slot order. Empty means a click inserts straight away. */
export function formFieldsFor(kind: Pick<PanelKind, "slots">): GraphicFormField[] {
	const fields: GraphicFormField[] = [];
	for (const slot of kind.slots) {
		if (slot.type !== "text" && slot.type !== "target" && slot.type !== "lottie") continue;
		const multi = slot.multi === true;
		const long = slot.type === "lottie" || (slot.maxLength ?? 0) > LINE_MAX_LENGTH;
		fields.push({
			key: slot.key,
			label: fieldLabel(slot.key),
			control: slot.type === "target" ? "target" : multi || long ? "area" : "line",
			required: slot.required === true,
			multi,
			...(slot.maxLength ? { maxLength: slot.maxLength } : {}),
			...(multi ? { placeholder: slot.hint ?? "One per line" } : slot.hint ? { placeholder: slot.hint } : {}),
			choices:
				slot.type === "target"
					? (slot.hint ?? "")
							.split("|")
							.map((c) => c.trim().toLowerCase())
							.filter((c) => TARGET_CHOICES.includes(c))
					: [],
		});
	}
	return fields;
}

/** True when the kind cannot go in without an item highlighted in the Media Library. */
export function needsLibraryMedia(kind: Pick<PanelKind, "slots">): boolean {
	return kind.slots.some((slot) => slot.type === "media" && slot.required);
}

function clipText(raw: string, slot: SlotDef): string {
	const text = raw.trim();
	return slot.maxLength ? text.slice(0, slot.maxLength) : text;
}

/**
 * Fill a kind's slots: media slots take the highlighted library item, the rest
 * take the form's answers. A required slot left empty, a target that is not a
 * box or a named choice, or required media with nothing highlighted stops the
 * insert and says which; optional slots left empty are skipped.
 */
export function valuesForClick(kind: Pick<PanelKind, "slots" | "name">, ctx: ClickContext): ClickValues {
	const values: Record<string, string | string[]> = {};
	const media = ctx.highlightedMediaUrl?.trim() || null;
	const fields = new Map(formFieldsFor(kind).map((f) => [f.key, f]));
	for (const slot of kind.slots) {
		if (slot.type === "media") {
			if (media) {
				values[slot.key] = slot.multi ? [media] : media;
			} else if (slot.required) {
				return {
					ok: false,
					reason: "no-media",
					message: `${kind.name} needs a picture or clip: click one in the Media Library first.`,
				};
			}
			continue;
		}
		const field = fields.get(slot.key);
		if (!field) continue;
		const raw = ctx.answers?.[slot.key] ?? "";
		// Per item, not over the whole answer: the limit on a multi slot is each line's.
		const items = slot.multi
			? raw
					.split(/[\n,]+/)
					.map((part) => clipText(part, slot))
					.filter(Boolean)
			: [];
		const text = slot.multi ? items.join("\n") : clipText(raw, slot);
		if (!text) {
			if (slot.required) return { ok: false, reason: "missing", field: slot.key, message: `${field.label} is needed.` };
			continue;
		}
		if (field.control === "target" && !parseTargetBox(text) && !field.choices.includes(text.toLowerCase())) {
			return {
				ok: false,
				reason: "invalid",
				field: slot.key,
				message: `${field.label}: pick a spot on the preview${field.choices.length ? `, choose ${field.choices.join(" or ")},` : ""} or type x,y,w,h as fractions of the frame.`,
			};
		}
		values[slot.key] = slot.multi ? items : text;
	}
	return { ok: true, values };
}

/** A region of the frame, as fractions of its width and height. */
export interface TargetBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** "x,y,w,h" in fractions of the frame, or null when it is not a box inside the frame. */
export function parseTargetBox(raw: string | null | undefined): TargetBox | null {
	const nums = String(raw ?? "")
		.trim()
		.split(/[,\s]+/)
		.map(Number);
	if (nums.length !== 4 || !nums.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
	const [x, y, w, h] = nums;
	return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** The form's value for a box, the shape `parseTarget` in the recipes reads. */
export function formatTargetBox(box: TargetBox): string {
	return [box.x, box.y, box.w, box.h].map((n) => Math.round(n * 1000) / 1000).join(",");
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Where a canvas of `frameW`×`frameH` draws inside a box with object-fit: contain. */
export function containRect(boxW: number, boxH: number, frameW: number, frameH: number): Rect {
	const scale = Math.min(boxW / frameW, boxH / frameH);
	const w = frameW * scale;
	const h = frameH * scale;
	return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

/** Under this many pixels each way a press is a click on a spot, not a drawn box. */
const CLICK_SLOP_PX = 8;
/** A clicked spot's box: this fraction of the frame's shorter side, square on screen. */
const CLICK_BOX_FRACTION = 0.2;
const MIN_BOX_FRACTION = 0.02;

/**
 * The box a press and release on the preview means, both points in the same
 * pixels as `frame` (the canvas's drawn rect). A drag is the box it drew; a
 * click is a square centred on the spot, moved inside the frame if it would
 * hang off an edge. Points outside the frame clamp to it.
 */
export function targetFromDrag(
	start: { x: number; y: number },
	end: { x: number; y: number },
	frame: Rect,
): TargetBox {
	const fx = (px: number) => Math.min(1, Math.max(0, (px - frame.x) / frame.w));
	const fy = (py: number) => Math.min(1, Math.max(0, (py - frame.y) / frame.h));
	if (Math.abs(end.x - start.x) < CLICK_SLOP_PX && Math.abs(end.y - start.y) < CLICK_SLOP_PX) {
		const side = CLICK_BOX_FRACTION * Math.min(frame.w, frame.h);
		const w = side / frame.w;
		const h = side / frame.h;
		return {
			x: Math.min(1 - w, Math.max(0, fx(start.x) - w / 2)),
			y: Math.min(1 - h, Math.max(0, fy(start.y) - h / 2)),
			w,
			h,
		};
	}
	const x = Math.min(fx(start.x), fx(end.x));
	const y = Math.min(fy(start.y), fy(end.y));
	const w = Math.max(MIN_BOX_FRACTION, Math.abs(fx(end.x) - fx(start.x)));
	const h = Math.max(MIN_BOX_FRACTION, Math.abs(fy(end.y) - fy(start.y)));
	return { x: Math.min(x, 1 - w), y: Math.min(y, 1 - h), w, h };
}

export interface GraphicDragPayload {
	graphicKind: string;
	values?: Record<string, string | string[]>;
}

/** What a tile puts on the drag's `application/json`. */
export function dragPayload(kind: Pick<PanelKind, "slug">, values?: Record<string, string | string[]>): GraphicDragPayload {
	return values && Object.keys(values).length > 0 ? { graphicKind: kind.slug, values } : { graphicKind: kind.slug };
}

export type DropPayload =
	| { type: "media"; mediaId: string }
	| { type: "graphic"; kind: string; values?: Record<string, string | string[]> };

/** The timeline's drop parser: a Media Library item (`{ mediaId }`) or a graphic tile (`{ graphicKind }`). */
export function parseDropPayload(json: string | null | undefined): DropPayload | null {
	if (!json) return null;
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object") return null;
	const d = data as Record<string, unknown>;
	if (typeof d.graphicKind === "string" && d.graphicKind.trim()) {
		const values =
			d.values && typeof d.values === "object" && !Array.isArray(d.values)
				? (d.values as Record<string, string | string[]>)
				: undefined;
		return { type: "graphic", kind: d.graphicKind.trim(), ...(values ? { values } : {}) };
	}
	if (typeof d.mediaId === "string" && d.mediaId.trim()) {
		return { type: "media", mediaId: d.mediaId };
	}
	return null;
}
