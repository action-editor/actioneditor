/**
 * The records test's file (test/source-store-records.test.ts), shared with
 * the store tests and scripts/source-store-trial.ts: a seeded 30-minute talk
 * between two people, made of the rows the database keeps, cut into cards by
 * the real lib/cards/chunk.ts. Copied verbatim from that test, which keeps
 * its own copy unexported; test/source-store-interface.test.ts holds this
 * one to the record counts the plan measured on it (2,807 records).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCards, type CardWord, sentencesOf, type Turn } from "../../lib/cards/chunk";
import { addSignpost, type Card, signpost } from "../../lib/cards/types";
import type { ClipLink } from "../../lib/clip/links/types";
import { CARD_ROLES } from "../../lib/linking/registry";
import { storeFileKey } from "../../lib/source/store/look";
import * as R from "../../lib/source/store/records";
import { buildVisionOverview, type DetailBox, type DetailTag, type VisionOverview } from "../../lib/source/vision/details-shape";
import type { MomentKind } from "../../lib/source/vision/moments";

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

/** The second file's canonical id: the same rows under another file, for reads across files. */
export const OTHER_CANONICAL = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

/** The fixture's records for one canonical id (the fixture's own by default). */
export async function fixtureRecords(canonical: string = CANONICAL): Promise<{ file: R.RecordFile; records: R.SourceRecord[] }> {
	const { fx } = await fixture();
	const file = await R.recordFile(canonical);
	return { file, records: R.buildFileRecords(file, rowsOf(fx), OPTS) };
}

export { ADDRESS, CANONICAL, DURATION_SEC, type Fixture, fixture, makeFixture, OPTS, OTHER, random, rowsOf, shuffled };
