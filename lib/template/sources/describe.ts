/**
 * What a gallery shows about an edit, read from the edit itself: its shape,
 * what it makes and the values a person fills in. Also the paging every
 * in-memory source shares. Pure and browser-safe.
 */

import {
	TEMPLATE_OUTPUT_TYPES,
	TEMPLATE_SOURCE_PAGE_SIZE,
	TEMPLATE_VARIABLE_TYPES,
	type TemplateOutputType,
	type TemplateSourceItem,
	type TemplateSourceListInput,
	type TemplateSourcePage,
	type TemplateVariable,
	type TemplateVariableType,
} from "./types";

export const RATIO = /^[1-9]\d{0,2}:[1-9]\d{0,2}$/;
const INPUT_SCHEMA_KEY = "__CFS_INPUT_SCHEMA";
const OUTPUT_TYPE_KEY = "__CFS_OUTPUT_TYPE";
const MAX_VARIABLES = 100;

function isObj(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function gcd(a: number, b: number): number {
	return b === 0 ? a : gcd(b, a % b);
}

/** The value of one merge field of an edit, or null. */
export function mergeValue(edit: unknown, find: string): string | null {
	if (!isObj(edit) || !Array.isArray(edit.merge)) return null;
	for (const entry of edit.merge) {
		if (isObj(entry) && entry.find === find && typeof entry.replace === "string") return entry.replace;
	}
	return null;
}

/** The shape an edit renders in: its `output.aspectRatio`, else its size reduced (`1080×1920` → `9:16`). */
export function ratiosOfEdit(edit: unknown): string[] {
	const output = isObj(edit) && isObj(edit.output) ? edit.output : null;
	if (!output) return [];
	if (typeof output.aspectRatio === "string" && RATIO.test(output.aspectRatio.trim())) return [output.aspectRatio.trim()];
	const size = isObj(output.size) ? output.size : null;
	const w = Number(size?.width);
	const h = Number(size?.height);
	if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return [];
	const d = gcd(w, h);
	const ratio = `${w / d}:${h / d}`;
	return RATIO.test(ratio) ? [ratio] : [];
}

/** What an edit makes: its `__CFS_OUTPUT_TYPE` merge field, else its output format. */
export function outputTypeOfEdit(edit: unknown): TemplateOutputType {
	const named = mergeValue(edit, OUTPUT_TYPE_KEY)?.trim().toLowerCase();
	if (named && (TEMPLATE_OUTPUT_TYPES as readonly string[]).includes(named)) return named as TemplateOutputType;
	const format = isObj(edit) && isObj(edit.output) && typeof edit.output.format === "string" ? edit.output.format.toLowerCase() : "";
	if (["jpg", "jpeg", "png", "bmp", "webp"].includes(format)) return "image";
	if (["mp3", "wav"].includes(format)) return "audio";
	return "video";
}

/**
 * How long an edit runs, in seconds: the end of its last clip whose start and
 * length are numbers. Null when no clip says (`"auto"` and `"end"` lengths
 * are worked out at render time).
 */
export function durationOfEdit(edit: unknown): number | null {
	const timeline = isObj(edit) && isObj(edit.timeline) ? edit.timeline : null;
	if (!timeline || !Array.isArray(timeline.tracks)) return null;
	let end = 0;
	for (const track of timeline.tracks) {
		if (!isObj(track) || !Array.isArray(track.clips)) continue;
		for (const clip of track.clips) {
			if (!isObj(clip)) continue;
			const start = typeof clip.start === "number" ? clip.start : 0;
			const length = typeof clip.length === "number" ? clip.length : Number.NaN;
			if (Number.isFinite(start) && Number.isFinite(length) && start >= 0 && length > 0) end = Math.max(end, start + length);
		}
	}
	return end > 0 ? Math.round(end * 100) / 100 : null;
}

/** One variable from loose JSON (a starter's input schema), or null when it names no merge field. */
function variableFrom(raw: unknown): TemplateVariable | null {
	if (!isObj(raw)) return null;
	const mergeField = typeof raw.mergeField === "string" ? raw.mergeField.trim() : "";
	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : mergeField;
	if (!mergeField || !id) return null;
	const type = typeof raw.type === "string" && (TEMPLATE_VARIABLE_TYPES as readonly string[]).includes(raw.type) ? (raw.type as TemplateVariableType) : "text";
	const variable: TemplateVariable = { id, label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : id, type, mergeField };
	if (typeof raw.default === "string") variable.default = raw.default;
	return variable;
}

/** The values a starter asks for: its `__CFS_INPUT_SCHEMA` merge field, read leniently. */
export function variablesOfEdit(edit: unknown): TemplateVariable[] {
	const raw = mergeValue(edit, INPUT_SCHEMA_KEY);
	if (!raw) return [];
	let list: unknown;
	try {
		list = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(list)) return [];
	const out: TemplateVariable[] = [];
	const seen = new Set<string>();
	for (const item of list.slice(0, MAX_VARIABLES)) {
		const variable = variableFrom(item);
		if (!variable || seen.has(variable.id)) continue;
		seen.add(variable.id);
		out.push(variable);
	}
	return out;
}

/** One page of a list a source holds whole: filtered by words and shape, the cursor an offset. */
export function pageOf(all: readonly TemplateSourceItem[], input: TemplateSourceListInput = {}, pageSize = TEMPLATE_SOURCE_PAGE_SIZE): TemplateSourcePage {
	const words = (input.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
	const ratio = (input.ratio ?? "").trim();
	const matching = all.filter((item) => {
		if (ratio && !item.ratios.includes(ratio)) return false;
		const name = item.name.toLowerCase();
		return words.every((word) => name.includes(word));
	});
	const cursor = (input.cursor ?? "").trim();
	// A cursor that is not one of ours starts again from the top.
	const start = /^\d{1,9}$/.test(cursor) ? Math.min(Number(cursor), matching.length) : 0;
	const end = start + pageSize;
	return { items: matching.slice(start, end), nextCursor: end < matching.length ? String(end) : null };
}
