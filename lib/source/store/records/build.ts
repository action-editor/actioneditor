/**
 * Every record of one file from its rows, in one call: what an export (D4)
 * or a section write (D8) builds, and what the tests measure. A file split
 * into parts is built a part at a time, each with its own `offsetMs`; the
 * part records do not collide because their times differ.
 */

import { type CardInputs, cardRulesOfStamp, cardsFromRows, type LinkIn, linksFromRows, signpostsFromCards } from "./cards";
import { chaptersOf, type FileFacts, fileRecordOf } from "./file";
import { type FrameRows, framesFromRows } from "./frames";
import { ideasFromAnalysis } from "./ideas";
import { assertUniqueIds } from "./ids";
import type { BuildOptions, RecordFile, TurnIn } from "./input";
import { type PersonRows, personsFromPeople } from "./persons";
import { segmentsFromTranscript, type TranscriptIn } from "./segments";
import type { SourceRecord } from "./types";

export interface FileRows {
	facts?: FileFacts;
	transcript?: TranscriptIn | null;
	/** source_speaker_turns. */
	turns?: readonly TurnIn[];
	vision?: FrameRows;
	/** Voices and clusters (the face rows come from `vision`). */
	people?: Pick<PersonRows, "voices" | "facePeople" | "appearancePeople">;
	/** Cards, their signposts and their build (the words, turns and language come from above). */
	cards?: Pick<CardInputs, "cards" | "signposts" | "build" | "rules">;
	/** clip_links rows touching the file. */
	links?: readonly LinkIn[];
	/** clip_analysis_json. */
	ideas?: unknown;
}

export interface FileBuildOptions extends BuildOptions {
	/** The address the rows were read under. */
	address?: { provider: string; fileId: string };
	/** The file's running time in ms on the whole file. */
	durationMs?: number;
	momentsModel?: string | null;
	speakersModel?: string | null;
	voicesWithVector?: ReadonlySet<number>;
}

/** All of one file's records: segments, frames, chapters, people, cards, signposts, links, ideas, then the file record. */
export function buildFileRecords(file: RecordFile, rows: FileRows, opts: FileBuildOptions = {}): SourceRecord[] {
	const base: BuildOptions = { offsetMs: opts.offsetMs };
	const segments = segmentsFromTranscript(file, rows.transcript, rows.turns, base);
	const frames = framesFromRows(file, rows.vision ?? {}, { ...base, durationMs: opts.durationMs, momentsModel: opts.momentsModel });
	const chapters = chaptersOf(file, rows.vision?.moments ?? [], { ...base, durationMs: opts.durationMs, momentsModel: opts.momentsModel });
	const persons = personsFromPeople(
		file,
		{ ...rows.people, turns: rows.turns, faces: rows.vision?.faces },
		{ ...base, speakersModel: opts.speakersModel, voicesWithVector: opts.voicesWithVector },
	);
	const cards = rows.cards
		? cardsFromRows(file, { ...rows.cards, words: rows.transcript?.words, turns: rows.turns, language: rows.transcript?.language }, base)
		: [];
	const signposts = signpostsFromCards(file, cards);
	const rules = rows.cards?.rules ?? cardRulesOfStamp(rows.cards?.build?.transcript_stamp) ?? undefined;
	const links = linksFromRows(file, rows.links ?? [], { ...base, address: opts.address, rules });
	const ideas = ideasFromAnalysis(file, rows.ideas, { ...base, address: opts.address, language: rows.transcript?.language });
	const records: SourceRecord[] = [...segments, ...frames, ...chapters, ...persons, ...cards, ...signposts, ...links, ...ideas];
	records.push(fileRecordOf(file, { ...rows.facts, durationMs: rows.facts?.durationMs ?? opts.durationMs }, records));
	assertUniqueIds(records);
	return records;
}
