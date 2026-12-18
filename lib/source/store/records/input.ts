/**
 * What the builders read: today's rows, as the database selects them
 * (snake_case, `t_sec`) or as a tab keeps them (camelCase, `tSec`: the
 * worker rows of lib/source/vision/types.ts in LocalVisionIndex). Each
 * builder accepts either, so the same code builds records on a server and
 * in a tab. The inverses give the database form.
 */

import { canonicalFileKey, ms } from "./ids";
import { STORE_LIMITS } from "./namespaces";
import { type Box, RECORD_SHAPES, type RecordBase, type RecordKind, RecordShapeError } from "./types";

/** The file the records belong to. */
export interface RecordFile {
	/** The canonical file id (source_files.id), or a Local file's own id in a tab. */
	canonical: string;
	/** canonicalFileKey(canonical). */
	key: string;
}

export async function recordFile(canonical: string): Promise<RecordFile> {
	return { canonical: String(canonical).trim(), key: await canonicalFileKey(canonical) };
}

/** Where the rows' address starts on the whole file (source_file_aliases.offset_ms; 0 for a copy). Every time is moved by it. */
export interface BuildOptions {
	offsetMs?: number;
}

export type Row = Record<string, unknown>;

/** A box as a row keeps it. */
export interface BoxRow {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** source_moments (or a tab's MomentRow, whose model is the index's momentsModel). */
export interface MomentIn {
	t_sec?: number;
	tSec?: number;
	t_end_sec?: number | null;
	tEndSec?: number | null;
	model?: string | null;
	kind?: string | null;
	caption?: string | null;
	setting?: string | null;
	action?: string | null;
	mood?: string | null;
	camera?: string | null;
	structured?: unknown;
	still_url?: string | null;
	stillUrl?: string | null;
}

/** source_text_regions (or WorkerTextRow). */
export interface TextRegionIn {
	t_sec?: number;
	tSec?: number;
	t_end_sec?: number | null;
	tEndSec?: number | null;
	box?: BoxRow | null;
	score?: number | null;
	frame_width?: number | null;
	frameWidth?: number | null;
	frame_height?: number | null;
	frameHeight?: number | null;
	text?: string | null;
	text_score?: number | null;
	textScore?: number | null;
	source?: string | null;
}

/** source_object_tags (or WorkerObjectRow). */
export interface ObjectTagIn {
	t_sec?: number;
	tSec?: number;
	label: string;
	score?: number | null;
	box?: BoxRow | null;
}

/** source_entity_tags. */
export interface EntityTagIn {
	t_sec?: number;
	tSec?: number;
	kind: string;
	label: string;
	score?: number | null;
	box?: BoxRow | null;
	source?: string | null;
}

/** source_face_embeddings without its vector (or WorkerFaceRow). */
export interface FaceIn {
	id?: string | null;
	t_sec?: number;
	tSec?: number;
	box?: BoxRow | null;
	model?: string | null;
	speaker?: number | null;
}

/** source_appearance_embeddings without its vector (or WorkerAppearanceRow). */
export interface AppearanceIn {
	id?: string | null;
	t_sec?: number;
	tSec?: number;
	box?: BoxRow | null;
	model?: string | null;
}

/** A transcript word as transcript_json keeps it (some rows say `word`, an edited one may be `deleted`). */
export interface WordIn {
	text?: string;
	word?: string;
	start?: number;
	end?: number;
	deleted?: boolean;
}

/** source_speaker_turns, or a SpeakerTurn ({ voice, start, end }). */
export interface TurnIn {
	voice: number;
	start?: number;
	end?: number;
	start_sec?: number;
	end_sec?: number;
}

export function isRow(value: unknown): value is Row {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The first of `keys` that holds a finite number. */
export function numAt(row: object, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const raw = (row as Row)[key];
		if (raw === null || raw === undefined || raw === "") continue;
		const n = Number(raw);
		if (Number.isFinite(n)) return n;
	}
	return undefined;
}

/** The first of `keys` that holds a non-empty string, trimmed. */
export function strAt(row: object, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const raw = (row as Row)[key];
		if (typeof raw === "string" && raw.trim()) return raw.trim();
	}
	return undefined;
}

/** A time column in ms on the whole file. */
export function msAt(row: object, offsetMs: number, ...keys: string[]): number | undefined {
	const n = numAt(row, ...keys);
	return n === undefined ? undefined : ms(n) + offsetMs;
}

export function boxOf(raw: unknown): Box | undefined {
	if (!isRow(raw)) return undefined;
	const x = Number(raw.x);
	const y = Number(raw.y);
	const w = Number(raw.width ?? raw.w);
	const h = Number(raw.height ?? raw.h);
	return [x, y, w, h].every(Number.isFinite) ? [x, y, w, h] : undefined;
}

export function boxRow(box: Box): BoxRow {
	return { x: box[0], y: box[1], width: box[2], height: box[3] };
}

/** Text with its runs of white space made one space, cut to `max` characters. */
export function clean(text: unknown, max = Number.POSITIVE_INFINITY): string {
	return typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

export function offsetOf(opts: BuildOptions | undefined): number {
	const n = Number(opts?.offsetMs ?? 0);
	if (!Number.isInteger(n) || n < 0) throw new RecordShapeError(`offsetMs must be whole milliseconds, not ${String(opts?.offsetMs)}`);
	return n;
}

/** The fields every record starts with. */
export function baseOf<K extends RecordKind>(
	file: RecordFile,
	kind: K,
	id: string,
	t0: number,
	t1: number,
	text: string,
): RecordBase & { kind: K } {
	return { id, file: file.key, canonical: file.canonical, kind, shape: RECORD_SHAPES[kind], t0_ms: t0, t1_ms: Math.max(t0, t1), text };
}

/** Optional fields set only when they hold something, so a record carries no undefined keys. */
export function withSome<T extends object>(record: T, fields: Record<string, unknown>): T {
	const out = record as Row;
	for (const [key, value] of Object.entries(fields)) {
		if (value === undefined || value === null || value === "") continue;
		if (Array.isArray(value) && value.length === 0) continue;
		out[key] = value;
	}
	return record;
}

/**
 * Strings in code-unit order. Not localeCompare: its order follows the
 * runtime's locale, and a tab and a server must build the same records.
 */
export function cmpStr(a: string | undefined, b: string | undefined): number {
	const x = a ?? "";
	const y = b ?? "";
	return x < y ? -1 : x > y ? 1 : 0;
}

/** Round to three decimals (signals, scores). */
export function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * The values of a list filter (labels, keys) that fit the store's
 * filterable value size, counted as the whole JSON array as validate.ts
 * rowProblems counts it. A value that would not fit is left out; the order
 * is kept. So a builder never makes a record the store refuses.
 */
export function fitList(values: readonly string[], maxBytes: number = STORE_LIMITS.filterableValueBytes): string[] {
	const out: string[] = [];
	let bytes = 2;
	for (const value of values) {
		const add = utf8Bytes(JSON.stringify(value)) + (out.length ? 1 : 0);
		if (bytes + add > maxBytes) continue;
		out.push(value);
		bytes += add;
	}
	return out;
}
