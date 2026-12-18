/**
 * lib/source/store/split-records.ts — one file's records from the rows of
 * all its parts. Pure: the rows come in, records come out, and the
 * writer (./write.ts) reads and writes.
 *
 * A large upload is stored as part files that overlap at each seam (180 s,
 * lib/bulk-generate/source-parts.ts); identity names each later part an
 * address of part 1's file at its start (`offsetMs`). What each part holds:
 *
 *   - Part 1 (offset 0) holds the whole file's transcript, in whole-file
 *     seconds, and so the cards, their signposts, the links between them and
 *     the clip ideas made from it (lib/cards builds from the whole file's
 *     words). Those are built once, at offset 0: never moved again.
 *   - Every part holds its own vision rows (stills, captions, text, names,
 *     faces, looks), voices and who-is-talking turns, in its own seconds,
 *     and its own people in the store under its own address.
 *
 * In an overlap two parts saw the same footage. Rows are kept by the rule of
 * lib/source/part-time.ts: the latest part that starts at or before a row's
 * time answers it (dedupeOverlap), among the parts that hold rows of that
 * kind (one list for every vision table, so a still's rows all come from one
 * part and no frame is built twice; another for turns). A part's frames and
 * chapters then run to the next part's start, so nothing reaches across a
 * seam but a caption's or a line's own end; where the next part holds no
 * stills yet, they run to where the part's own footage ends.
 *
 * Voices and face or look clusters are numbered by each part's own pass, so
 * part n's are numbered from n × PART_PEOPLE_STRIDE ("Speaker 1 (part 2)"),
 * along with their turns, the faces that name them and the keys that point
 * at them. A part's voice that is neither heard nor seen in the stretch it
 * answers is left to the part that answers it.
 *
 * With part 1 alone this is buildFileRecords of its rows, record for record
 * (test/source-store-split-write.test.ts). The writer leaves out a part that
 * holds no rows at all, and with it its stretch.
 */

import { dedupeOverlap, type FilePart, nextStartMs } from "@/lib/source/part-time";
import {
	cardRulesOfStamp,
	cardsFromRows,
	chaptersOf,
	type FileBuildOptions,
	type FileRows,
	type FrameRows,
	fileRecordOf,
	framesFromRows,
	ideasFromAnalysis,
	linksFromRows,
	personsFromPeople,
	type RecordFile,
	segmentsFromTranscript,
	signpostsFromCards,
	type SourceRecord,
	type TurnIn,
	type VisionIndexIn,
} from "./records";
import { assertUniqueIds } from "./records/ids";
import { msAt } from "./records/input";
import { type ChapterRecord, type PersonRecord, RecordShapeError } from "./records/types";

/** Voices and clusters a part's passes may number: part n's people are n × this + their own number. */
export const PART_PEOPLE_STRIDE = 10_000;

/** One part's rows, as the writer read them (./write.ts readFileRows). */
export interface SplitPart {
	/** Where the part starts on the whole file, in whole ms (its alias's offset). */
	offsetMs: number;
	/** Its place among the file's starts, from 0 (part 1). */
	ordinal: number;
	/** Part 1: every row. A later part: its vision rows, voices, turns and people. */
	rows: FileRows;
	/**
	 * Its build options. `durationMs` is where the part's own footage ends on
	 * the whole file (part 1: the file's running time, as for a whole file).
	 */
	opts: FileBuildOptions;
}

const VISION_TABLES = ["moments", "textRegions", "objectTags", "entityTags", "faces", "appearance"] as const;

const holdsFrames = (p: SplitPart) => VISION_TABLES.some((t) => (p.rows.vision?.[t]?.length ?? 0) > 0);
const holdsTurns = (p: SplitPart) => (p.rows.turns?.length ?? 0) > 0;
const asPart = (p: SplitPart): FilePart => ({ fileId: p.opts.address?.fileId ?? String(p.ordinal), offsetMs: p.offsetMs });

/** A part's voices, clusters, turns and face voices numbered apart from the other parts'. Part 1 keeps its own. */
function numbered(p: SplitPart): SplitPart {
	if (p.ordinal === 0) return p;
	const base = p.ordinal * PART_PEOPLE_STRIDE;
	const n = (value: unknown, what: string): unknown => {
		if (!Number.isInteger(value) || (value as number) < 0) return value;
		if ((value as number) >= PART_PEOPLE_STRIDE) {
			throw new RecordShapeError(`${what} ${value} of the part at ${p.offsetMs} ms is ${PART_PEOPLE_STRIDE} or more: its people cannot be numbered apart from the next part's`);
		}
		return base + (value as number);
	};
	const people = p.rows.people ?? {};
	const vision = p.rows.vision ?? {};
	return {
		...p,
		rows: {
			...p.rows,
			turns: (p.rows.turns ?? []).map((t) => ({ ...t, voice: n(t.voice, "voice") as number })),
			vision: { ...vision, faces: (vision.faces ?? []).map((f) => ({ ...f, speaker: n(f.speaker, "voice") as number | null })) },
			people: {
				...people,
				voices: (people.voices ?? []).map((v) => ({ ...v, voice: n(v.voice, "voice") as number })),
				facePeople: (people.facePeople ?? []).map((c) => ({ ...c, cluster: n(c.cluster, "face cluster") as number })),
				appearancePeople: (people.appearancePeople ?? []).map((c) => ({ ...c, cluster: n(c.cluster, "look cluster") as number })),
			},
		},
		opts: {
			...p.opts,
			...(p.opts.voicesWithVector ? { voicesWithVector: new Set([...p.opts.voicesWithVector].map((v) => n(v, "voice") as number)) } : {}),
		},
	};
}

/** "Speaker 10001" of part 2 as "Speaker 2 (part 2)"; text follows the label, as person records keep it. */
function relabelled(person: PersonRecord, p: SplitPart): PersonRecord {
	const own = person.n - p.ordinal * PART_PEOPLE_STRIDE;
	const label = `${person.label.replace(/\s+\d+$/, "")} ${own + 1} (part ${p.ordinal + 1})`;
	return { ...person, label, text: label };
}

/** One split file's records from its parts' rows, deduplicated in the overlaps. Throws RecordShapeError as the builders do. */
export function splitFileRecords(file: RecordFile, input: readonly SplitPart[]): SourceRecord[] {
	for (const p of input) {
		if (!Number.isInteger(p.offsetMs) || p.offsetMs < 0) throw new RecordShapeError(`a part starts at whole ms, 0 or more, not ${String(p.offsetMs)}`);
		if (!Number.isInteger(p.ordinal) || p.ordinal < 0) throw new RecordShapeError(`a part's place is a whole number, not ${String(p.ordinal)}`);
	}
	const parts = [...input].sort((a, b) => a.offsetMs - b.offsetMs).map(numbered);
	if (new Set(parts.map((p) => p.offsetMs)).size !== parts.length) throw new RecordShapeError("two parts of one file start at the same time");
	const head = parts.find((p) => p.offsetMs === 0) ?? null;

	const frameParts = parts.filter(holdsFrames).map(asPart);
	const turnParts = parts.filter(holdsTurns).map(asPart);
	/** The rows a part answers: those whose time the part answers among `among`. */
	const answered = <R extends object>(p: SplitPart, rows: readonly R[] | undefined, among: readonly FilePart[], ...keys: string[]): R[] => {
		const me = asPart(p);
		return dedupeOverlap(among, rows ?? [], (row) => ({ part: me, t0Ms: msAt(row, p.offsetMs, ...keys) ?? p.offsetMs }));
	};

	const turnsWhole: TurnIn[] = [];
	const records: SourceRecord[] = [];
	const chapters: ChapterRecord[] = [];
	for (const p of parts) {
		const v = p.rows.vision ?? {};
		const at = <R extends object>(rows: readonly R[] | undefined) => answered(p, rows, frameParts, "t_sec", "tSec");
		const vision: FrameRows = {
			moments: at(v.moments),
			textRegions: at(v.textRegions),
			objectTags: at(v.objectTags),
			entityTags: at(v.entityTags),
			faces: at(v.faces),
			appearance: at(v.appearance),
		};
		const turns = answered(p, p.rows.turns, turnParts, "start", "start_sec");
		// Part 1's turns are in whole-file seconds already; a later part's are moved by the records' rule (ms(local) + offset).
		if (p.offsetMs === 0) turnsWhole.push(...turns);
		else {
			for (const t of turns) {
				const start = msAt(t, p.offsetMs, "start", "start_sec");
				const end = msAt(t, p.offsetMs, "end", "end_sec");
				if (start !== undefined && end !== undefined) turnsWhole.push({ voice: t.voice, start_sec: start / 1000, end_sec: end / 1000 });
			}
		}
		// Frames and chapters run to the next part's start, or to where the part's own footage ends when that comes first (a part after it not indexed yet).
		const next = nextStartMs(frameParts, p.offsetMs);
		const own = p.opts.durationMs;
		const end = next === null ? own : own === undefined ? next : Math.min(next, own);
		const span = { offsetMs: p.offsetMs, durationMs: end, momentsModel: p.opts.momentsModel };
		records.push(...framesFromRows(file, vision, span));
		chapters.push(...chaptersOf(file, vision.moments ?? [], span));
		const persons = personsFromPeople(
			file,
			{ ...p.rows.people, turns, faces: vision.faces },
			{ offsetMs: p.offsetMs, speakersModel: p.opts.speakersModel, voicesWithVector: p.opts.voicesWithVector },
		);
		for (const person of persons) {
			if (p.ordinal === 0) records.push(person);
			// A later part's voice neither heard nor seen in its own stretch is the next part's to name.
			else if (person.source !== "voice" || person.ranges?.length || person.thumb) records.push(relabelled(person, p));
		}
	}
	// Chapters numbered in order over the whole file.
	chapters.sort((a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms);
	records.push(...chapters.map((c, i) => (c.ordinal === i + 1 ? c : { ...c, ordinal: i + 1 })));

	const base = { offsetMs: 0 };
	const transcript = head?.rows.transcript ?? null;
	records.push(...segmentsFromTranscript(file, transcript, turnsWhole, base));
	const cardRows = head?.rows.cards;
	const cards = cardRows ? cardsFromRows(file, { ...cardRows, words: transcript?.words, turns: turnsWhole, language: transcript?.language }, base) : [];
	records.push(...cards, ...signpostsFromCards(file, cards));
	if (head) {
		const rules = cardRows?.rules ?? cardRulesOfStamp(cardRows?.build?.transcript_stamp) ?? undefined;
		records.push(...linksFromRows(file, head.rows.links ?? [], { ...base, address: head.opts.address, rules }));
		records.push(...ideasFromAnalysis(file, head.rows.ideas, { ...base, address: head.opts.address, language: transcript?.language }));
	}

	// The file record: part 1's facts, every part's labels, and the whole file's length.
	const indexed = parts.filter((p) => p.rows.facts?.index);
	const index = (head?.rows.facts?.index ?? indexed[0]?.rows.facts?.index ?? null) as VisionIndexIn | null;
	const labelled = indexed.filter((p) => Array.isArray(p.rows.facts?.index?.labels) && p.rows.facts?.index?.labels?.length);
	const labels = labelled.length > 1 || (labelled.length === 1 && labelled[0] !== head) ? [...new Set(labelled.flatMap((p) => p.rows.facts?.index?.labels ?? []))] : null;
	const ends = [head?.rows.facts?.durationMs, ...parts.map((p) => p.opts.durationMs)].filter((n): n is number => n !== undefined);
	const transcriptSec = Number((transcript as { duration_sec?: unknown } | null)?.duration_sec);
	if (Number.isFinite(transcriptSec) && transcriptSec > 0) ends.push(Math.round(transcriptSec * 1000));
	const facts = {
		...(head?.rows.facts ?? {}),
		index: index && labels ? { ...index, labels } : index,
		...(ends.length ? { durationMs: Math.max(...ends) } : {}),
	};
	records.push(fileRecordOf(file, facts, records));
	assertUniqueIds(records);
	return records;
}
