/**
 * The record shapes of the source store (plan Track D, D0a): what one
 * file's transcript, vision passes, people, cards, links and clip ideas
 * become as records, so every reader and writer agrees on one shape.
 *
 * Every record carries the same address: the canonical file id (and its
 * store key), start and end in whole milliseconds on the whole file's
 * timeline, its kind and the shape version it was built in, plus the rules
 * version where rules made it, the model where a model made it, a
 * confidence and a language where those are known.
 *
 * Times: `ms(sec) = Math.round(sec * 1000)` everywhere (ids.ts `ms`),
 * so 12.3456 s is 12346 ms and 0.0005 s is 1 ms; a negative time is 0.
 * Whisper's word times (two decimals), the vision grids (multiples of the
 * stride), moment times (three decimals) and speaker turns (two decimals)
 * survive exactly. Where a frame part's row time is not whole ms (an agent's
 * tag, a span that ends at a file's measured running time) the part also
 * keeps the exact seconds (`t_sec`, `end_sec`), because the previewer shows
 * them as they are.
 *
 * Field names are the store's attribute names (snake_case, as `t0_ms` in
 * look.ts); nested parts use short tuples where a row has thousands of them
 * (words, boxes). Pure types: nothing here runs.
 */

import type { CardKind, CardRole, LinkKind, SignpostKind } from "@/lib/linking/registry";

export const RECORD_KINDS = ["file", "chapter", "segment", "frame", "person", "card", "signpost", "link", "idea"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/**
 * The shape version each kind is built in. A builder change that adds,
 * drops or renames a field, or fills one by another recipe (the card's
 * ready-to-read text, a frame's search text), bumps its kind. A reader
 * accepts only the version it was written for (lib/source/store/read.ts
 * fileRecordsOf refuses any other, record by record), and the writer's
 * digest covers `shape`, so a bump rewrites a file's records of that kind
 * on its next write.
 *
 * 2 (frame, card, signpost, link), 2026-11-17: each value kept as its row
 * holds it, so the exact readers need no rows. Frames keep faces and looks
 * without a box, objects without a label, a line's text as read (empty
 * included), a moment's texts, kind and still URL as saved (a tab's blob:
 * URL included), and `t_sec` / `end_sec` where a time is not whole ms.
 * Cards keep their text, label, summary and every signpost as
 * saved (`cut` past CARD_POSTS_MAX). Links keep `why`, titles and texts as
 * saved (`cut` past the rows' lengths). Signposts count every signpost of
 * their cards, not the first twelve.
 */
export const RECORD_SHAPES: Readonly<Record<RecordKind, number>> = Object.freeze({
	file: 1,
	chapter: 1,
	segment: 1,
	frame: 2,
	person: 1,
	card: 2,
	signpost: 2,
	link: 2,
	idea: 1,
});

/** Segments: sentences closed by a full stop, a question mark or a 0.8 s pause, a voice each, at most 30 s (segments.ts). */
export const SEGMENT_RULES = "segments-1";
/** Frames: every row seen at one still time, gathered as the row holds it (frames.ts). frames-1 left out faces and looks without a box and objects without a label. */
export const FRAME_RULES = "frames-2";
/** Chapters: lib/source/vision/details-shape.ts buildChapters (word overlap 0.15, 20 s at least) over the captions. */
export const CHAPTER_RULES = "chapters-1";
/** Cards and what is cut with them (signposts, sequence and loose links): CARD_RULES of lib/cards/store.ts, read from the build stamp. */
export function cardRules(n: number): string {
	return `cards-${n}`;
}

/** [x, y, width, height] in the indexed still's pixels, as the row stored them. */
export type Box = [x: number, y: number, w: number, h: number];
/** [start, end] in ms on the whole file's timeline. */
export type Span = [t0_ms: number, t1_ms: number];
/** One transcript word: [start ms, end ms, text as written]. */
export type WordTiming = [start_ms: number, end_ms: number, text: string];

export interface RecordBase {
	/** Deterministic, at most 64 bytes, `${file}:${code}:…` (ids.ts). */
	id: string;
	/** The canonical file id's store key (ids.ts canonicalFileKey): what every namespace filters on. */
	file: string;
	/** The canonical file id itself (source_files.id; a Local file's own id in a tab until sign-up re-keys it). */
	canonical: string;
	kind: RecordKind;
	/** RECORD_SHAPES[kind] when it was built. */
	shape: number;
	t0_ms: number;
	t1_ms: number;
	/** The rule set that made the content, where rules made it (`segments-1`, `cards-2`). */
	rules?: string;
	/** The model that made the content, where a model made it and the rows say which. */
	model?: string;
	/** 0..1, where the maker gave one (a link's strength). */
	confidence?: number;
	/** The spoken language, where known (the transcript's). */
	language?: string;
	/** What the content was built from (a pass stamp), so a later write can refuse an older rebuild. */
	stamp?: string;
	/** What word search reads (the namespace's full-text attribute). */
	text: string;
}

// ─── file ───────────────────────────────────────────────────────────────────

export const FILE_PASSES = ["transcript", "index", "captions", "speakers", "cards", "ideas"] as const;
export type FilePassName = (typeof FILE_PASSES)[number];

/** Where one pass over the file stands, as its row says. */
export interface FilePass {
	/** none | running | done | failed | skipped, as the status column has it. */
	status?: string;
	model?: string;
	rules?: string;
	stamp?: string;
	/** What the pass left: words, voices, cards, ideas. */
	count?: number;
	/** ISO time it finished, when the row keeps one. */
	at?: string;
}

/** One a file: how long it runs, what is known about it and which passes made its records. */
export interface FileRecord extends RecordBase {
	kind: "file";
	/** Object labels seen often enough to describe the file (source_vision_index.labels). */
	labels: string[];
	passes: Partial<Record<FilePassName, FilePass>>;
	/** Records of each kind built with this one: a reader can tell a complete set from a partial one. */
	counts: Partial<Record<RecordKind, number>>;
	/** The transcriber heard music or silence (transcript noSpeech). */
	no_speech?: boolean;
}

// ─── chapter ────────────────────────────────────────────────────────────────

/** A stretch of the file under one scene description (the previewer's chapters). `text` is its title. */
export interface ChapterRecord extends RecordBase {
	kind: "chapter";
	/** 1-based, in time order. */
	ordinal: number;
	/** Captions it was made from. */
	n: number;
}

// ─── segment ────────────────────────────────────────────────────────────────

/** One sentence of the transcript with its word timings and its voice. `text` is the words joined. */
export interface SegmentRecord extends RecordBase {
	kind: "segment";
	words: WordTiming[];
	/** Index of the first word in the transcript's `words` (deleted and empty entries counted), and one past the last. */
	w0: number;
	w1: number;
	/** The who-is-talking voice, when that pass has run. */
	voice?: number;
	/** The voice's person key (`person:voice:<file>:<n>`), so a filter finds a person's lines. */
	keys: string[];
	/** Ends on a question mark. */
	question: boolean;
}

// ─── frame ──────────────────────────────────────────────────────────────────

/**
 * Exact times of a frame part, kept beside the whole-ms ones only where those
 * lose something: seconds on the whole file's clock (the row's own seconds
 * plus its address's offset). `t_sec` where the row's time is not whole ms;
 * `end_sec` where its end is not whole ms or is not after the part's start
 * (`end_ms` is only ever after it).
 */
export interface FrameExact {
	t_sec?: number;
	end_sec?: number;
}

/** What a picture model said at a still (one source_moments row). Texts as the row holds them. */
export interface FrameSeen extends FrameExact {
	/** Absent only on a tab's moments saved before the index kept momentsModel. */
	model?: string;
	/** caption | scene | ask | objects | ocr (MomentKind), as the row holds it; "caption" when it holds none. */
	kind: string;
	caption?: string;
	setting?: string;
	action?: string;
	mood?: string;
	camera?: string;
	/** As stored: an ask's { question, answer, evidence }, a describe's named people and on-screen text. */
	structured?: unknown;
	end_ms?: number;
	/** The still's URL as the row holds it. */
	still?: string;
}

/** A line of on-screen text (source_text_regions). */
export interface FrameLine extends FrameExact {
	/** index: PP-OCR with a box; vlm: what a describe read, no box. */
	source: "index" | "vlm";
	/** As read (an empty string included); absent while the line has a box and no reading. */
	text?: string;
	box?: Box;
	/** Detection score (0 for a describe's line). */
	score: number;
	/** Recognition score. */
	text_score?: number;
	/** The line is on screen until this time. */
	end_ms?: number;
	/**
	 * [width, height] of the still the box is in (frame_width, frame_height).
	 * Text can be read from a smaller still than faces and objects, whose
	 * rows keep no size, so the size stays with the line.
	 */
	size?: [number, number];
}

/** A COCO object (source_object_tags). */
export interface FrameObject extends FrameExact {
	/** As the row holds it; "" when it holds none. */
	label: string;
	score: number;
	box?: Box;
}

/** A named person, logo or product (source_entity_tags). */
export interface FrameNamed extends FrameExact {
	/** The row's kind in lower case. */
	kind: "person" | "logo" | "product";
	/** Trimmed. */
	label: string;
	score: number;
	box?: Box;
	/** index: tagged by the index or an agent; vlm: named by a describe. */
	source: "index" | "vlm";
}

/**
 * A face (source_face_embeddings). Its vector is the record
 * `${file}:${ref without dashes}` in source-face-v1 once records are keyed
 * by the canonical id (plan C, store key); one written before sits under
 * the address key (look.ts storeFileKey) with the same suffix until
 * moveFileRecords moves it. The same holds for every vector id below.
 */
export interface FrameFace extends FrameExact {
	/** Absent when the row holds no box of four numbers (the previewer lists such a face without one). */
	box?: Box;
	/** The voice the speakers pass gave it (the row's `speaker`). */
	voice?: number;
	/** The face person it belongs to. Not saved today: the index clusters faces in memory (plan G1). */
	person?: number;
	/** The row id, which also names its vector record. */
	ref?: string;
	model?: string;
}

/** A person's whole look (source_appearance_embeddings; vector in source-appearance-v1). */
export interface FrameLook extends FrameExact {
	/** Absent when the row holds no box of four numbers. */
	box?: Box;
	/** The appearance person it belongs to. Not saved today (G1). */
	person?: number;
	ref?: string;
	model?: string;
}

/**
 * One still of the file with everything seen in it, from every pass that
 * sampled that time: descriptions, on-screen text, objects, named people,
 * logos and products, faces with their voice, whole-person looks. `text`
 * is the descriptions, answers and names; `screen` the on-screen text.
 *
 * The still's own parts stand until `until_ms` (the next still, at most
 * FRAME_STEP_MAX_MS on); a part that carries `end_ms` (a caption over
 * several stills, a line of text up for 20 s) stands until then. `t1_ms`
 * is the latest of those, so a filter `t0_ms <= T < t1_ms` finds every
 * frame with something at T, and framePartsAt keeps only what is.
 *
 * A frame holds every row of its time as the row holds it (the previewer's
 * details are read back from it, readers.ts visionWindowFromStore): only
 * rows with no time are left out.
 */
export interface FrameRecord extends RecordBase {
	kind: "frame";
	until_ms: number;
	seen: FrameSeen[];
	lines: FrameLine[];
	objects: FrameObject[];
	named: FrameNamed[];
	faces: FrameFace[];
	looks: FrameLook[];
	/** Object and name labels, lower case: an exact filter. */
	labels: string[];
	/** The voices whose faces are in it, as person keys. */
	keys: string[];
	screen: string;
}

// ─── person ─────────────────────────────────────────────────────────────────

export const PERSON_SOURCES = ["voice", "face", "appearance"] as const;
export type PersonSource = (typeof PERSON_SOURCES)[number];

/**
 * One person of one file, as one pass knows them: a voice (who is talking),
 * a face cluster or a whole-look cluster. Nothing saved today joins a face
 * cluster to an appearance cluster, so a person seen and heard is two or
 * three records until the person pass (G1) sends one. `text` is the label.
 */
export interface PersonRecord extends RecordBase {
	kind: "person";
	source: PersonSource;
	/** The voice number or the cluster number. */
	n: number;
	/** `voice:<file>:<n>`, `face:<file>:<n>` or `look:<file>:<n>`: the signpost key a person link names. */
	key: string;
	keys: string[];
	/** As shown until someone names them: "Speaker 2", "Face 1", "Figure 3". */
	label: string;
	/** Voices: seconds of speech. */
	seconds?: number;
	/** Voices: clips the voice was found in; clusters: detections the mean was made from. */
	count?: number;
	/** Voices: separation votes. */
	votes?: number;
	/** Voices: the who-is-talking turns, in time order. Clusters: not saved today (G1). */
	ranges?: Span[];
	/** The thumbnail: [time ms, x, y, w, h] (voices: speaker-lines.ts voiceFaces). */
	thumb?: [t_ms: number, x: number, y: number, w: number, h: number];
	/** The id of its vector record in source-speaker-v1 or source-*-people-v1, when it has one (under the canonical key; see FrameFace). */
	vector?: string;
}

// ─── card ───────────────────────────────────────────────────────────────────

export interface CardPost {
	kind: SignpostKind;
	key: string;
	label: string;
}

/** clip-prescore.ts signals for the card as a clip, 0..1, three decimals. */
export interface CardFeatures {
	opening: number;
	edges: number;
	length: number;
	pace: number;
	speaker?: number;
	vision?: number;
	/** Track B's stand-alone score. Not made today. */
	stands_alone?: number;
}

/**
 * A card, self-contained: everything a model needs to use it without
 * opening anything else. `content` is the row's text (speech: the words;
 * scene: the caption); `ready` the ready-to-read text (Said, Seen, In frame,
 * On screen, About); `text` what word search reads (content, summary, label).
 * `label`, `content`, `summary` and each signpost are as the rows hold them
 * (a text cut at 4,000 characters when it was saved stays as it was cut).
 */
export interface CardRecord extends RecordBase {
	kind: "card";
	card_kind: CardKind;
	/** Kind letter and place among the file's cards of that kind: s12, v3 (scene), a2, t1, g4. */
	short_id: string;
	label?: string;
	/** The row's text; an empty one is kept. */
	content?: string;
	summary?: string;
	role?: CardRole;
	labelled: boolean;
	voice?: number;
	/** Every signpost, in kind and key order, up to CARD_POSTS_MAX (records/cards.ts); `cut` says more were left out. */
	posts: CardPost[];
	/** `${kind}:${key}` of each signpost that fits the store's filterable value (input.ts fitList): an exact filter. */
	keys: string[];
	/** Set when the card had more signposts than CARD_POSTS_MAX: a reader that needs them all reads rows. */
	cut?: true;
	ready: string;
	/** Clean in and out: the card's edges moved onto word edges (details-shape.ts snapRangeToWords). */
	in_ms: number;
	out_ms: number;
	features?: CardFeatures;
}

// ─── signpost ───────────────────────────────────────────────────────────────

/** One signpost of one file: a person, topic, product, logo, place, object or text the cards are filed under. */
export interface SignpostRecord extends RecordBase {
	kind: "signpost";
	post_kind: SignpostKind;
	key: string;
	/** The label most cards gave it. */
	label: string;
	/** Other labels cards gave it. */
	spellings?: string[];
	/** Short ids of its cards, in time order. */
	cards: string[];
	keys: string[];
}

// ─── link ───────────────────────────────────────────────────────────────────

/**
 * How two stretches of the same file relate (clip_links with both ends in it,
 * made by a build). `text` is the reason. `why`, the titles and the texts are
 * as the row holds them (the writers cut them at LINK_LIMITS, records/cards.ts).
 */
export interface LinkRecord extends RecordBase {
	kind: "link";
	link_kind: LinkKind;
	/** What the ends are: cards or clip ideas (clip_links.basis). */
	basis: "card" | "idea";
	a: Span;
	b: Span;
	strength?: number;
	why: string;
	a_title?: string;
	a_text?: string;
	b_title?: string;
	b_text?: string;
	/** Set when a row's `why`, title or text was longer than LINK_LIMITS and was cut here: a reader that shows them reads rows. */
	cut?: true;
}

// ─── idea ───────────────────────────────────────────────────────────────────

export interface IdeaSlot {
	role: string;
	chosen: number;
	options: Array<{ span: Span; text?: string; why?: string }>;
}

/**
 * A clip idea (one entry of clip_analysis_json, or a tab's clipIdeas). A
 * person's own marks are not on it: an idea a person added, a like and a
 * person's word edits are their work, anchored by time (plan H1;
 * ideas.ts ideaUserWork). `text` is title, reason and what is said.
 */
export interface IdeaRecord extends RecordBase {
	kind: "idea";
	method: "llm" | "heuristic";
	made_from?: "cards";
	title: string;
	reason: string;
	said: string;
	word_count: number;
	/** 0..1, the idea's own score. */
	score: number;
	hook?: number;
	completeness?: number;
	engagement?: number;
	platform?: string;
	/** [startWordIdx, endWordIdx). */
	words?: [number, number];
	/** A joined idea's stretches in play order, in this file. */
	spans?: Span[];
	slots?: IdeaSlot[];
	quality?: Record<string, unknown>;
	/** Other fields the idea carried (pass, audience, titleFigures, …), as they were. */
	extra?: Record<string, unknown>;
	/** Stretches or slot options in another file, left out: a record never names another address. */
	dropped?: number;
	/** A person moved its edges (the idea carried editedWords). */
	edited?: boolean;
	/** Set when the row's text was longer than IDEA_SAID_MAX (records/ideas.ts) and was cut here: a reader that shows it reads rows. */
	cut?: true;
}

export type SourceRecord =
	| FileRecord
	| ChapterRecord
	| SegmentRecord
	| FrameRecord
	| PersonRecord
	| CardRecord
	| SignpostRecord
	| LinkRecord
	| IdeaRecord;

export type RecordOf<K extends RecordKind> = Extract<SourceRecord, { kind: K }>;

/** A record the shape rules refuse, or two records with one id in a write. */
export class RecordShapeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RecordShapeError";
	}
}
