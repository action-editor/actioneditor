/**
 * People: one record per person per file, as each pass knows them today.
 *
 *   - A voice (source_speakers + source_speaker_turns): its turns, talk
 *     time and thumbnail (the face the speakers pass matched to it, chosen
 *     as lib/source/vision/speaker-lines.ts voiceFaces chooses it). Its face
 *     vector, when it has one, is `${file}:s:${voice}` in source-speaker-v1.
 *   - A face or look cluster (the records of source-face-people-v1 and
 *     source-appearance-people-v1: cluster, first time seen, detections):
 *     its vector is `${file}:p:${cluster}` there.
 *
 * Nothing saved joins a face cluster to a look cluster or to a voice, so a
 * person seen and heard is up to three records until the person pass (plan
 * G1) sends one person with both means, a thumbnail and on-screen ranges.
 */

import { voiceFaces } from "@/lib/source/vision/speaker-lines";
import { assertUniqueIds, KIND_CODES, ms, recordId, voiceKey } from "./ids";
import { type BuildOptions, baseOf, boxOf, type FaceIn, msAt, numAt, offsetOf, type RecordFile, strAt, type TurnIn, withSome } from "./input";
import type { PersonRecord, PersonSource, Span } from "./types";

/** A source_speakers row. */
export interface VoiceIn {
	voice: number;
	seconds?: number | null;
	clips?: number | null;
	votes?: number | null;
	model?: string | null;
}

/** A person record of source-face-people-v1 / source-appearance-people-v1 (lib/source/store/people.ts Person). */
export interface ClusterIn {
	cluster: number;
	/** First time seen, ms on the address (the store row's t_ms) … */
	t_ms?: number;
	/** … or seconds (people.ts Person.tSec). */
	tSec?: number;
	/** Detections the mean was made from (the store row's n, Person.count). */
	n?: number;
	count?: number;
	model?: string | null;
}

export interface PersonRows {
	voices?: readonly VoiceIn[];
	turns?: readonly TurnIn[];
	/** Face rows with their voice (the `speaker` column), for the voices' thumbnails. */
	faces?: readonly FaceIn[];
	facePeople?: readonly ClusterIn[];
	appearancePeople?: readonly ClusterIn[];
}

export interface PersonOptions extends BuildOptions {
	/** Voices whose face vector is in source-speaker-v1 (the rows do not say). */
	voicesWithVector?: ReadonlySet<number>;
	/** The model of the speakers pass, when the voice rows do not name it (source_vision_index.speakers_model). */
	speakersModel?: string | null;
}

const PREFIX: Record<PersonSource, string> = { voice: "voice", face: "face", appearance: "look" };
const LABEL: Record<PersonSource, string> = { voice: "Speaker", face: "Face", appearance: "Figure" };

/** A person's key in records: `voice:<file>:<n>`, `face:<file>:<n>`, `look:<file>:<n>`. */
export function personKey(file: string, source: PersonSource, n: number): string {
	return source === "voice" ? voiceKey(file, n) : `${PREFIX[source]}:${file}:${n}`;
}

function person(file: RecordFile, source: PersonSource, n: number, t0: number, t1: number): PersonRecord {
	const key = personKey(file.key, source, n);
	const label = `${LABEL[source]} ${n + 1}`;
	return {
		...baseOf(file, "person", recordId(file.key, KIND_CODES.person[source], [n]), t0, t1, label),
		source,
		n,
		key,
		keys: [`person:${key}`],
		label,
	};
}

/** One file's people as person records: its voices first, then its face and look clusters. */
export function personsFromPeople(file: RecordFile, rows: PersonRows, opts: PersonOptions = {}): PersonRecord[] {
	const offset = offsetOf(opts);
	const out: PersonRecord[] = [];

	const turns = new Map<number, Span[]>();
	for (const t of rows.turns ?? []) {
		const start = msAt(t, offset, "start", "start_sec");
		const end = msAt(t, offset, "end", "end_sec");
		if (!Number.isInteger(t.voice) || t.voice < 0 || start === undefined || end === undefined || end <= start) continue;
		turns.set(t.voice, [...(turns.get(t.voice) ?? []), [start, end]]);
	}
	const faces = (rows.faces ?? []).map((f) => ({
		tSec: numAt(f, "t_sec", "tSec") ?? 0,
		box: (() => {
			const b = boxOf(f.box);
			return b ? { x: b[0], y: b[1], width: b[2], height: b[3] } : null;
		})(),
		speaker: Number.isInteger(f.speaker) ? (f.speaker as number) : null,
	}));
	const thumbs = new Map(voiceFaces(faces).map(([voice, tSec, x, y, w, h]) => [voice, [ms(tSec) + offset, x, y, w, h] as PersonRecord["thumb"]]));

	const voices = [...(rows.voices ?? [])].filter((v) => Number.isInteger(v.voice) && v.voice >= 0).sort((a, b) => a.voice - b.voice);
	for (const v of voices) {
		const ranges = (turns.get(v.voice) ?? []).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		const thumb = thumbs.get(v.voice);
		const t0 = ranges.length ? ranges[0][0] : (thumb?.[0] ?? 0);
		const t1 = ranges.length ? Math.max(...ranges.map((r) => r[1])) : t0;
		out.push(
			withSome(person(file, "voice", v.voice, t0, t1), {
				model: strAt(v, "model") ?? (opts.speakersModel || undefined),
				seconds: numAt(v, "seconds"),
				count: numAt(v, "clips"),
				votes: numAt(v, "votes"),
				ranges,
				thumb,
				vector: opts.voicesWithVector?.has(v.voice) ? `${file.key}:s:${v.voice}` : undefined,
			}),
		);
	}

	const clusters = (source: "face" | "appearance", list: readonly ClusterIn[] | undefined) => {
		for (const c of [...(list ?? [])].filter((x) => Number.isInteger(x.cluster) && x.cluster >= 0).sort((a, b) => a.cluster - b.cluster)) {
			const tMs = numAt(c, "t_ms");
			const seenAt = (tMs !== undefined ? Math.round(tMs) : ms(numAt(c, "tSec") ?? 0)) + offset;
			out.push(
				withSome(person(file, source, c.cluster, seenAt, seenAt), {
					model: strAt(c, "model"),
					count: numAt(c, "n", "count"),
					vector: `${file.key}:p:${c.cluster}`,
				}),
			);
		}
	};
	clusters("face", rows.facePeople);
	clusters("appearance", rows.appearancePeople);

	assertUniqueIds(out);
	return out;
}

/** The voice records back as source_speakers and source_speaker_turns rows (the address's seconds). */
export function voiceRowsFromPersons(
	persons: readonly PersonRecord[],
	opts?: BuildOptions,
): { voices: Array<Record<string, unknown>>; turns: Array<{ voice: number; start_sec: number; end_sec: number }> } {
	const offset = offsetOf(opts);
	const voices: Array<Record<string, unknown>> = [];
	const turns: Array<{ voice: number; start_sec: number; end_sec: number }> = [];
	for (const p of [...persons].filter((x) => x.source === "voice").sort((a, b) => a.n - b.n)) {
		voices.push(withSome({ voice: p.n } as Record<string, unknown>, { seconds: p.seconds, clips: p.count, votes: p.votes, model: p.model }));
		for (const [a, b] of p.ranges ?? []) turns.push({ voice: p.n, start_sec: (a - offset) / 1000, end_sec: (b - offset) / 1000 });
	}
	turns.sort((a, b) => a.start_sec - b.start_sec || a.voice - b.voice);
	return { voices, turns };
}
