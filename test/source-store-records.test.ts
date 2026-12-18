/**
 * The source-store record shapes (lib/source/store/records; plan Track D,
 * Stage 4 rows 4.1 and 4.2) over one realistic file: a 30-minute talk
 * between two people, made of the rows the database keeps
 * (supabase/migrations): words as salad-transcribe writes them, the vision
 * tables on their own grids, voices and turns, cards cut by the real
 * lib/cards/chunk.ts buildCards and saved as lib/cards/store.ts saves them,
 * clip_links rows and clip ideas. No network, no database, no store.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { buildCards, type CardWord, sentencesOf, type Turn } from "../lib/cards/chunk";
import { addSignpost, type Card, signpost } from "../lib/cards/types";
import type { ClipLink } from "../lib/clip/links/types";
import { CARD_ROLES } from "../lib/linking/registry";
import { LOOK_DIM, LOOK_NAMESPACE, LOOK_SCHEMA, storeFileKey } from "../lib/source/store/look";
import { DETECTION_NAMESPACE, detectionSchema, PERSON_NAMESPACE, personSchema, SPEAKER_NAMESPACE, speakerSchema } from "../lib/source/store/people";
import * as R from "../lib/source/store/records";
import { buildChapters, buildVisionOverview, type DetailBox, type DetailTag, type VisionOverview } from "../lib/source/vision/details-shape";
import type { MomentKind } from "../lib/source/vision/moments";
import { voiceFaces } from "../lib/source/vision/speaker-lines";

type Row = Record<string, unknown>;

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const ADDRESS = { provider: "ghl", fileId: "66f2a9c4e1b7d30012ab45cd" };
const OTHER = { provider: "box", fileId: "1622093517785" };
const CANONICAL = "3f6c1d2e-8b4a-4c9f-a1e7-5d0b2c9e7f41";
const WHERE = { provider: ADDRESS.provider, provider_file_id: ADDRESS.fileId };
const DURATION_SEC = 1800.04;
const NOW = "2026-11-12T10:00:00.000Z";
const FACE_MODEL = "auraface_v1";
const LOOK_MODEL = "dinov2_small";
const SPEAKERS_MODEL = "pyannote-seg-3.0+titanet-small";
const CAPTION_MODEL = "qwen3vl-8b";
const SMALL_CAPTION_MODEL = "qwen2.5-vl-3b";
const WHISPER = "Systran/faster-whisper-small.en";
/** lib/cards/store.ts CARD_RULES, read from the source: store.ts itself reaches the database. */
const CARD_RULES = Number(/export const CARD_RULES = (\d+);/.exec(read("lib/cards/store.ts"))?.[1]);

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** mulberry32: the same fixture on every run. */
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function uuidOf(next: () => number): string {
	const hex = Array.from({ length: 32 }, () => Math.floor(next() * 16).toString(16)).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function shuffled<T>(list: readonly T[], next: () => number): T[] {
	const out = [...list];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
}

const HOST_LINES = [
	"So how did Acme get its first hundred customers?",
	"What would you tell someone starting out today?",
	"Why did you raise the price to $20 a month?",
	"How long did the launch take?",
	"What went wrong the first time?",
	"Who on the team made the call?",
	"Can you walk me through the numbers?",
	"Was Shopify the right place to start?",
];
const GUEST_LINES = [
	"We started with a waiting list and a very rough video.",
	"Honestly the first version was embarrassing.",
	"Jane wrote every email herself for the first year.",
	"Our sales doubled once we put the price on the page.",
	"The trick is to talk to ten customers every week.",
	"We lost about 40% of the list when we moved to paid.",
	"That was the hardest month we ever had.",
	"I remember sitting in the car park reading the reviews.",
	"Shopify gave us the first thousand orders.",
	"You should never hide the price from people who ask.",
	"The mug was a joke at first and then it sold out.",
	"We hired our first engineer after eighteen months.",
	"Most of the growth came from short videos.",
	"People share a clip when it says one clear thing.",
	"We tested three prices and kept the middle one.",
	// No full stop: the pause after it closes the sentence.
	"Nobody reads a long landing page on a phone",
	"It took us six weeks to ship the new checkout.",
	"The podcast started as a way to answer the same questions.",
];
/** One breath of 110 words with no full stop and no long pause: a 40-odd-second sentence. */
const RUN_ON = `${GUEST_LINES.join(" ")
	.replace(/[.?!,]/g, "")
	.split(" ")
	.slice(0, 110)
	.join(" ")}.`;

const SECTIONS = [
	{
		caption: "A woman in a navy blazer and a man in a grey sweater talk across a wooden table in a small podcast studio",
		alt: "Two people talk across a wooden table in a podcast studio with microphones on arms",
		setting: "small podcast studio with acoustic panels",
		action: "two people talking",
		mood: "relaxed",
		camera: "medium two-shot",
	},
	{
		caption: "The woman holds up a white mug with the Acme logo while the man laughs",
		alt: "The woman shows a white Acme mug to the camera across the podcast table",
		setting: "podcast studio",
		action: "showing a mug",
		mood: "playful",
		camera: "medium shot",
	},
	{
		caption: "Close-up of the woman explaining with her hands, a microphone in front of her",
		alt: "The woman explains with her hands in a close-up behind a microphone",
		setting: "podcast studio",
		action: "explaining",
		mood: "focused",
		camera: "close-up",
	},
	{
		caption: "A third person sets a laptop on the table between the two speakers",
		alt: "A laptop is placed on the table between the two speakers by a third person",
		setting: "podcast studio",
		action: "setting down a laptop",
		mood: "busy",
		camera: "wide shot",
	},
	{
		caption: "Both speakers lean over a laptop showing a sales chart",
		alt: "The two speakers look at a sales chart on the laptop screen",
		setting: "podcast studio",
		action: "looking at a laptop",
		mood: "curious",
		camera: "over-the-shoulder",
	},
	{
		caption: "Wide shot of the studio as the two speakers wrap up and smile at the camera",
		alt: "The two speakers smile at the camera in a wide shot of the studio",
		setting: "podcast studio",
		action: "wrapping up",
		mood: "warm",
		camera: "wide shot",
	},
];

interface Fixture {
	transcript: { model: string; language: string; requested_language: string; text: string; words: Row[]; version: number };
	/** The words as lib/cards/store.ts wordsFromTranscriptJson reads them. */
	cardWords: CardWord[];
	turns: Row[];
	turnTuples: Turn[];
	speakers: Row[];
	moments: Row[];
	textRegions: Row[];
	objectTags: Row[];
	entityTags: Row[];
	faces: Row[];
	appearance: Row[];
	facePeople: Row[];
	appearancePeople: Row[];
	index: Row;
	overview: VisionOverview;
	/** The cards as a tab keeps them (seconds, signposts on each). */
	tabCards: Card[];
	cards: Row[];
	cardSignposts: Row[];
	cardBuild: Row;
	links: Row[];
	ideas: Row[];
}

/** lib/cards/store.ts wordsFromTranscriptJson, without its stale no-speech check. */
function cardWordsOf(words: readonly Row[]): CardWord[] {
	const out: CardWord[] = [];
	for (const o of words) {
		if (o.deleted === true) continue;
		const text = String(o.text ?? o.word ?? "").trim();
		const start = Number(o.start);
		const end = Number(o.end);
		if (text && Number.isFinite(start) && Number.isFinite(end)) out.push({ text, start, end });
	}
	return out;
}

/** lib/cards/store.ts rowOfCard. */
function cardRow(c: Card): Row {
	return {
		...WHERE,
		kind: c.kind,
		t0_ms: R.ms(c.t0),
		t1_ms: R.ms(c.t1),
		speaker: c.speaker ?? null,
		label: c.label ?? "",
		text: c.text ? c.text.slice(0, 4000) : null,
		summary: c.summary ?? null,
		role: c.role ?? null,
		labelled: c.labelled === true,
	};
}

/** lib/cards/store.ts rowOfLink. */
function linkRow(link: ClipLink, text: Map<string, string | undefined>): Row {
	const key = (n: { t0: number; t1: number }) => `${R.ms(n.t0)}-${R.ms(n.t1)}`;
	const short = (s: string | undefined) => (s ? s.replace(/\s+/g, " ").trim().slice(0, 240) : null);
	return {
		a_provider: link.a.provider,
		a_file_id: link.a.fileId,
		a_t0_ms: R.ms(link.a.t0),
		a_t1_ms: R.ms(link.a.t1),
		a_title: null,
		a_text: short(text.get(key(link.a))),
		b_provider: link.b.provider,
		b_file_id: link.b.fileId,
		b_t0_ms: R.ms(link.b.t0),
		b_t1_ms: R.ms(link.b.t1),
		b_title: null,
		b_text: short(text.get(key(link.b))),
		kind: link.kind,
		strength: Math.round(link.strength * 1000) / 1000,
		why: link.why.slice(0, 240),
		origin: "auto",
		owner_id: "",
		basis: "card",
	};
}

async function makeFixture(): Promise<Fixture> {
	const next = random(20261116);
	const addressKey = await storeFileKey(ADDRESS.provider, ADDRESS.fileId);

	// ── Words (two decimals, as faster-whisper gives them) and who says them ──
	const words: Row[] = [];
	const said: Array<{ first: number; last: number; voice: number }> = [];
	let t = 1.24;
	const say = (line: string, voice: number, pauseAfter?: number) => {
		const first = words.length;
		for (const token of line.split(" ")) {
			const start = r2(t);
			const end = r2(start + 0.16 + next() * 0.28);
			words.push({ text: token, start, end });
			t = end + 0.03 + next() * 0.12;
		}
		said.push({ first, last: words.length - 1, voice });
		t = (words[words.length - 1].end as number) + (pauseAfter ?? 0.25 + next() * 0.4);
	};
	let q = 0;
	let g = 0;
	let runOn = false;
	let interjection = false;
	while (t < 1780) {
		say(HOST_LINES[q++ % HOST_LINES.length], 0, 0.5 + next() * 0.5);
		const n = 3 + Math.floor(next() * 6);
		for (let i = 0; i < n && t < 1790; i++) {
			const line = GUEST_LINES[g++ % GUEST_LINES.length];
			say(line, 1, /[.?!]$/.test(line) ? undefined : 0.9 + next() * 0.4);
			if (!interjection && t > 400 && i === 1) {
				// A word from the host inside the guest's answer: still the guest's say.
				say("Right.", 0, 0.35);
				interjection = true;
			}
			if (!runOn && t > 900) {
				say(RUN_ON, 1);
				runOn = true;
			}
		}
	}
	// A word saved as `word`, and two a person deleted in the transcript editor.
	const plain = (i: number) => {
		let j = i;
		while (/[.?!]$/.test(String(words[j].text))) j++;
		return j;
	};
	const asWord = plain(50);
	words[asWord] = { word: words[asWord].text, start: words[asWord].start, end: words[asWord].end };
	words[plain(100)].deleted = true;
	words[plain(2000)].deleted = true;
	const transcript = {
		model: WHISPER,
		language: "en",
		requested_language: "en",
		text: words.map((w) => w.text ?? w.word).join(" "),
		words,
		version: 1,
	};
	const turns: Row[] = [];
	for (const s of said) {
		const start = r2((words[s.first].start as number) - 0.08);
		const end = r2((words[s.last].end as number) + 0.12);
		const last = turns[turns.length - 1];
		if (last && last.voice === s.voice) last.end_sec = end;
		else turns.push({ id: uuidOf(next), ...WHERE, voice: s.voice, start_sec: start, end_sec: end, created_at: NOW });
	}
	const turnTuples: Turn[] = turns.map((x) => [Number(x.voice), Number(x.start_sec), Number(x.end_sec)]);
	const talk = (voice: number) => r2(turns.filter((x) => x.voice === voice).reduce((sum, x) => sum + Number(x.end_sec) - Number(x.start_sec), 0));
	const speakers = [0, 1].map((voice) => ({
		...WHERE,
		voice,
		seconds: talk(voice),
		votes: voice ? 57 : 41,
		clips: 60,
		embedding: null,
		model: SPEAKERS_MODEL,
		created_at: NOW,
	}));

	// ── The index: every 2 s, faces with their voices, whole-person looks, objects, a named person ──
	const faces: Row[] = [];
	const appearance: Row[] = [];
	const objectTags: Row[] = [];
	const entityTags: Row[] = [];
	const jitter = (n: number, by: number) => r2(n + (next() - 0.5) * by);
	const box = (x: number, y: number, width: number, height: number) => ({ x: jitter(x, 8), y: jitter(y, 8), width: jitter(width, 6), height: jitter(height, 6) });
	const object = (at: number, label: string, score: number, b: DetailBox) => ({ id: uuidOf(next), ...WHERE, t_sec: at, label, score: r3(score), box: b, created_at: NOW });
	for (let at = 0; at < 1800; at += 2) {
		const people: Array<{ face: DetailBox; look: DetailBox; speaker: number | null }> = [{ face: box(300, 150, 180, 220), look: box(240, 120, 320, 600), speaker: 0 }];
		if (at % 10 !== 8) people.push({ face: box(820, 160, 170, 210), look: box(760, 130, 300, 590), speaker: 1 });
		if (at >= 600 && at < 640) people.push({ face: box(560, 120, 120, 150), look: box(520, 90, 220, 520), speaker: null });
		for (const p of people) {
			faces.push({ id: uuidOf(next), ...WHERE, t_sec: at, box: p.face, embedding: null, model: FACE_MODEL, speaker: p.speaker, created_at: NOW });
			appearance.push({ id: uuidOf(next), ...WHERE, t_sec: at, box: p.look, embedding: null, model: LOOK_MODEL, created_at: NOW });
			objectTags.push(object(at, "person", 0.88 + next() * 0.1, p.look));
		}
		objectTags.push(object(at, "microphone", 0.7 + next() * 0.2, box(470, 330, 60, 140)));
		if (at % 4 === 0) objectTags.push(object(at, "chair", 0.5 + next() * 0.3, box(200, 380, 260, 330)));
		if (at >= 300 && at < 900) objectTags.push(object(at, "cup", 0.45 + next() * 0.3, box(500, 380, 90, 110)));
		if (at >= 1200 && at < 1500) objectTags.push(object(at, "laptop", 0.6 + next() * 0.3, box(540, 400, 260, 170)));
		if (at % 30 === 0) entityTags.push({ id: uuidOf(next), ...WHERE, t_sec: at, kind: "person", label: "Jane Doe", score: 0.82, box: people[1].face, source: "index", created_at: NOW });
		if (at >= 300 && at < 600 && at % 30 === 0) {
			entityTags.push({ id: uuidOf(next), ...WHERE, t_sec: at, kind: "product", label: "Acme Mug", score: 0.71, box: box(500, 380, 90, 110), source: "index", created_at: NOW });
		}
	}

	// ── On-screen text: spans read by PP-OCR, boxes-only rows of the first pass, lines a describe read ──
	const textRegions: Row[] = [];
	const line = (at: number, end: number | null, text: string | null, b: DetailBox, frame: [number, number] = [1280, 720]) => ({
		id: uuidOf(next),
		...WHERE,
		t_sec: at,
		t_end_sec: end,
		box: b,
		score: r3(0.9 + next() * 0.09),
		frame_width: frame[0],
		frame_height: frame[1],
		text,
		text_score: text === null ? null : r3(0.95 + next() * 0.04),
		source: "index",
		created_at: NOW,
	});
	textRegions.push(line(10, 30, "JANE DOE | FOUNDER, ACME", box(80, 590, 520, 64)));
	textRegions.push(line(610, 630, "JANE DOE | FOUNDER, ACME", box(80, 590, 520, 64)));
	for (let k = 0; k < 15; k++) textRegions.push(line(k * 120, k * 120 + 118, "ACME PODCAST", box(1080, 30, 170, 40)));
	for (const at of [4, 6, 8]) textRegions.push(line(at, null, null, box(80, 590, 520, 64)));
	textRegions.push(line(900, 904, "EPISODE 12", box(20, 20, 120, 30), [640, 360]));
	for (const [at, text] of [
		[12, "Jane Doe, Founder of Acme"],
		[1203, "Q3 revenue up 40%"],
	] as const) {
		textRegions.push({ id: uuidOf(next), ...WHERE, t_sec: at, t_end_sec: null, box: null, score: 0, frame_width: null, frame_height: null, text, text_score: null, source: "vlm", created_at: NOW });
	}

	// ── Captions every 3 s (8B), the small model's too for the first two minutes, scenes every minute, three asks ──
	const moments: Row[] = [];
	const still = (at: number) => `https://stills.example/${ADDRESS.fileId}/${at}.jpg`;
	const section = (at: number) => SECTIONS[Math.min(SECTIONS.length - 1, Math.floor(at / 300))];
	const moment = (at: number, fields: Row) => ({ id: uuidOf(next), ...WHERE, t_sec: at, t_end_sec: null, structured: null, still_url: still(at), created_at: NOW, ...fields });
	for (let at = 0; at < 1800; at += 3) {
		const s = section(at);
		moments.push(
			moment(at, {
				t_end_sec: (at / 3) % 5 === 4 ? at + 6 : null,
				model: CAPTION_MODEL,
				kind: "caption",
				caption: (at / 3) % 2 ? s.alt : s.caption,
				setting: s.setting,
				action: s.action,
				mood: s.mood,
				camera: s.camera,
			}),
		);
		if (at < 120) {
			moments.push(
				moment(at, {
					model: SMALL_CAPTION_MODEL,
					kind: "caption",
					caption: "Two people sit at a table talking into microphones",
					setting: "studio",
					action: "talking",
					mood: "calm",
					camera: "medium shot",
				}),
			);
		}
		if (at % 60 === 0) {
			moments.push(moment(at, { t_end_sec: at + 60, model: CAPTION_MODEL, kind: "scene", caption: s.caption, setting: s.setting, action: s.action, mood: s.mood, camera: s.camera }));
			entityTags.push({ id: uuidOf(next), ...WHERE, t_sec: at, kind: "logo", label: "Acme", score: 0, box: null, source: "vlm", created_at: NOW });
		}
	}
	for (const [at, question, answer] of [
		[300, "Is a logo visible?", "Yes, the Acme logo is on the white mug."],
		[900, "How many people are in frame?", "Two people sit at the table."],
		[1500, "What is on the laptop screen?", "A bar chart of monthly sales."],
	] as const) {
		moments.push(moment(at, { model: CAPTION_MODEL, kind: "ask", caption: answer, structured: { question, answer, evidence: ["the still at this time"] } }));
	}

	// ── People of the store (source-face-people-v1, source-appearance-people-v1) ──
	const cluster = (model: string, n: number, tMs: number, count: number) => ({ id: `${addressKey}:p:${n}`, file: addressKey, model, t_ms: tMs, cluster: n, n: count });
	const facePeople = [cluster(FACE_MODEL, 0, 0, 900), cluster(FACE_MODEL, 1, 0, 720), cluster(FACE_MODEL, 2, 600_000, 20)];
	const appearancePeople = [cluster(LOOK_MODEL, 0, 0, 900), cluster(LOOK_MODEL, 1, 0, 720), cluster(LOOK_MODEL, 2, 600_000, 20)];
	const index = {
		id: uuidOf(next),
		user_id: "user_2f9",
		...WHERE,
		pipeline_id: null,
		status: "done",
		labels: ["person", "microphone", "chair", "cup", "laptop"],
		duration_sec: DURATION_SEC,
		indexed_at: NOW,
		error: null,
		moments_status: "done",
		moments_model: CAPTION_MODEL,
		speakers_status: "done",
		speakers_model: SPEAKERS_MODEL,
		store_at: NOW,
		speakers_store_at: NOW,
		created_at: NOW,
	};

	// ── Cards: the overview as lib/source/vision/details.ts reads it, cut by buildCards, a third labelled ──
	const cardWords = cardWordsOf(words);
	const overview = buildVisionOverview({
		faces: faces.map((r) => ({ tSec: Number(r.t_sec), box: r.box as DetailBox, ...(Number.isInteger(r.speaker) ? { speaker: Number(r.speaker) } : {}) })),
		objects: objectTags.map((r) => ({ tSec: Number(r.t_sec), label: String(r.label), score: Number(r.score), box: r.box as DetailBox })),
		text: textRegions.map((r) => ({
			tSec: Number(r.t_sec),
			tEndSec: (r.t_end_sec as number | null) ?? null,
			text: (r.text as string | null) ?? null,
			score: Number(r.text_score ?? r.score),
			box: r.source === "vlm" ? null : (r.box as DetailBox),
		})),
		tags: entityTags.map((r) => ({ tSec: Number(r.t_sec), kind: r.kind as DetailTag["kind"], label: String(r.label), score: Number(r.score) })),
		moments: moments
			.filter((m) => m.model === CAPTION_MODEL)
			.map((m) => ({
				tSec: Number(m.t_sec),
				tEndSec: (m.t_end_sec as number | null) ?? null,
				kind: m.kind as MomentKind,
				caption: m.caption as string,
				...(m.setting ? { setting: m.setting as string } : {}),
				...(m.structured ? { structured: m.structured } : {}),
				stillUrl: m.still_url as string,
			})),
		turns: turns.map((x) => ({ voice: Number(x.voice), start: Number(x.start_sec), end: Number(x.end_sec) })),
		status: { index: "done", moments: "done", segments: "done", speakers: "done" },
		durationSec: DURATION_SEC,
		frame: { width: 1280, height: 720 },
	});
	const built = buildCards(ADDRESS, cardWords, overview);
	built.cards.forEach((c, i) => {
		if (c.kind !== "speech" || i % 3) return;
		c.labelled = true;
		c.summary = `${(c.text ?? "").split(" ").slice(0, 8).join(" ")}…`;
		c.role = CARD_ROLES[i % CARD_ROLES.length];
		addSignpost(c, signpost("topic", i % 2 ? "Pricing" : "Early growth"));
	});
	const cards = built.cards.map((c) => ({ id: uuidOf(next), ...cardRow(c), created_at: NOW }));
	const cardSignposts = built.cards.flatMap((c, i) => c.signposts.map((s) => ({ card_id: cards[i].id, ...WHERE, kind: s.kind, key: s.key, label: s.label })));
	const last = cardWords[cardWords.length - 1];
	const cardBuild = {
		...WHERE,
		transcript_stamp: `${cardWords.length}:${R.ms(last.end)}:${CARD_RULES}`,
		vision_stamp: `${overview.captions.length}:${overview.labels.length}:${overview.text.length}:${overview.turns?.length ?? 0}`,
		cards: built.cards.length,
		labelled_at: NOW,
		built_at: NOW,
	};
	const cardText = new Map(built.cards.map((c) => [`${R.ms(c.t0)}-${R.ms(c.t1)}`, c.text ?? c.label]));
	const links: Row[] = built.links.map((l) => ({ id: uuidOf(next), ...linkRow(l, cardText), created_at: NOW }));

	// ── Clip ideas, as clip_analysis_json keeps them ──
	const sentences = sentencesOf(cardWords, turnTuples);
	const at = (share: number) => Math.floor(sentences.length * share);
	const stretch = (i: number, n: number) => {
		const a = sentences[i];
		const b = sentences[Math.min(sentences.length - 1, i + n - 1)];
		const text = cardWords
			.slice(a.i0, b.i1)
			.map((w) => w.text)
			.join(" ");
		return { start_sec: a.t0, end_sec: b.t1, text, word_count: b.i1 - a.i0, startWordIdx: a.i0, endWordIdx: b.i1 };
	};
	const llm = (i: number, n: number, title: string, extra: Row = {}) => ({
		...stretch(i, n),
		score: r2(0.62 + next() * 0.3),
		title,
		reason: `A clear point about ${title.toLowerCase()} that stands alone.`,
		hook_quality: 6 + Math.floor(next() * 4),
		completeness: 7 + Math.floor(next() * 3),
		engagement: 6 + Math.floor(next() * 4),
		suggested_platform: "tiktok",
		detection_method: "llm",
		boundariesRefined: true,
		pass: 1,
		audience: "brand",
		quality: { standalone: 7, issue: "none", note: "", hook: 7, needsEarlierContext: false, hookMoved: false, scoreDelta: 0 },
		...extra,
	});
	const edited = stretch(at(0.25), 8);
	const hookAt = sentences[at(0.7)];
	const body = stretch(at(0.7) + 3, 4);
	const twoTakes = stretch(at(0.85), 5);
	const ideas: Row[] = [
		llm(at(0.03), 7, "How Acme found its first hundred customers"),
		llm(at(0.13), 6, "Put the price on the page", { liked: true }),
		llm(at(0.25), 8, "The hardest month", {
			editedWords: cardWords.slice(edited.startWordIdx, edited.startWordIdx + 3).map((w) => ({ ...w })),
		}),
		llm(at(0.38), 6, "Talk to ten customers a week"),
		llm(at(0.5), 9, "Why short videos grew the brand"),
		{
			...stretch(at(0.6), 6),
			score: 0.41,
			title: "Sentence-break clip",
			reason: "Cut at a long pause.",
			hook_quality: 0,
			completeness: 5,
			engagement: 4,
			suggested_platform: "youtube_shorts",
			detection_method: "heuristic",
			fallbackReason: "every chunk failed",
		},
		{
			...stretch(at(0.65), 5),
			score: 0,
			title: "My favourite bit",
			reason: "",
			hook_quality: 0,
			completeness: 0,
			engagement: 0,
			suggested_platform: "tiktok",
			detection_method: "manual",
			liked: true,
		},
		{
			start_sec: body.start_sec,
			end_sec: body.end_sec,
			text: `${cardWords
				.slice(hookAt.i0, hookAt.i1)
				.map((w) => w.text)
				.join(" ")} … ${body.text}`,
			word_count: hookAt.i1 - hookAt.i0 + body.word_count,
			score: 0.78,
			title: "Question and answer on pricing",
			reason: "Built from a question and its answer.",
			hook_quality: 7,
			completeness: 8,
			engagement: 7.8,
			suggested_platform: "tiktok",
			detection_method: "llm",
			madeFrom: "cards",
			spans: [
				{ startSec: hookAt.t0, endSec: hookAt.t1 },
				{ startSec: body.start_sec, endSec: body.end_sec },
			],
			slots: [
				{ role: "hook", chosen: 0, options: [{ startSec: hookAt.t0, endSec: hookAt.t1, text: "the question" }] },
				{
					role: "body",
					chosen: 1,
					options: [
						{ startSec: body.start_sec, endSec: body.end_sec, text: "the answer" },
						{ startSec: 41.2, endSec: 63.9, text: "The same point in another episode.", why: "Says the same about pricing", ...OTHER },
					],
				},
			],
		},
		llm(at(0.85), 5, "Two takes on launch day", {
			spans: [
				{ startSec: twoTakes.start_sec, endSec: twoTakes.end_sec },
				{ startSec: 12, endSec: 30.5, provider: OTHER.provider, providerFileId: OTHER.fileId },
			],
		}),
	];

	// ── Links between ideas: two a build made, one a person pinned, one hidden, one to another file ──
	const between = (a: Row, b: Row, kind: string, extra: Row): Row => ({
		id: uuidOf(next),
		a_provider: ADDRESS.provider,
		a_file_id: ADDRESS.fileId,
		a_t0_ms: R.ms(a.start_sec),
		a_t1_ms: R.ms(a.end_sec),
		a_title: a.title,
		a_text: null,
		b_provider: ADDRESS.provider,
		b_file_id: ADDRESS.fileId,
		b_t0_ms: R.ms(b.start_sec),
		b_t1_ms: R.ms(b.end_sec),
		b_title: b.title,
		b_text: null,
		kind,
		created_at: NOW,
		origin: "auto",
		owner_id: "",
		basis: "idea",
		...extra,
	});
	links.push(between(ideas[0], ideas[1], "question_answer", { strength: 0.74, why: "The second answers what the first asks." }));
	links.push(between(ideas[2], ideas[4], "same_point", { strength: 0.61, why: "Both say short videos drove growth." }));
	links.push(between(ideas[1], ideas[3], "claim_proof", { strength: 1, why: "Pinned.", origin: "manual", owner_id: "user_2f9" }));
	links.push(between(ideas[0], ideas[4], "topic", { strength: 0.3, why: "Not related.", origin: "hidden", owner_id: "user_2f9" }));
	links.push({ ...between(ideas[0], ideas[2], "entity", { strength: 0.55, why: "Both name Acme." }), b_provider: OTHER.provider, b_file_id: OTHER.fileId });

	return {
		transcript,
		cardWords,
		turns,
		turnTuples,
		speakers,
		moments,
		textRegions,
		objectTags,
		entityTags,
		faces,
		appearance,
		facePeople,
		appearancePeople,
		index,
		overview,
		tabCards: built.cards,
		cards,
		cardSignposts,
		cardBuild,
		links,
		ideas,
	};
}

const as = <T>(rows: readonly Row[]): T[] => rows as unknown as T[];

function rowsOf(fx: Fixture, mix: <T>(list: readonly T[]) => T[] = (list) => [...list]): R.FileRows {
	return {
		facts: {
			index: fx.index as R.VisionIndexIn,
			transcript: fx.transcript,
			cardBuild: fx.cardBuild as R.CardBuildIn,
			ideas: { status: "done", updated_at: NOW },
		},
		transcript: fx.transcript,
		turns: as<R.TurnIn>(mix(fx.turns)),
		vision: {
			moments: as<R.MomentIn>(mix(fx.moments)),
			textRegions: as<R.TextRegionIn>(mix(fx.textRegions)),
			objectTags: as<R.ObjectTagIn>(mix(fx.objectTags)),
			entityTags: as<R.EntityTagIn>(mix(fx.entityTags)),
			faces: as<R.FaceIn>(mix(fx.faces)),
			appearance: as<R.AppearanceIn>(mix(fx.appearance)),
		},
		people: {
			voices: as<R.VoiceIn>(mix(fx.speakers)),
			facePeople: as<R.ClusterIn>(mix(fx.facePeople)),
			appearancePeople: as<R.ClusterIn>(mix(fx.appearancePeople)),
		},
		cards: {
			cards: as<R.CardIn>(mix(fx.cards)),
			signposts: as<R.CardSignpostIn>(mix(fx.cardSignposts)),
			build: fx.cardBuild as R.CardBuildIn,
		},
		links: as<R.LinkIn>(mix(fx.links)),
		ideas: mix(fx.ideas),
	};
}

const OPTS: R.FileBuildOptions = {
	address: ADDRESS,
	durationMs: R.ms(DURATION_SEC),
	speakersModel: SPEAKERS_MODEL,
	voicesWithVector: new Set([0, 1]),
};

let built: Promise<{ fx: Fixture; file: R.RecordFile; records: R.SourceRecord[] }> | null = null;
function fixture() {
	built ??= (async () => {
		const fx = await makeFixture();
		const file = await R.recordFile(CANONICAL);
		return { fx, file, records: R.buildFileRecords(file, rowsOf(fx), OPTS) };
	})();
	return built;
}

function ofKind<K extends R.RecordKind>(records: readonly R.SourceRecord[], kind: K): Array<R.RecordOf<K>> {
	return records.filter((r): r is R.RecordOf<K> => r.kind === kind);
}

/** The fields of a row a record keeps, in one order, nulls and empty strings left out (as the builders leave them out). */
function project(row: Row, keys: readonly string[]): string {
	const out: Row = {};
	for (const k of keys) {
		const v = row[k];
		if (v === undefined || v === null || v === "") continue;
		out[k] = v;
	}
	return JSON.stringify(out);
}

function sameRows(got: readonly Row[], want: readonly Row[], keys: readonly string[], what: string): void {
	const a = got.map((r) => project(r, keys)).sort();
	const b = want.map((r) => project(r, keys)).sort();
	assert.equal(a.length, b.length, `${what}: ${a.length} rows back, ${b.length} given`);
	assert.deepEqual(a, b, what);
}

// ─── ids ───────────────────────────────────────────────────────────────────

test("ids: at most 64 bytes, unique across one file's records, each starting with the file key", async () => {
	const { file, records } = await fixture();
	assert.ok(records.length > 2000, `${records.length} records`);
	const seen = new Set<string>();
	for (const r of records) {
		assert.ok(R.idBytes(r.id) <= R.ID_MAX_BYTES, r.id);
		assert.ok(r.id.startsWith(`${file.key}:`), r.id);
		assert.ok(!seen.has(r.id), `built twice: ${r.id}`);
		seen.add(r.id);
	}
	const widest = records.reduce((a, r) => (R.idBytes(r.id) > R.idBytes(a.id) ? r : a));
	// A card is the widest: key, code, two times and a label tag. Times up to 27 hours keep it at 53 bytes.
	assert.equal(widest.kind, "card");
	assert.ok(R.idBytes(widest.id) <= 53, widest.id);
	assert.equal(R.idBytes(R.recordId(file.key, R.KIND_CODES.card.appearance, [99_999_999, 99_999_999], R.tagOf("x"))), 53);
	assert.throws(() => R.recordId(file.key, "x".repeat(50), [1]), R.RecordShapeError);
});

test("the same rows in any order build the same records", async () => {
	const { fx, file, records } = await fixture();
	const next = random(99);
	const again = R.buildFileRecords(
		file,
		rowsOf(fx, (list) => shuffled(list, next)),
		OPTS,
	);
	const byId = (list: readonly R.SourceRecord[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	assert.deepEqual(byId(again), byId(records));
});

test("two cards on one range get different ids; one card saved twice is one record", async () => {
	const { records } = await fixture();
	const cards = ofKind(records, "card");
	const byRange = new Map<string, R.CardRecord[]>();
	for (const c of cards) byRange.set(`${c.t0_ms}-${c.t1_ms}`, [...(byRange.get(`${c.t0_ms}-${c.t1_ms}`) ?? []), c]);
	const shared = [...byRange.values()].filter((list) => list.length > 1);
	assert.ok(shared.length > 0, "the realistic file has cards that share a range");
	for (const list of shared) assert.equal(new Set(list.map((c) => c.id)).size, list.length);

	const file = await R.recordFile(CANONICAL);
	const made = R.cardsFromRows(file, {
		cards: [
			{ id: "c1", kind: "appearance", t0_ms: 60_000, t1_ms: 90_000, label: "Chair", labelled: false },
			{ id: "c2", kind: "appearance", t0_ms: 60_000, t1_ms: 90_000, label: "Microphone", labelled: false },
			{ id: "c3", kind: "scene", t0_ms: 60_000, t1_ms: 90_000, label: "", text: "Two people at a table", labelled: false },
			{ id: "c4", kind: "speech", t0_ms: 60_000, t1_ms: 90_000, label: "", text: "We started with a waiting list.", labelled: false },
			{ id: "c5", kind: "appearance", t0_ms: 60_000, t1_ms: 90_000, label: "Chair", labelled: true, summary: "A chair by the table" },
		],
	});
	assert.equal(made.length, 4);
	assert.equal(new Set(made.map((c) => c.id)).size, 4);
	const chair = made.filter((c) => c.label === "Chair");
	assert.equal(chair.length, 1);
	assert.equal(chair[0].labelled, true, "the labelled copy is kept");
	assert.deepEqual(made.map((c) => c.short_id).sort(), ["a1", "a2", "s1", "v1"]);
});

test("a file's key is storeFileKey's hash of the canonical id under its own prefix, never an address's", async () => {
	const key = await R.canonicalFileKey(CANONICAL);
	assert.match(key, /^[0-9a-f]{20}$/);
	assert.equal(key, await storeFileKey("canonical", CANONICAL));
	assert.notEqual(key, await storeFileKey(ADDRESS.provider, ADDRESS.fileId));
	assert.notEqual(key, await storeFileKey(ADDRESS.provider, CANONICAL));
	assert.notEqual(key, await R.canonicalFileKey(`${CANONICAL}0`));
	await assert.rejects(R.canonicalFileKey("  "), R.RecordShapeError);
});

test("a split file's part builds in whole-file time, and the overlap names the same records", async () => {
	const file = await R.recordFile(CANONICAL);
	// Part 2 starts 1,200 s into the whole file and overlaps part 1 (DEFAULT_PART_OVERLAP_SEC).
	const offsetMs = 1_200_000;
	const caption = { model: CAPTION_MODEL, kind: "caption", caption: "Both speakers lean over a laptop" };
	const one = R.framesFromRows(file, { moments: [{ t_sec: 1230, ...caption }] });
	const two = R.framesFromRows(file, { moments: [{ t_sec: 30, ...caption }] }, { offsetMs });
	assert.equal(two[0].t0_ms, 1_230_000);
	assert.equal(two[0].id, one[0].id);
	assert.equal(R.rowsFromFrames(two, { offsetMs }).moments[0].t_sec, 30);

	const words = [
		{ text: "Same", start: 30.5, end: 30.8 },
		{ text: "words.", start: 30.9, end: 31.3 },
	];
	const seg = R.segmentsFromTranscript(file, { words }, [{ voice: 1, start_sec: 30, end_sec: 32 }], { offsetMs });
	assert.deepEqual(seg[0].words[0], [1_230_500, 1_230_800, "Same"]);
	assert.deepEqual(R.transcriptFromSegments(seg, { offsetMs }).words[1], { text: "words.", start: 30.9, end: 31.3 });
	const voice = R.personsFromPeople(file, { voices: [{ voice: 1, seconds: 2 }], turns: [{ voice: 1, start_sec: 30, end_sec: 32 }] }, { offsetMs });
	assert.deepEqual(voice[0].ranges, [[1_230_000, 1_232_000]]);
	assert.throws(() => R.framesFromRows(file, { moments: [{ t_sec: 1, ...caption }] }, { offsetMs: 1.5 }), R.RecordShapeError);
});

// ─── segments ──────────────────────────────────────────────────────────────

test("segments keep every kept word's timing and text exactly, in order", async () => {
	const { fx, file, records } = await fixture();
	const segments = ofKind(records, "segment");
	const kept = R.keptWords(fx.transcript.words);
	const flat = segments.flatMap((s) => s.words);
	assert.equal(flat.length, kept.length);
	assert.equal(kept.length, fx.transcript.words.length - 2, "the two deleted words are left out, the `word` one kept");
	flat.forEach(([start, end, text], i) => {
		assert.equal(text, kept[i].text);
		assert.equal(start, Math.round(kept[i].start * 1000));
		assert.equal(end, Math.round(kept[i].end * 1000));
	});
	const back = R.transcriptFromSegments(segments);
	assert.deepEqual(
		back.words,
		kept.map((w) => ({ text: w.text, start: w.start, end: w.end })),
	);
	assert.equal(back.model, WHISPER);
	assert.equal(back.language, "en");
	for (const s of segments) {
		const raw = fx.transcript.words.slice(s.w0, s.w1).filter((w) => w.deleted !== true);
		assert.equal(raw.length, s.words.length, "w0 and w1 index the stored words, deleted ones counted");
		assert.equal(s.rules, R.SEGMENT_RULES);
		assert.equal(s.stamp, `${kept.length}:${R.ms(kept[kept.length - 1].end)}`);
		assert.deepEqual(s.keys, s.voice === undefined ? [] : [`person:voice:${file.key}:${s.voice}`]);
	}
	assert.ok(!JSON.stringify(segments).includes(ADDRESS.fileId), "no segment names the address");
});

test("segments close where cards close sentences and take the same voices; a run-on is cut to 30 s", async () => {
	const { fx, records } = await fixture();
	const sentences = sentencesOf(fx.cardWords, fx.turnTuples);
	const segs = R.segmentSentences(R.keptWords(fx.transcript.words), as<R.TurnIn>(fx.turns));
	let k = 0;
	let cut = 0;
	for (const s of sentences) {
		if (s.t1 - s.t0 <= R.SEGMENT_MAX_SEC) {
			const g = segs[k++];
			assert.deepEqual([g.a, g.b, g.t0, g.t1, g.question, g.voice], [s.i0, s.i1, s.t0, s.t1, s.question, s.voice]);
			continue;
		}
		cut++;
		const parts = [];
		while (k < segs.length && segs[k].b <= s.i1) parts.push(segs[k++]);
		assert.ok(parts.length >= 2);
		assert.equal(parts[0].a, s.i0);
		assert.equal(parts[parts.length - 1].b, s.i1);
		for (const p of parts) assert.ok(p.t1 - p.t0 <= R.SEGMENT_MAX_SEC);
	}
	assert.equal(k, segs.length);
	assert.equal(cut, 1, "the one run-on sentence is cut");
	assert.equal(ofKind(records, "segment").length, segs.length);
	// The host's "Right." inside the guest's answer stays the guest's, as cards read it.
	const right = sentences.find((s) => fx.cardWords[s.i0].text === "Right.");
	assert.equal(right?.voice, 1);
	const rightSeg = ofKind(records, "segment").find((s) => s.text === "Right.");
	assert.equal(rightSeg?.voice, 1);
});

test("a transcript with no speech makes no segments", async () => {
	const file = await R.recordFile(CANONICAL);
	assert.deepEqual(R.segmentsFromTranscript(file, { noSpeech: true, words: [] }), []);
	// A stock hallucination saved before the guard: cards read it as no words, and so do segments.
	const stale = { words: [{ text: "You", start: 0, end: 0.4 }], text: "You", duration_sec: 40 };
	assert.deepEqual(R.segmentsFromTranscript(file, stale), []);
	const record = R.fileRecordOf(file, { transcript: stale, durationMs: 40_000 });
	assert.equal(record.no_speech, true);
	assert.equal(record.passes.transcript?.status, "skipped");
	assert.equal(record.passes.transcript?.count, 0);
});

// ─── frames ────────────────────────────────────────────────────────────────

test("a frame gathers every row at its still; a reader at any time gets the frames that cover it", async () => {
	const { fx, file, records } = await fixture();
	const frames = ofKind(records, "frame");
	const times = new Set([fx.moments, fx.textRegions, fx.objectTags, fx.entityTags, fx.faces, fx.appearance].flat().map((r) => Number(r.t_sec)));
	assert.equal(frames.length, times.size, "one frame per still time on either grid");
	const at = (sec: number) => frames.find((f) => f.t0_ms === sec * 1000) as R.FrameRecord;

	// 60 s is on both grids: the index's faces, looks, objects and named person; both picture models' captions, the scene and the logo.
	// Two picture models at one still are two entries, the better one first.
	const f60 = at(60);
	assert.deepEqual(
		f60.seen.map((s) => [s.model, s.kind]),
		[
			[CAPTION_MODEL, "caption"],
			[CAPTION_MODEL, "scene"],
			[SMALL_CAPTION_MODEL, "caption"],
		],
	);
	assert.equal(f60.faces.length, 2);
	assert.deepEqual(f60.faces.map((f) => f.voice).sort(), [0, 1]);
	const faceIds = new Set(fx.faces.filter((r) => r.t_sec === 60).map((r) => r.id));
	assert.ok(f60.faces.every((f) => f.ref && faceIds.has(f.ref) && f.model === FACE_MODEL));
	assert.equal(f60.looks.length, 2);
	assert.deepEqual(f60.objects.map((o) => o.label).sort(), ["chair", "microphone", "person", "person"]);
	assert.deepEqual(
		f60.named.map((n) => [n.kind, n.label, n.source]),
		[
			["logo", "Acme", "vlm"],
			["person", "Jane Doe", "index"],
		],
	);
	assert.deepEqual(f60.labels.sort(), ["acme", "chair", "jane doe", "microphone", "person"]);
	assert.deepEqual(f60.keys, [`person:voice:${file.key}:0`, `person:voice:${file.key}:1`]);
	assert.equal(f60.model, CAPTION_MODEL);
	assert.match(f60.text, /Acme/);

	// After the first two minutes only the 8B model described; a captions-only still reaches the next still.
	assert.deepEqual(
		at(180).seen.map((s) => [s.model, s.kind]),
		[
			[CAPTION_MODEL, "caption"],
			[CAPTION_MODEL, "scene"],
		],
	);
	assert.deepEqual([at(3).t0_ms, at(3).t1_ms, at(3).faces.length], [3000, 4000, 0]);

	// At 20.5 s the filter finds the frames of 0 s (the logo bug and the minute's scene), 10 s (the lower
	// third) and 20 s; of the first two only those spans stand then, of the last everything.
	const T = 20_500;
	const cover = frames.filter((f) => f.t0_ms <= T && T < f.t1_ms);
	assert.deepEqual(
		cover.map((f) => f.t0_ms),
		[0, 10_000, 20_000],
	);
	const parts = cover.map((f) => R.framePartsAt(f, T));
	assert.deepEqual(
		parts.flatMap((p) => p.lines.map((l) => l.text)),
		["ACME PODCAST", "JANE DOE | FOUNDER, ACME"],
	);
	assert.deepEqual(
		parts.map((p) => [p.faces.length, p.looks.length, p.objects.length, p.seen.map((x) => x.kind).join()]),
		[
			[0, 0, 0, "scene"],
			[0, 0, 0, ""],
			[2, 2, 4, ""],
		],
	);
	assert.deepEqual([at(10).until_ms, at(10).t1_ms], [12_000, 30_000]);
	assert.match(at(10).screen, /JANE DOE/);
	// A caption saved over two stills stands until its end; one without an end until the next still.
	const spanned = frames.find((f) => f.seen.some((s) => s.kind === "caption" && s.end_ms !== undefined && s.end_ms > f.until_ms)) as R.FrameRecord;
	const end = spanned.seen.find((s) => s.kind === "caption" && s.end_ms !== undefined)?.end_ms as number;
	assert.equal(R.framePartsAt(spanned, end - 1).seen.filter((s) => s.kind === "caption").length, 1);
	assert.equal(R.framePartsAt(spanned, end).seen.length, 0);
	// A line read from a smaller still keeps its size; a describe's line has neither box nor size.
	assert.deepEqual(at(900).lines.find((l) => l.text === "EPISODE 12")?.size, [640, 360]);
	assert.deepEqual(at(12).lines.find((l) => l.source === "vlm"), { source: "vlm", score: 0, text: "Jane Doe, Founder of Acme" });
});

test("frames give back the vision rows they were built from", async () => {
	const { fx, records } = await fixture();
	const back = R.rowsFromFrames(ofKind(records, "frame"));
	sameRows(back.moments, fx.moments, ["t_sec", "kind", "t_end_sec", "model", "caption", "setting", "action", "mood", "camera", "structured", "still_url"], "moments");
	sameRows(back.textRegions, fx.textRegions, ["t_sec", "score", "source", "t_end_sec", "box", "frame_width", "frame_height", "text", "text_score"], "text regions");
	sameRows(back.objectTags, fx.objectTags, ["t_sec", "label", "score", "box"], "object tags");
	sameRows(back.entityTags, fx.entityTags, ["t_sec", "kind", "label", "score", "source", "box"], "entity tags");
	sameRows(back.faces, fx.faces, ["t_sec", "box", "id", "model", "speaker"], "faces");
	sameRows(back.appearance, fx.appearance, ["t_sec", "box", "id", "model"], "appearance");
});

test("a tab's rows build the same records as the database's", async () => {
	const { fx, file, records } = await fixture();
	const window = (rows: Row[]) => rows.filter((r) => Number(r.t_sec) < 120);
	const camel = (r: Row): Row => {
		const out: Row = {};
		for (const [k, v] of Object.entries(r)) out[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
		return out;
	};
	const db = R.framesFromRows(file, {
		moments: as<R.MomentIn>(window(fx.moments)),
		textRegions: as<R.TextRegionIn>(window(fx.textRegions)),
		faces: as<R.FaceIn>(window(fx.faces)),
	});
	const tab = R.framesFromRows(file, {
		moments: as<R.MomentIn>(window(fx.moments).map(camel)),
		textRegions: as<R.TextRegionIn>(window(fx.textRegions).map(camel)),
		faces: as<R.FaceIn>(window(fx.faces).map(camel)),
	});
	assert.deepEqual(tab, db);
	// The cards a tab keeps (seconds, signposts in the order they were added) are the saved cards' records.
	const fromTab = R.cardsFromRows(file, {
		cards: fx.tabCards,
		build: fx.cardBuild as R.CardBuildIn,
		words: fx.transcript.words,
		turns: as<R.TurnIn>(fx.turns),
		language: "en",
	});
	assert.deepEqual(fromTab, ofKind(records, "card"));
});

// ─── people ────────────────────────────────────────────────────────────────

test("people give back source_speakers and source_speaker_turns; clusters point at their store records", async () => {
	const { fx, file, records } = await fixture();
	const persons = ofKind(records, "person");
	const back = R.voiceRowsFromPersons(persons);
	sameRows(back.voices, fx.speakers, ["voice", "seconds", "clips", "votes", "model"], "voices");
	sameRows(back.turns, fx.turns, ["voice", "start_sec", "end_sec"], "turns");
	assert.deepEqual(
		persons.map((p) => [p.source, p.n, p.label]),
		[
			["voice", 0, "Speaker 1"],
			["voice", 1, "Speaker 2"],
			["face", 0, "Face 1"],
			["face", 1, "Face 2"],
			["face", 2, "Face 3"],
			["appearance", 0, "Figure 1"],
			["appearance", 1, "Figure 2"],
			["appearance", 2, "Figure 3"],
		],
	);
	const thumbs = voiceFaces(fx.faces.map((r) => ({ tSec: Number(r.t_sec), box: r.box as DetailBox, speaker: r.speaker as number | null })));
	for (const p of persons.filter((x) => x.source === "voice")) {
		assert.equal(p.key, `voice:${file.key}:${p.n}`);
		assert.equal(p.vector, `${file.key}:s:${p.n}`);
		assert.equal(p.model, SPEAKERS_MODEL);
		const [, tSec, x, y, w, h] = thumbs.find(([v]) => v === p.n) ?? [];
		assert.deepEqual(p.thumb, [R.ms(tSec), x, y, w, h]);
		assert.equal(p.t0_ms, p.ranges?.[0][0]);
	}
	const third = persons.find((p) => p.source === "face" && p.n === 2);
	assert.deepEqual([third?.t0_ms, third?.vector, third?.count, third?.model], [600_000, `${file.key}:p:2`, 20, FACE_MODEL]);
});

// ─── cards, signposts, links ───────────────────────────────────────────────

test("cards give back the saved cards; signposts gather them; a voice key names the file key, never the address", async () => {
	const { fx, file, records } = await fixture();
	const cards = ofKind(records, "card");
	assert.equal(cards.length, fx.cards.length, "a real build saves no card twice");
	const postsOf = new Map<unknown, Row[]>();
	for (const s of fx.cardSignposts) postsOf.set(s.card_id, [...(postsOf.get(s.card_id) ?? []), s]);
	const want = fx.cards.map((row) => ({
		kind: row.kind,
		t0: Number(row.t0_ms) / 1000,
		t1: Number(row.t1_ms) / 1000,
		...(row.speaker == null ? {} : { speaker: row.speaker }),
		...(row.label ? { label: row.label } : {}),
		...(row.text ? { text: row.text } : {}),
		...(row.summary ? { summary: row.summary } : {}),
		...(row.role ? { role: row.role } : {}),
		labelled: row.labelled,
		signposts: (postsOf.get(row.id) ?? []).map((s) => ({ kind: s.kind, key: s.key, label: s.label })),
	}));
	const order = (list: ReadonlyArray<{ kind: unknown; t0: number; t1: number; label?: unknown; signposts: ReadonlyArray<{ kind: unknown; key: unknown }> }>) =>
		list
			.map((c) => ({ ...c, signposts: [...c.signposts].sort((a, b) => (`${a.kind}:${a.key}` < `${b.kind}:${b.key}` ? -1 : 1)) }))
			.sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1 || String(a.kind).localeCompare(String(b.kind)) || String(a.label ?? "").localeCompare(String(b.label ?? "")));
	assert.deepEqual(order(R.cardsFromRecords(cards, { address: ADDRESS })), order(want));

	for (const kind of ["speech", "scene", "appearance", "text"] as const) {
		const mine = cards.filter((c) => c.card_kind === kind);
		assert.deepEqual(
			mine.map((c) => c.short_id),
			mine.map((_, i) => `${R.CARD_LETTERS[kind]}${i + 1}`),
		);
	}
	const stamp = `${fx.cardBuild.transcript_stamp}|${fx.cardBuild.vision_stamp}`;
	const kept = R.keptWords(fx.transcript.words);
	const starts = new Set(kept.map((w) => R.ms(w.start)));
	const ends = new Set(kept.map((w) => R.ms(w.end)));
	for (const c of cards) {
		assert.equal(c.rules, `cards-${CARD_RULES}`);
		assert.equal(c.stamp, stamp);
		assert.deepEqual(
			c.keys,
			c.posts.map((p) => `${p.kind}:${p.key}`),
		);
		if (c.card_kind === "speech") {
			assert.ok(c.ready.startsWith("Said: "));
			assert.ok(starts.has(c.in_ms) && ends.has(c.out_ms), `${c.short_id} edges on words`);
			assert.ok(c.features && Object.values(c.features).every((v) => v >= 0 && v <= 1));
			assert.equal(c.language, "en");
		}
		if (c.card_kind === "scene") assert.ok(c.ready.startsWith("Seen: "));
	}
	assert.ok(cards.some((c) => c.card_kind === "speech" && /\nIn frame: /.test(c.ready)));
	assert.ok(!JSON.stringify(cards).includes(ADDRESS.fileId));
	assert.ok(cards.some((c) => c.keys.includes(`person:voice:${file.key}:1`)));

	const signposts = ofKind(records, "signpost");
	const keys = new Set(cards.flatMap((c) => c.keys));
	assert.deepEqual(new Set(signposts.flatMap((s) => s.keys)), keys);
	for (const s of signposts) {
		const under = cards.filter((c) => c.keys.includes(s.keys[0]));
		assert.deepEqual(
			s.cards,
			under.map((c) => c.short_id),
		);
		assert.equal(s.t0_ms, Math.min(...under.map((c) => c.t0_ms)));
	}
});

test("links: only build-made links inside the file become records, and give back their rows", async () => {
	const { fx, records } = await fixture();
	const links = ofKind(records, "link");
	// Texts come back as saved (link shape 2): rowOfLink's 240-character cut can leave a space at the end, and it stays.
	const inside = fx.links.filter((l) => l.origin === "auto" && l.b_provider === ADDRESS.provider && l.b_file_id === ADDRESS.fileId);
	assert.ok(inside.some((l) => /\s$/.test(String(l.b_text))), "the fixture holds a text cut before a space");
	assert.equal(links.length, inside.length);
	assert.ok(links.length >= 3);
	const keys = ["a_provider", "a_file_id", "a_t0_ms", "a_t1_ms", "a_title", "a_text", "b_provider", "b_file_id", "b_t0_ms", "b_t1_ms", "b_title", "b_text", "kind", "strength", "why", "origin", "basis"];
	sameRows(R.linkRowsFromRecords(links, ADDRESS), inside, keys, "links");
	assert.ok(links.every((l) => !l.cut), "no link a build writes is past LINK_LIMITS");
	for (const l of links) {
		assert.equal(l.confidence, l.strength);
		assert.equal(l.rules, l.basis === "card" ? `cards-${CARD_RULES}` : undefined);
	}
	assert.ok(!JSON.stringify(links).includes(OTHER.fileId));
	assert.ok(!links.some((l) => l.why === "Pinned." || l.why === "Not related."));
});

// ─── ideas ─────────────────────────────────────────────────────────────────

test("ideas: a person's work stays off the records and comes back by time; other files' stretches are left out", async () => {
	const { fx, records } = await fixture();
	const ideas = ofKind(records, "idea");
	assert.equal(ideas.length, fx.ideas.length - 1, "the idea a person added is theirs");
	const strip = (idea: Row): Row => {
		const { liked: _liked, editedWords: _edited, ...rest } = idea;
		const own = (x: Row) => !x.provider && !x.providerFileId && !x.fileId;
		if (Array.isArray(rest.spans)) rest.spans = (rest.spans as Row[]).filter(own);
		if (Array.isArray(rest.slots)) {
			rest.slots = (rest.slots as Row[]).map((slot) => {
				const options = (slot.options as Row[]).filter(own);
				return { ...slot, options, chosen: own((slot.options as Row[])[Number(slot.chosen)]) ? Number(slot.chosen) : 0 };
			});
		}
		return rest;
	};
	const want = fx.ideas
		.filter((i) => i.detection_method !== "manual")
		.map(strip)
		.sort((a, b) => Number(a.start_sec) - Number(b.start_sec) || Number(a.end_sec) - Number(b.end_sec));
	assert.deepEqual(R.ideasFromRecords(ideas), want);

	const byTitle = (title: string) => ideas.find((i) => i.title === title) as R.IdeaRecord;
	assert.equal(byTitle("The hardest month").edited, true);
	assert.equal(byTitle("Put the price on the page").edited, undefined);
	const joined = byTitle("Question and answer on pricing");
	assert.deepEqual([joined.made_from, joined.dropped, joined.slots?.[1].options.length, joined.slots?.[1].chosen], ["cards", 1, 1, 0]);
	assert.deepEqual([byTitle("Two takes on launch day").dropped, byTitle("Two takes on launch day").spans?.length], [1, 1]);
	assert.equal(byTitle("Sentence-break clip").method, "heuristic");
	assert.ok(!JSON.stringify(ideas).includes(OTHER.fileId));
	assert.ok(!JSON.stringify(ideas).includes("liked"));

	const work = R.ideaUserWork(fx.ideas);
	assert.deepEqual(
		work.map((w) => [w.title, w.manual ?? false, w.liked ?? null, w.edited ?? false]),
		[
			["Put the price on the page", false, true, false],
			["The hardest month", false, null, true],
			["My favourite bit", true, true, false],
		],
	);
	const manual = fx.ideas.find((i) => i.detection_method === "manual") as Row;
	assert.deepEqual([work[2].t0_ms, work[2].t1_ms], [R.ms(manual.start_sec), R.ms(manual.end_sec)]);
});

// ─── chapters and the file record ──────────────────────────────────────────

test("chapters are the previewer's chapters; the file record counts what was built", async () => {
	const { fx, file, records } = await fixture();
	const chapters = ofKind(records, "chapter");
	const previewer = buildChapters(fx.overview.captions);
	assert.ok(chapters.length >= 3, `${chapters.length} chapters`);
	assert.deepEqual(
		chapters.map((c) => [c.t0_ms, c.t1_ms, c.text, c.n, c.ordinal]),
		previewer.map((c, i) => [R.ms(c.t0), Math.max(R.ms(c.t0), R.ms(c.t1)), c.title, c.captions, i + 1]),
	);
	assert.ok(chapters.every((c) => c.model === CAPTION_MODEL && c.rules === R.CHAPTER_RULES));

	const [fileRecord] = ofKind(records, "file");
	assert.equal(fileRecord.id, `${file.key}:f`);
	assert.deepEqual([fileRecord.t0_ms, fileRecord.t1_ms, fileRecord.language], [0, R.ms(DURATION_SEC), "en"]);
	for (const kind of R.RECORD_KINDS) {
		if (kind === "file") continue;
		assert.equal(fileRecord.counts[kind], ofKind(records, kind).length || undefined, kind);
	}
	const kept = R.keptWords(fx.transcript.words);
	assert.deepEqual(fileRecord.passes, {
		transcript: { status: "done", model: WHISPER, stamp: `${kept.length}:${R.ms(kept[kept.length - 1].end)}`, count: kept.length },
		index: { status: "done", model: FACE_MODEL, count: ofKind(records, "frame").length, at: NOW },
		captions: { status: "done", model: CAPTION_MODEL },
		speakers: { status: "done", model: SPEAKERS_MODEL, count: 2 },
		cards: {
			status: "done",
			rules: `cards-${CARD_RULES}`,
			stamp: `${fx.cardBuild.transcript_stamp}|${fx.cardBuild.vision_stamp}`,
			count: fx.cards.length,
			at: NOW,
		},
		ideas: { status: "done", count: ofKind(records, "idea").length, at: NOW },
	});
	assert.deepEqual(fileRecord.labels, fx.index.labels);
	assert.ok(fileRecord.text.startsWith(chapters[0].text));
});

// ─── store rows, validators, sizes ─────────────────────────────────────────

test("every record survives its store row", async () => {
	const { records } = await fixture();
	const attributes = new Set(["id", ...Object.keys(R.TEXT_SCHEMA)]);
	for (const r of records) {
		const row = JSON.parse(JSON.stringify(R.toStoreRow(r))) as Row;
		for (const key of Object.keys(row)) assert.ok(attributes.has(key), `${r.kind} row has ${key}`);
		assert.equal(typeof row.body, "string");
		assert.deepEqual(R.fromStoreRow(row), r);
	}
});

test("validators accept every built record and refuse bad ones", async () => {
	const { records } = await fixture();
	const all = R.checkRecords(records);
	assert.deepEqual(all.problems.slice(0, 5), []);
	assert.ok(all.ok);

	const one = <K extends R.RecordKind>(kind: K) => structuredClone(ofKind(records, kind)[0]);
	const seg = one("segment");
	const frame = one("frame");
	const card = one("card");
	const link = one("link");
	const joined = structuredClone(ofKind(records, "idea").find((i) => i.slots?.length) as R.IdeaRecord);
	const refuse = (record: unknown, pattern: RegExp) => {
		const problems = R.recordProblems(record);
		assert.ok(
			problems.some((p) => pattern.test(p)),
			`${pattern} not in ${JSON.stringify(problems)}`,
		);
	};
	refuse({ ...seg, id: `${seg.file}:${"x".repeat(60)}` }, /64 bytes/);
	refuse({ ...seg, t1_ms: seg.t0_ms - 1 }, /t1_ms is before t0_ms/);
	refuse({ ...seg, t0_ms: 12.5 }, /^t0_ms/);
	refuse({ ...frame, t0_ms: -1 }, /^t0_ms/);
	refuse({ ...card, shape: 1 }, /^shape/);
	refuse({ ...frame, shape: 1 }, /^shape/);
	refuse({ ...link, shape: R.RECORD_SHAPES.link + 1 }, /^shape/);
	refuse({ ...card, cut: false }, /^cut/);
	refuse({ ...card, posts: Array.from({ length: R.CARD_POSTS_MAX + 1 }, (_, i) => ({ kind: "topic", key: `topic ${i}`, label: `Topic ${i}` })) }, /^posts/);
	refuse({ ...link, why: "w".repeat(R.LINK_LIMITS.why + 1) }, /^why/);
	refuse({ ...link, b_text: "t".repeat(R.LINK_LIMITS.text + 1) }, /^b_text/);
	refuse({ ...card, kind: "clip" }, /unknown record kind/);
	refuse({ ...link, owner_id: "user_2f9" }, /owner_id/);
	refuse({ ...link, confidence: 1.5 }, /^confidence/);
	refuse({ ...seg, canonical: "" }, /^canonical/);
	refuse({ ...seg, file: "ADDRESSKEY" }, /20-hex/);
	refuse({ ...seg, id: seg.id.replace(seg.file, "0".repeat(20)) }, /does not start with its file key/);
	// Words out of order or past the segment's end are what real transcripts hold at chunk seams: kept.
	assert.deepEqual(R.recordProblems({ ...seg, words: [seg.words[1], seg.words[0], ...seg.words.slice(2)] }), []);
	assert.deepEqual(R.recordProblems({ ...seg, words: [...seg.words, [seg.t1_ms + 500, seg.t1_ms + 900, "extra"]] }), []);
	refuse({ ...seg, words: [[seg.t0_ms, seg.t0_ms + 10, "  "]] }, /a word has text/);
	refuse({ ...card, keys: [...card.keys, "topic:other"] }, /keys do not match/);
	refuse({ ...frame, labels: Array.from({ length: 49 }, (_, i) => `label ${i}`) }, /^labels/);
	refuse({ ...frame, labels: Array.from({ length: 40 }, (_, i) => `${"x".repeat(100)} ${i}`) }, /filterable value/);
	refuse({ ...joined, slots: [{ role: "hook", chosen: 3, options: [{ span: [joined.t0_ms, joined.t1_ms] }] }] }, /chooses an option/);
	refuse({ ...joined, spans: [[joined.t1_ms, joined.t0_ms]] }, /cannot end before it starts/);
	assert.ok(R.rowProblems({ id: "f:x", body: "a".repeat(R.STORE_LIMITS.valueBytes + 1) }).some((p) => /for a value/.test(p)));

	const twice = R.checkRecords([seg, seg]);
	assert.equal(twice.ok, false);
	assert.match(twice.problems[twice.problems.length - 1].problem, /named twice/);
	assert.throws(() => R.assertRecords([seg, { ...seg, id: `${seg.id}~2`, t1_ms: -5 }]), R.RecordShapeError);
	assert.throws(() => R.assertUniqueIds([seg, seg]), R.RecordShapeError);
});

test("a refused record is named by its field and the rule it broke, never by a value it holds", async () => {
	const { records } = await fixture();
	const one = <K extends R.RecordKind>(kind: K) => structuredClone(ofKind(records, kind)[0]);
	const seg = one("segment");
	const frame = one("frame");
	const link = one("link");
	const idea = structuredClone(ofKind(records, "idea").find((i) => !i.slots?.length) as R.IdeaRecord);
	const joined = structuredClone(ofKind(records, "idea").find((i) => i.slots?.length) as R.IdeaRecord);
	const SECRET = "the words nobody may read";
	const names = (record: unknown) => R.recordProblemNames(record);

	// What a real idea row can carry past the rules (see the plan's C7 notes): each by field and limit.
	const long = (n: number) => `${SECRET} `.repeat(Math.ceil(n / (SECRET.length + 1))).slice(0, n);
	const slots = structuredClone(joined.slots ?? []);
	slots[0].options[0].text = long(601);
	assert.deepEqual(names({ ...joined, slots }), ["slots.0.options.0.text: too_big (max 600)"]);
	assert.deepEqual(names({ ...idea, said: long(20_001) }), ["said: too_big (max 20000)"]);
	assert.deepEqual(names({ ...idea, platform: long(41) }), ["platform: too_big (max 40)"]);
	assert.deepEqual(names({ ...idea, platform: "" }), ["platform: too_small (min 1)"]);
	assert.deepEqual(names({ ...idea, hook: 11 }), ["hook: too_big (max 10)"]);
	assert.deepEqual(names({ ...idea, word_count: 12.5 }), ["word_count: invalid_type (expected int)"]);
	assert.deepEqual(names({ ...idea, words: [-1, 4] }), ["words.0: too_small (min 0)"]);
	// The words the old messages used are kept beside the names.
	assert.deepEqual(R.recordProblems({ ...idea, said: long(20_001) }).length, 1);

	// Other rules, by name.
	assert.deepEqual(names({ ...link, owner_id: SECRET }), ["link: unrecognized_keys (owner_id)"]);
	const extra = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`k${i}`, SECRET]));
	assert.deepEqual(names({ ...link, ...extra }), ["link: unrecognized_keys (k0, k1, k2, k3, k4 and 2 more)"]);
	assert.deepEqual(names({ ...seg, file: SECRET }), ["file: invalid_format (regex)"]);
	assert.deepEqual(names({ ...seg, words: [[seg.t0_ms, seg.t0_ms + 10, "  "]] }), ["words.0.2: a word has text"]);
	assert.deepEqual(names({ ...seg, words: [[seg.t0_ms + 10, seg.t0_ms, "word"]] }), ["words.0: a word ends before it starts"]);
	assert.match(R.recordProblems({ ...seg, words: [[seg.t0_ms + 10, seg.t0_ms, "word"]] })[0], /a word ends before it starts \(\d+\)/);
	assert.deepEqual(names({ ...joined, slots: [{ role: SECRET.slice(0, 30), chosen: 3, options: [{ span: [joined.t0_ms, joined.t1_ms] }] }] }), [
		"slots.0.chosen: an option the slot does not have",
	]);
	assert.deepEqual(names({ ...frame, labels: Array.from({ length: 40 }, (_, i) => `${"x".repeat(100)} ${i}`) }), [
		`labels: over the store's ${R.STORE_LIMITS.filterableValueBytes} bytes for a filterable value`,
	]);
	assert.deepEqual(names({ ...seg, kind: SECRET }), ["kind: unknown record kind"]);
	assert.deepEqual(names(seg), []);

	// A record whose every text field is too long is refused for each, and no name holds its text.
	const all = names({ ...joined, title: long(201), reason: long(601), said: long(20_001), platform: long(41), slots });
	assert.deepEqual(all, ["title: too_big (max 200)", "reason: too_big (max 600)", "said: too_big (max 20000)", "platform: too_big (max 40)", "slots.0.options.0.text: too_big (max 600)"]);
	for (const n of all) assert.ok(!n.includes("nobody"), n);

	// The check names each problem's kind; a refusal keeps the record id after its file key, the kind and the names.
	const twice = R.checkRecords([seg, seg]);
	assert.deepEqual(twice.problems.at(-1), { id: seg.id, kind: "segment", problem: "the id is named twice in one write", name: "id: named twice in one write" });
	const bad = [
		{ ...idea, said: long(20_001) },
		{ ...joined, slots },
		...Array.from({ length: 6 }, (_, i) => ({ ...idea, id: `${idea.id}~${i}`, platform: long(41), title: long(201), reason: long(601), word_count: 0.5, words: [-1, -1], hook: 11 })),
		seg,
	];
	const check = R.checkRecords(bad);
	assert.equal(new Set(check.problems.map((p) => p.id)).size, 8);
	const refusals = R.recordRefusals(check);
	assert.equal(refusals.length, R.REFUSALS_KEPT);
	assert.deepEqual(refusals[0], { id: idea.id.slice(idea.file.length + 1), kind: "idea", problems: ["said: too_big (max 20000)"] });
	assert.match(refusals[0].id, /^ix:\d+-\d+:[0-9a-f]{10}$/);
	assert.deepEqual(refusals[1].problems, ["slots.0.options.0.text: too_big (max 600)"]);
	assert.equal(refusals[2].problems.length, 5, "at most five names a record");
	assert.ok(refusals.every((r) => !r.id.startsWith(idea.file)));
	assert.ok(!JSON.stringify(refusals).includes("nobody"));
	assert.equal(R.refusalLine(refusals[0]), `idea ${refusals[0].id}: said: too_big (max 20000)`);
	assert.deepEqual(R.recordRefusals(check, 1).length, 1);
	assert.deepEqual(R.recordRefusals(R.checkRecords(records)), []);
});

test("builders keep a list filter inside the store's 4 KiB, so what they build is never refused", async () => {
	const file = await R.recordFile(CANONICAL);
	const bytes = (list: readonly string[]) => new TextEncoder().encode(JSON.stringify(list)).length;
	const long = (i: number) => `${"product name ".repeat(9)}${i}`;
	const [frame] = R.framesFromRows(file, { objectTags: Array.from({ length: 48 }, (_, i) => ({ t_sec: 5, label: long(i), score: 0.9 })) });
	assert.ok(frame.labels.length > 20 && frame.labels.length < 48, `${frame.labels.length} labels`);
	assert.ok(bytes(frame.labels) <= R.STORE_LIMITS.filterableValueBytes);
	assert.deepEqual(R.recordProblems(frame), []);
	const record = R.fileRecordOf(file, { durationMs: 60_000, index: { labels: Array.from({ length: 300 }, (_, i) => long(i)) } });
	assert.ok(bytes(record.labels) <= R.STORE_LIMITS.filterableValueBytes);
	assert.deepEqual(R.recordProblems(record), []);
	assert.deepEqual(R.fitList(["a", "b".repeat(10), "c"], 12), ["a", "c"]);
});

test("sizes: one realistic file's records against the store's limits", async () => {
	const { fx, records } = await fixture();
	const rows: string[] = [];
	let total = 0;
	let largest = { kind: "", bytes: 0, id: "" };
	for (const kind of R.RECORD_KINDS) {
		const list = ofKind(records, kind);
		const sizes = list.map((r) => R.rowBytes(r));
		const sum = sizes.reduce((a, b) => a + b, 0);
		const max = Math.max(...sizes);
		total += sum;
		const big = list[sizes.indexOf(max)];
		if (max > largest.bytes) largest = { kind, bytes: max, id: big.id };
		rows.push(`| ${kind} | ${list.length} | ${(sum / 1024).toFixed(1)} | ${Math.round(sum / list.length)} | ${max} |`);
		assert.ok(max < R.STORE_LIMITS.valueBytes, `${kind} row of ${max} bytes`);
	}
	const kept = R.keptWords(fx.transcript.words);
	const cardKinds = Object.entries(
		ofKind(records, "card").reduce<Record<string, number>>((n, c) => {
			n[c.card_kind] = (n[c.card_kind] ?? 0) + 1;
			return n;
		}, {}),
	)
		.map(([kind, n]) => `${n} ${kind}`)
		.join(", ");
	console.log(
		[
			`One 30-minute file: ${kept.length} words, ${fx.faces.length} faces, ${fx.objectTags.length} objects, ${fx.moments.length} moments, ${fx.textRegions.length} text rows, ${fx.cards.length} cards (${cardKinds}), ${fx.links.length} link rows, ${fx.ideas.length} ideas.`,
			"| kind | records | total KiB | mean bytes | max bytes |",
			"|---|---|---|---|---|",
			...rows,
			`| all | ${records.length} | ${(total / 1024).toFixed(1)} | ${Math.round(total / records.length)} | ${largest.bytes} (${largest.kind}) |`,
		].join("\n"),
	);
	assert.ok(total < R.STORE_LIMITS.recordBytes, "one file's records fit in one write request many times over");
});

// ─── namespaces and the rules the records copy ─────────────────────────────

test("the namespace plan: one text namespace, a reserved card namespace, the six existing ones as declared", () => {
	const byName = new Map(R.NAMESPACE_PLAN.map((n) => [n.name, n]));
	assert.equal(R.NAMESPACE_PLAN.length, 8);
	assert.deepEqual(byName.get(R.TEXT_NAMESPACE)?.kinds, R.RECORD_KINDS);
	assert.equal(byName.get(R.TEXT_NAMESPACE)?.vector, undefined, "a vector column would refuse records without one (D0)");
	assert.equal(byName.get(R.CARD_NAMESPACE)?.status, "reserved");
	assert.equal(byName.get(LOOK_NAMESPACE)?.vector?.dim, LOOK_DIM);
	assert.equal(LOOK_SCHEMA.look.type, `[${LOOK_DIM}]f16`);
	for (const kind of ["face", "appearance"] as const) {
		assert.equal(`[${byName.get(DETECTION_NAMESPACE[kind])?.vector?.dim}]f16`, detectionSchema(kind).v.type);
		assert.equal(`[${byName.get(PERSON_NAMESPACE[kind])?.vector?.dim}]f16`, personSchema(kind).v.type);
	}
	assert.equal(`[${byName.get(SPEAKER_NAMESPACE)?.vector?.dim}]f16`, speakerSchema().v.type);
	assert.equal(R.NAMESPACE_PLAN.filter((n) => n.status === "existing").length, 6);

	for (const [name, spec] of Object.entries(R.TEXT_SCHEMA) as Array<[string, { type: string; full_text_search?: boolean }]>) {
		if (spec.full_text_search) assert.equal(spec.type, "string", name);
	}
	for (const name of ["text", "screen", "body", "canonical", "stamp", "shape"]) assert.ok(!(R.TEXT_FILTERS as readonly string[]).includes(name), name);
	for (const name of ["file", "kind", "sub", "t0_ms", "t1_ms", "keys", "labels", "rules", "model", "language"]) assert.ok((R.TEXT_FILTERS as readonly string[]).includes(name), name);

	assert.equal(R.cardMeaningSchema(1024).meaning.type, "[1024]f16");
	assert.throws(() => R.cardMeaningSchema(0));
	assert.throws(() => R.cardMeaningSchema(1.5));
	const card = { id: "k:csp:1-2", file: "k", card_kind: "speech" as const, t0_ms: 1, t1_ms: 2 };
	assert.deepEqual(R.cardMeaningRow(card, [0.5, -0.5], "some-embedder"), { id: card.id, file: "k", sub: "speech", t0_ms: 1, t1_ms: 2, model: "some-embedder", meaning: [0.5, -0.5] });
	assert.throws(() => R.cardMeaningRow(card, [0.5], " "));
	assert.deepEqual(
		[R.STORE_LIMITS.idBytes, R.STORE_LIMITS.valueBytes, R.STORE_LIMITS.recordBytes, R.STORE_LIMITS.rowsPerQuery, R.STORE_LIMITS.queriesPerRequest],
		[64, 8 * 1024 * 1024, 64 * 1024 * 1024, 10_000, 16],
	);
	assert.ok(Object.values(R.STORE_DOCS).every((url) => url.startsWith("https://turbopuffer.com/docs/")));
});

test("rules the records copy stay equal to their sources", () => {
	const rank = /const MOMENT_MODEL_RANK: Record<string, number> = (\{[^}]*\});/.exec(read("lib/source/vision/moments.ts"))?.[1];
	assert.ok(rank);
	assert.deepEqual(JSON.parse(rank), { ...R.FRAME_MODEL_RANK });
	const chunk = read("lib/cards/chunk.ts");
	assert.equal(Number(/const SENTENCE_PAUSE_SEC = ([\d.]+);/.exec(chunk)?.[1]), R.SEGMENT_PAUSE_SEC);
	assert.equal(Number(/const INTERJECTION_SEC = ([\d.]+);/.exec(chunk)?.[1]), R.SEGMENT_INTERJECTION_SEC);
	// One build files a card under at most this many; carried topics and earlier builds' rows (kept by the upsert) add to them, so a record keeps up to CARD_POSTS_MAX and marks a card past it `cut`.
	const perBuild = Number(/card\.signposts\.length < (\d+)\)/.exec(read("lib/cards/types.ts"))?.[1]);
	assert.ok(perBuild > 0 && perBuild < R.CARD_POSTS_MAX, `addSignpost keeps ${perBuild}`);
	assert.ok(Number.isInteger(CARD_RULES) && CARD_RULES > 0);
	assert.equal(R.cardRulesOfStamp(`4210:1795320:${CARD_RULES}`), CARD_RULES);
	assert.equal(R.cardRulesOfStamp("4210:1795320"), null, "a tab's stamp carries no rules");
	assert.match(read("lib/source/store/rekey.ts"), /export const FILE_NAMESPACES = \[/);
});

test("the module reaches nothing server-only: its browser bundle pulls no Node module, Supabase, store client or file identity", async () => {
	const nodeOnly = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
	const reachedNode: string[] = [];
	const result = await build({
		entryPoints: [join(ROOT, "lib/source/store/records/index.ts")],
		bundle: true,
		write: false,
		platform: "browser",
		format: "esm",
		target: "es2022",
		alias: { "@": ROOT },
		metafile: true,
		logLevel: "silent",
		absWorkingDir: ROOT,
		plugins: [
			{
				name: "node-only",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (a) => {
						if (!nodeOnly.has(a.path)) return undefined;
						reachedNode.push(`${a.path} from ${relative(ROOT, a.importer)}`);
						return { path: a.path, external: true };
					});
				},
			},
		],
	});
	assert.deepEqual(reachedNode, []);
	const inputs = Object.keys(result.metafile.inputs);
	const denied = [
		/@supabase\//,
		/server-only/,
		/(^|\/)lib\/supabase\//,
		/(^|\/)lib\/source\/identity/,
		/(^|\/)lib\/source\/store\/(turbopuffer|look|people|rekey|forget)\.ts$/,
		/(^|\/)lib\/source\/vision\/(persist|moments|details|speakers|segments)\.ts$/,
		/(^|\/)lib\/cards\/store\.ts$/,
	];
	for (const input of inputs) for (const d of denied) assert.ok(!d.test(input), `${input} is reached`);
	const packages = new Set(inputs.filter((p) => p.includes("node_modules/")).map((p) => /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(p)?.[1]));
	assert.deepEqual([...packages], ["zod"]);
	const own = inputs.filter((p) => !p.includes("node_modules/")).sort();
	console.log(`The records module reaches ${own.length} repo files:\n${own.join("\n")}`);
});

test("an idea whose text is longer than a record keeps is cut and marked, not refused", async () => {
	const file = await R.recordFile(CANONICAL);
	const long = "word ".repeat(5000).trim();
	const idea = (text: string) => ({ start_sec: 10, end_sec: 40, title: "A point", reason: "Why", text, detection_method: "llm", score: 0.5 });
	const [cut] = R.ideasFromAnalysis(file, [idea(long)]);
	assert.equal(cut.said.length, 20_000);
	assert.equal(cut.cut, true);
	assert.deepEqual(R.recordProblems(cut), []);
	const [whole] = R.ideasFromAnalysis(file, [idea("a".repeat(20_000))]);
	assert.equal(whole.cut, undefined);
	assert.equal(whole.said.length, 20_000);
});
