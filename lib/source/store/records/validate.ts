/**
 * Runtime checks for records (zod 4, as lib/agentcash validates its
 * inputs): each kind's fields, then what the store refuses (ids over 64
 * bytes, a value over 8 MiB, a filterable value over 4 KiB, a record over
 * 64 MiB) and an id named twice in one write. A writer checks before it
 * sends; a reader can check what it got back.
 *
 * Each problem has words (recordProblems) and a name (recordProblemNames):
 * the field and the rule it broke, with the rule's own limit and never a
 * value from the record, so a refusal can be kept where the record's text
 * must not go (an export ledger, a mark's note): recordRefusals.
 */

import { z } from "zod";
import { CARD_KINDS, CARD_ROLES, LINK_KINDS, SIGNPOST_KINDS } from "@/lib/linking/registry";
import { CARD_POSTS_MAX, LINK_LIMITS } from "./cards";
import { FILE_LABELS_MAX } from "./file";
import { FRAME_LABELS_MAX } from "./frames";
import { ID_MAX_BYTES, idBytes } from "./ids";
import { fitList } from "./input";
import { STORE_LIMITS, type StoreRowOut, TEXT_FILTERS, toStoreRow } from "./namespaces";
import { FILE_PASSES, PERSON_SOURCES, RECORD_KINDS, RECORD_SHAPES, type RecordKind, RecordShapeError, type SourceRecord } from "./types";

const ms = z.number().int().nonnegative();
const finite = z.number().refine(Number.isFinite, "must be a finite number");
const unit = z.number().min(0).max(1);
const box = z.tuple([finite, finite, z.number().nonnegative(), z.number().nonnegative()]);
const span = z.tuple([ms, ms]).refine(([a, b]) => b >= a, "a span cannot end before it starts");
const size = z.tuple([z.number().positive(), z.number().positive()]);
const text = (max: number) => z.string().max(max);
const nonEmpty = (max: number) => z.string().min(1).max(max);
const keyList = (max: number) => z.array(nonEmpty(300)).max(max);

function base<K extends RecordKind>(kind: K) {
	return {
		id: z
			.string()
			.min(1)
			.refine((id) => idBytes(id) <= ID_MAX_BYTES, `an id is at most ${ID_MAX_BYTES} bytes`),
		file: z.string().regex(/^[0-9a-f]{20}$/, "file is a 20-hex store key"),
		canonical: nonEmpty(200),
		kind: z.literal(kind),
		shape: z.literal(RECORD_SHAPES[kind]),
		t0_ms: ms,
		t1_ms: ms,
		rules: nonEmpty(64).optional(),
		model: nonEmpty(120).optional(),
		confidence: unit.optional(),
		language: nonEmpty(35).optional(),
		stamp: nonEmpty(500).optional(),
		text: z.string(),
	};
}

const pass = z.strictObject({
	status: nonEmpty(20).optional(),
	model: nonEmpty(120).optional(),
	rules: nonEmpty(64).optional(),
	stamp: nonEmpty(500).optional(),
	count: z.number().int().nonnegative().optional(),
	at: nonEmpty(40).optional(),
});

const fileSchema = z.strictObject({
	...base("file"),
	labels: z.array(nonEmpty(120)).max(FILE_LABELS_MAX),
	passes: z.partialRecord(z.enum(FILE_PASSES), pass),
	counts: z.partialRecord(z.enum(RECORD_KINDS), z.number().int().nonnegative()),
	no_speech: z.literal(true).optional(),
});

const chapterSchema = z.strictObject({
	...base("chapter"),
	ordinal: z.number().int().positive(),
	n: z.number().int().positive(),
});

const segmentSchema = z.strictObject({
	...base("segment"),
	words: z.array(z.tuple([ms, ms, z.string().refine((w) => w.trim().length > 0, "a word has text")])).min(1),
	w0: z.number().int().nonnegative(),
	w1: z.number().int().positive(),
	voice: z.number().int().nonnegative().optional(),
	keys: keyList(1),
	question: z.boolean(),
});

/** A frame part's exact seconds (types.ts FrameExact). */
const exact = { t_sec: finite.optional(), end_sec: finite.optional() };
const seen = z.strictObject({
	model: nonEmpty(120).optional(),
	kind: nonEmpty(64),
	caption: text(4000).optional(),
	setting: text(2000).optional(),
	action: text(2000).optional(),
	mood: text(2000).optional(),
	camera: text(2000).optional(),
	structured: z.unknown().optional(),
	end_ms: ms.optional(),
	still: nonEmpty(2000).optional(),
	...exact,
});
const frameSchema = z.strictObject({
	...base("frame"),
	until_ms: ms,
	seen: z.array(seen),
	lines: z.array(
		z.strictObject({
			source: z.enum(["index", "vlm"]),
			text: text(2000).optional(),
			box: box.optional(),
			score: finite,
			text_score: finite.optional(),
			end_ms: ms.optional(),
			size: size.optional(),
			...exact,
		}),
	),
	objects: z.array(z.strictObject({ label: text(200), score: finite, box: box.optional(), ...exact })),
	named: z.array(
		z.strictObject({
			kind: z.enum(["person", "logo", "product"]),
			label: nonEmpty(200),
			score: finite,
			box: box.optional(),
			source: z.enum(["index", "vlm"]),
			...exact,
		}),
	),
	faces: z.array(
		z.strictObject({
			box: box.optional(),
			voice: z.number().int().nonnegative().optional(),
			person: z.number().int().nonnegative().optional(),
			ref: nonEmpty(64).optional(),
			model: nonEmpty(120).optional(),
			...exact,
		}),
	),
	looks: z.array(
		z.strictObject({ box: box.optional(), person: z.number().int().nonnegative().optional(), ref: nonEmpty(64).optional(), model: nonEmpty(120).optional(), ...exact }),
	),
	labels: z.array(nonEmpty(120)).max(FRAME_LABELS_MAX),
	keys: keyList(64),
	screen: z.string(),
});

const personSchema = z.strictObject({
	...base("person"),
	source: z.enum(PERSON_SOURCES),
	n: z.number().int().nonnegative(),
	key: nonEmpty(200),
	keys: keyList(1),
	label: nonEmpty(120),
	seconds: z.number().nonnegative().optional(),
	count: z.number().int().nonnegative().optional(),
	votes: z.number().nonnegative().optional(),
	ranges: z.array(span).optional(),
	thumb: z.tuple([ms, finite, finite, z.number().nonnegative(), z.number().nonnegative()]).optional(),
	vector: z
		.string()
		.min(1)
		.refine((id) => idBytes(id) <= ID_MAX_BYTES, `an id is at most ${ID_MAX_BYTES} bytes`)
		.optional(),
});

const post = z.strictObject({ kind: z.enum(SIGNPOST_KINDS), key: nonEmpty(300), label: text(300) });
const cardSchema = z.strictObject({
	...base("card"),
	card_kind: z.enum(CARD_KINDS),
	short_id: z.string().regex(/^[svatg][1-9]\d*$/, "a short id is a kind letter and a number"),
	label: nonEmpty(300).optional(),
	content: text(20_000).optional(),
	summary: nonEmpty(1000).optional(),
	role: z.enum(CARD_ROLES).optional(),
	labelled: z.boolean(),
	voice: z.number().int().nonnegative().optional(),
	posts: z.array(post).max(CARD_POSTS_MAX),
	keys: keyList(CARD_POSTS_MAX),
	cut: z.literal(true).optional(),
	ready: nonEmpty(3000),
	in_ms: ms,
	out_ms: ms,
	features: z
		.strictObject({
			opening: unit,
			edges: unit,
			length: unit,
			pace: unit,
			speaker: unit.optional(),
			vision: unit.optional(),
			stands_alone: unit.optional(),
		})
		.optional(),
});

const signpostSchema = z.strictObject({
	...base("signpost"),
	post_kind: z.enum(SIGNPOST_KINDS),
	key: nonEmpty(200),
	label: nonEmpty(120),
	spellings: z.array(nonEmpty(120)).max(8).optional(),
	cards: z.array(z.string().regex(/^[svatg][1-9]\d*$/)).min(1),
	keys: keyList(1),
});

const linkSchema = z.strictObject({
	...base("link"),
	link_kind: z.enum(LINK_KINDS),
	basis: z.enum(["card", "idea"]),
	a: span,
	b: span,
	strength: unit.optional(),
	why: text(LINK_LIMITS.why),
	a_title: text(LINK_LIMITS.title).optional(),
	a_text: text(LINK_LIMITS.text).optional(),
	b_title: text(LINK_LIMITS.title).optional(),
	b_text: text(LINK_LIMITS.text).optional(),
	cut: z.literal(true).optional(),
});

const ideaSchema = z.strictObject({
	...base("idea"),
	method: z.enum(["llm", "heuristic"]),
	made_from: z.literal("cards").optional(),
	title: text(200),
	reason: text(600),
	said: text(20_000),
	cut: z.literal(true).optional(),
	word_count: z.number().int().nonnegative(),
	score: z.number().nonnegative().refine(Number.isFinite, "must be a finite number"),
	hook: z.number().min(0).max(10).optional(),
	completeness: z.number().min(0).max(10).optional(),
	engagement: z.number().min(0).max(10).optional(),
	platform: nonEmpty(40).optional(),
	words: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
	spans: z.array(span).optional(),
	slots: z
		.array(
			z.strictObject({
				role: z.string().max(40),
				chosen: z.number().int().nonnegative(),
				options: z.array(z.strictObject({ span, text: nonEmpty(600).optional(), why: nonEmpty(160).optional() })).min(1),
			}),
		)
		.optional(),
	quality: z.record(z.string(), z.unknown()).optional(),
	extra: z.record(z.string(), z.unknown()).optional(),
	dropped: z.number().int().positive().optional(),
	edited: z.literal(true).optional(),
});

const SCHEMAS = {
	file: fileSchema,
	chapter: chapterSchema,
	segment: segmentSchema,
	frame: frameSchema,
	person: personSchema,
	card: cardSchema,
	signpost: signpostSchema,
	link: linkSchema,
	idea: ideaSchema,
} as const;

/** One record's schema, by kind. */
export const RECORD_SCHEMAS: Readonly<Record<RecordKind, z.ZodType>> = SCHEMAS;

/**
 * One problem with a record: `message` in words (which may hold a time or a
 * slot's role from the record), `name` as its field and rule only.
 */
interface Problem {
	name: string;
	message: string;
}

const problem = (name: string, message: string = name): Problem => ({ name, message });

/** What a schema cannot say: rules across fields. */
function crossChecks(r: SourceRecord): Problem[] {
	const out: Problem[] = [];
	if (r.t1_ms < r.t0_ms) out.push(problem("t1_ms is before t0_ms"));
	if (!r.id.startsWith(`${r.file}:`)) out.push(problem("the id does not start with its file key"));
	switch (r.kind) {
		case "file":
			if (r.t0_ms !== 0) out.push(problem("a file record starts at 0"));
			break;
		case "segment": {
			// Real transcripts hold words that start before the one ahead of them and
			// words that run past their segment's times (the seams between transcription
			// chunks; seen on production rows 2026-11-17). A record keeps the words as
			// the transcript has them, so neither is refused.
			for (const [i, [start, end]] of r.words.entries()) {
				if (end < start) out.push(problem(`words.${i}: a word ends before it starts`, `a word ends before it starts (${start})`));
			}
			if (r.w1 <= r.w0) out.push(problem("w1 is not after w0"));
			break;
		}
		case "frame": {
			if (r.until_ms <= r.t0_ms || r.until_ms > r.t1_ms) out.push(problem("until_ms is not inside the frame"));
			const ends = [...r.seen.map((s) => s.end_ms), ...r.lines.map((l) => l.end_ms)].filter((e): e is number => e !== undefined);
			for (const end of ends) if (end <= r.t0_ms || end > r.t1_ms) out.push(problem("end_ms: a part ends outside the frame", `a part ends at ${end}, outside the frame`));
			break;
		}
		case "card": {
			if (r.out_ms < r.in_ms) out.push(problem("out_ms is before in_ms"));
			const keys = fitList(r.posts.map((p) => `${p.kind}:${p.key}`));
			if (keys.length !== r.keys.length || keys.some((k, i) => k !== r.keys[i])) out.push(problem("keys do not match the signposts"));
			break;
		}
		case "signpost":
			if (r.keys[0] !== `${r.post_kind}:${r.key}`) out.push(problem("keys do not match the signpost"));
			break;
		case "idea":
			for (const [i, slot] of (r.slots ?? []).entries()) {
				if (slot.chosen >= slot.options.length) out.push(problem(`slots.${i}.chosen: an option the slot does not have`, `slot ${slot.role} chooses an option it does not have`));
			}
			break;
		default:
			break;
	}
	return out;
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** What the store would refuse in a record's row: the field and the store's limit, and the bytes in the words. */
function rowChecks(row: StoreRowOut): Problem[] {
	const out: Problem[] = [];
	if (idBytes(row.id) > STORE_LIMITS.idBytes) out.push(problem(`id is over ${STORE_LIMITS.idBytes} bytes`));
	let total = 0;
	for (const [key, value] of Object.entries(row)) {
		const bytes = typeof value === "string" ? utf8(value) : utf8(JSON.stringify(value) ?? "");
		total += bytes;
		if (bytes > STORE_LIMITS.valueBytes) {
			out.push(problem(`${key}: over the store's ${STORE_LIMITS.valueBytes} bytes for a value`, `${key} is ${bytes} bytes, over the store's ${STORE_LIMITS.valueBytes} for a value`));
		}
		if ((TEXT_FILTERS as readonly string[]).includes(key) && bytes > STORE_LIMITS.filterableValueBytes) {
			out.push(
				problem(
					`${key}: over the store's ${STORE_LIMITS.filterableValueBytes} bytes for a filterable value`,
					`${key} is ${bytes} bytes, over the store's ${STORE_LIMITS.filterableValueBytes} for a filterable value`,
				),
			);
		}
	}
	if (total > STORE_LIMITS.recordBytes) out.push(problem(`the record is over the store's ${STORE_LIMITS.recordBytes} bytes`, `the record is ${total} bytes, over the store's ${STORE_LIMITS.recordBytes}`));
	return out;
}

/** What the store would refuse in a record's row. */
export function rowProblems(row: StoreRowOut): string[] {
	return rowChecks(row).map((p) => p.message);
}

type Issue = z.ZodError["issues"][number];

/** A field name from a path or an unknown key, kept short: a key a record should not have is still only a name. */
const fieldName = (key: PropertyKey) => String(key).slice(0, 64);

/**
 * A schema problem by its field and rule: the limit or type the rule asks
 * for, never the value it was given (zod 4 keeps no input in an issue).
 */
function issueName(kind: string, issue: Issue): string {
	const where = issue.path.map(fieldName).join(".") || kind;
	switch (issue.code) {
		case "too_big":
			return `${where}: too_big (max ${String(issue.maximum)})`;
		case "too_small":
			return `${where}: too_small (min ${String(issue.minimum)})`;
		case "invalid_type":
			return `${where}: invalid_type (expected ${issue.expected})`;
		case "invalid_format":
			return `${where}: invalid_format (${issue.format})`;
		case "unrecognized_keys": {
			const more = issue.keys.length > 5 ? ` and ${issue.keys.length - 5} more` : "";
			return `${where}: unrecognized_keys (${issue.keys.slice(0, 5).map(fieldName).join(", ")}${more})`;
		}
		case "custom":
			// The rules' own words (this file's refine messages).
			return `${where}: ${issue.message}`;
		default:
			return `${where}: ${issue.code}`;
	}
}

function problemsOf(record: unknown): Problem[] {
	const kind = (record as { kind?: unknown } | null)?.kind;
	if (typeof kind !== "string" || !(RECORD_KINDS as readonly string[]).includes(kind)) return [problem("kind: unknown record kind", `unknown record kind ${String(kind)}`)];
	const parsed = RECORD_SCHEMAS[kind as RecordKind].safeParse(record);
	if (!parsed.success) return parsed.error.issues.map((i) => problem(issueName(kind, i), `${i.path.join(".") || kind}: ${i.message}`));
	const r = record as SourceRecord;
	return [...crossChecks(r), ...rowChecks(toStoreRow(r))];
}

/** Everything wrong with one record, in words; empty when it is good. */
export function recordProblems(record: unknown): string[] {
	return problemsOf(record).map((p) => p.message);
}

/**
 * Everything wrong with one record by name: the field and the rule, with the
 * rule's limit ("said: too_big (max 20000)"), never a value from the record.
 */
export function recordProblemNames(record: unknown): string[] {
	return problemsOf(record).map((p) => p.name);
}

export interface RecordCheck {
	ok: boolean;
	/** `problem` in words; `name` by field and rule only (recordProblemNames); `kind` the record's. */
	problems: Array<{ id: string; kind: string; problem: string; name: string }>;
}

/** Check a write's records: each one, and that no id is named twice. */
export function checkRecords(records: readonly unknown[]): RecordCheck {
	const problems: RecordCheck["problems"] = [];
	const seen = new Set<string>();
	for (const record of records) {
		const id = String((record as { id?: unknown } | null)?.id ?? "?");
		const kind = String((record as { kind?: unknown } | null)?.kind ?? "?").slice(0, 64);
		for (const p of problemsOf(record)) problems.push({ id, kind, problem: p.message, name: p.name });
		if (seen.has(id)) problems.push({ id, kind, problem: "the id is named twice in one write", name: "id: named twice in one write" });
		seen.add(id);
	}
	return { ok: problems.length === 0, problems };
}

/** Refused records a ledger or a note keeps, the first in the order checked: enough to name the rule, few enough to stay small. */
export const REFUSALS_KEPT = 5;
/** Problem names kept for one refused record. */
const NAMES_KEPT = 5;

/** A refused record as a ledger or a mark's note keeps it: never the record's text. */
export interface RecordRefusal {
	/** Its record id without the file key it starts with (an id holds times and a hash, never text). */
	id: string;
	kind: string;
	/** Its problems by name (recordProblemNames), at most NAMES_KEPT. */
	problems: string[];
}

/** A record id without its file key: the 20-hex key and its colon, which every record of a file shares. */
const ownId = (id: string) => id.replace(/^[0-9a-f]{20}:/, "").slice(0, ID_MAX_BYTES);

/** The first `max` refused records of a check, each with its kind and its problems by name. */
export function recordRefusals(check: RecordCheck, max: number = REFUSALS_KEPT): RecordRefusal[] {
	const out = new Map<string, RecordRefusal>();
	for (const p of check.problems) {
		let refusal = out.get(p.id);
		if (!refusal) {
			if (out.size >= max) continue;
			refusal = { id: ownId(p.id), kind: p.kind, problems: [] };
			out.set(p.id, refusal);
		}
		if (refusal.problems.length < NAMES_KEPT && !refusal.problems.includes(p.name)) refusal.problems.push(p.name);
	}
	return [...out.values()];
}

/** One refusal in a line: "idea ix:5000-65000:3f2a9c1b0d: said: too_big (max 20000)". */
export function refusalLine(r: RecordRefusal): string {
	return `${r.kind} ${r.id}: ${r.problems.join(", ")}`;
}

/** checkRecords, throwing the first few problems. */
export function assertRecords(records: readonly unknown[]): void {
	const check = checkRecords(records);
	if (check.ok) return;
	const shown = check.problems.slice(0, 5).map((p) => `${p.id}: ${p.problem}`);
	throw new RecordShapeError(`${check.problems.length} record problem(s): ${shown.join("; ")}`);
}

/** The bytes of a record's row as JSON: what a write sends. */
export function rowBytes(record: SourceRecord): number {
	return utf8(JSON.stringify(toStoreRow(record)));
}
