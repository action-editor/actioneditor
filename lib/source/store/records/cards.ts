/**
 * Cards, their signposts and the links between them, as records.
 *
 * A card record is self-contained: what a model needs to use the card
 * without opening anything else. Beside the row's fields it carries
 *   - a short id (kind letter and place: s12, v3, a2, t1, g4) to name it by;
 *   - the ready-to-read text: "Said", then what is seen, in frame and on
 *     screen in its time range, then what it is about (the recipe
 *     scripts/embedding-compare.ts --full measured, with signpost labels in
 *     place of keys);
 *   - clean in and out (details-shape.ts snapRangeToWords);
 *   - its features as a clip (clip-prescore.ts signals).
 *
 * The build stamp (source_card_builds.transcript_stamp,
 * `${words}:${lastMs}:${CARD_RULES}`) gives the rules version. A voice
 * signpost names its address today (`voice:<provider>:<fileId>:<n>`); on a
 * record it names the file's key (ids.ts recordVoiceKey).
 *
 * Shape 2: a card's label, text, summary and every signpost, and a link's
 * `why`, titles and texts, are kept as the rows hold them (lib/cards/store.ts
 * cardOfRow, loadCardLinks; lib/clip/links/store.ts linkOfRow give them back
 * so), so the readers answer from records exactly (lib/source/store/readers.ts).
 * Where a guard cuts (more than CARD_POSTS_MAX signposts, a link value past
 * LINK_LIMITS) the record says so with `cut`, and a reader reads rows.
 */

import { edgeSignal, lengthSignal, openingSignal, type PrescorePick, paceSignal, speakerSignal, visionSignal } from "@/lib/clip/prescore";
import { CARD_KINDS, CARD_ROLES, type CardKind, type CardRole, LINK_KINDS, type LinkKind, LINKS, SIGNPOST_KINDS, type SignpostKind } from "@/lib/linking/registry";
import { snapRangeToWords } from "@/lib/source/vision/details-shape";
import { assertUniqueIds, KIND_CODES, ms, recordId, recordVoiceKey, tagOf, voiceKeyAt } from "./ids";
import { type BuildOptions, baseOf, clean, cmpStr, fitList, numAt, offsetOf, type RecordFile, round3, strAt, type TurnIn, withSome } from "./input";
import { keptWords } from "./segments";
import { type CardFeatures, type CardPost, type CardRecord, cardRules, type LinkRecord, type SignpostRecord, type Span } from "./types";

/** A card's short id letter, by kind. */
export const CARD_LETTERS: Readonly<Record<CardKind, string>> = Object.freeze({ speech: "s", scene: "v", appearance: "a", text: "t", gap: "g" });
/**
 * Most signposts a card record keeps. lib/cards/types.ts addSignpost gives a
 * card twelve, but source_card_signposts has no cap: a labelling save adds to
 * what a card holds (writeSignposts ignores duplicates, never removes), so a
 * card can hold more. A guard far past that, not a limit anyone meets: a card
 * past it keeps the first in kind and key order and is marked `cut`.
 */
export const CARD_POSTS_MAX = 64;
/**
 * The longest `why`, title and text a clip_links row holds: lib/cards/store.ts
 * rowOfLink and lib/clip/links/store.ts rowOf cut them to these (titles 160,
 * texts and `why` 240). A longer value (no writer makes one) is cut here and
 * the record marked `cut`.
 */
export const LINK_LIMITS = Object.freeze({ why: 240, title: 160, text: 240 });

/** A source_cards row with its signposts, or a tab's Card (seconds, signposts on it). */
export interface CardIn {
	/** source_cards.id: what source_card_signposts rows name. */
	id?: string | null;
	kind: string;
	t0_ms?: number;
	t1_ms?: number;
	t0?: number;
	t1?: number;
	speaker?: number | null;
	label?: string | null;
	text?: string | null;
	summary?: string | null;
	role?: string | null;
	labelled?: boolean | null;
	signposts?: ReadonlyArray<{ kind: string; key: string; label: string }>;
}

/** A source_card_signposts row. */
export interface CardSignpostIn {
	card_id: string;
	kind: string;
	key: string;
	label: string;
}

/** The file's source_card_builds row. */
export interface CardBuildIn {
	transcript_stamp?: string | null;
	vision_stamp?: string | null;
	cards?: number | null;
	labelled_at?: string | null;
	built_at?: string | null;
}

export interface CardInputs {
	cards: readonly CardIn[];
	signposts?: readonly CardSignpostIn[];
	build?: CardBuildIn | null;
	/** transcript_json words: clean edges, and the edge and pace features. */
	words?: unknown;
	/** source_speaker_turns: the speaker feature. */
	turns?: readonly TurnIn[];
	/** The transcript's language, for speech cards. */
	language?: string | null;
	/** CARD_RULES, when the stamp does not carry it (a tab's SavedCards stamp does not). */
	rules?: number;
}

/** The rules version a build stamp carries (its third part), or null. */
export function cardRulesOfStamp(stamp: string | null | undefined): number | null {
	const third = String(stamp ?? "").split(":")[2];
	const n = Number(third);
	return third !== undefined && third !== "" && Number.isInteger(n) && n > 0 ? n : null;
}

const isCardKind = (v: unknown): v is CardKind => typeof v === "string" && (CARD_KINDS as readonly string[]).includes(v);
const isRole = (v: unknown): v is CardRole => typeof v === "string" && (CARD_ROLES as readonly string[]).includes(v);
const isPostKind = (v: unknown): v is SignpostKind => typeof v === "string" && (SIGNPOST_KINDS as readonly string[]).includes(v);
const isLinkKind = (v: unknown): v is LinkKind => typeof v === "string" && (LINK_KINDS as readonly string[]).includes(v);

/** A few distinct texts, joined with "; " and cut to `max` (embedding-compare.ts `few`). */
function few(texts: readonly string[], n: number, max: number): string {
	return [...new Set(texts.filter(Boolean))].slice(0, n).join("; ").slice(0, max);
}

/** The ready-to-read text of one card, from the cards around it. */
export function readyText(card: Pick<CardRecord, "card_kind" | "content" | "label" | "posts" | "t0_ms" | "t1_ms">, around: readonly CardRecord[]): string {
	const inRange = around.filter((o) => o.t0_ms < card.t1_ms && o.t1_ms >= card.t0_ms);
	const seen = few(inRange.filter((o) => o.card_kind === "scene").map((o) => clean(o.content)), 2, 420);
	const inFrame = few(inRange.filter((o) => o.card_kind === "appearance").map((o) => clean(o.label)), 8, 200);
	const onScreen = few(inRange.filter((o) => o.card_kind === "text").map((o) => clean(o.label)), 6, 200);
	const about = few(
		card.posts.filter((p) => ["topic", "person", "product", "logo"].includes(p.kind) && !/^(voice|face|look):/.test(p.key)).map((p) => clean(p.label) || clean(p.key)),
		6,
		160,
	);
	const own =
		card.card_kind === "speech"
			? `Said: ${clean(card.content, 900)}`
			: card.card_kind === "scene"
				? `Seen: ${clean(card.content, 420)}`
				: card.card_kind === "appearance"
					? `In frame: ${clean(card.label, 200)}`
					: card.card_kind === "text"
						? `On screen: ${clean(card.label, 200)}`
						: "Nothing said";
	return [
		own,
		card.card_kind !== "scene" && seen && `Seen: ${seen}`,
		card.card_kind !== "appearance" && inFrame && `In frame: ${inFrame}`,
		card.card_kind !== "text" && onScreen && `On screen: ${onScreen}`,
		about && `About: ${about}`,
	]
		.filter(Boolean)
		.join("\n");
}

/** The row's value when it is a string, as it is; else undefined. */
const rawText = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * One file's cards as card records, with their short ids, ready-to-read
 * text, clean edges and features. Rows of an unknown kind are left out.
 */
export function cardsFromRows(file: RecordFile, input: CardInputs, opts?: BuildOptions): CardRecord[] {
	const offset = offsetOf(opts);
	const postsById = new Map<string, CardSignpostIn[]>();
	for (const s of input.signposts ?? []) postsById.set(s.card_id, [...(postsById.get(s.card_id) ?? []), s]);
	const n = input.rules ?? cardRulesOfStamp(input.build?.transcript_stamp);
	const rules = n ? cardRules(n) : undefined;
	const stamp = input.build ? [input.build.transcript_stamp, input.build.vision_stamp].map((s) => s ?? "").join("|") : undefined;

	const drafts: CardRecord[] = [];
	for (const row of input.cards) {
		if (!isCardKind(row.kind)) continue;
		const t0 = (numAt(row, "t0_ms") !== undefined ? Math.round(numAt(row, "t0_ms") as number) : ms(row.t0)) + offset;
		const t1 = (numAt(row, "t1_ms") !== undefined ? Math.round(numAt(row, "t1_ms") as number) : ms(row.t1)) + offset;
		// In kind and key order, as lib/cards/store.ts loadFileCards reads them: a tab's card and a saved one give one record.
		// Each signpost's label as saved (lib/cards/store.ts loadFileCards reads it so).
		const posts: CardPost[] = [];
		let cut = false;
		const given = (row.signposts ?? (row.id ? postsById.get(row.id) : undefined) ?? [])
			.filter((p) => isPostKind(p.kind) && String(p.key ?? "").trim())
			.map((p) => ({ kind: p.kind as SignpostKind, key: p.kind === "person" ? recordVoiceKey(file.key, p.key) : p.key, label: String(p.label ?? "") }))
			.sort((a, b) => cmpStr(a.kind, b.kind) || cmpStr(a.key, b.key));
		for (const p of given) {
			if (posts.some((x) => x.kind === p.kind && x.key === p.key)) continue;
			if (posts.length >= CARD_POSTS_MAX) {
				cut = true;
				continue;
			}
			posts.push(p);
		}
		// The label, text and summary as the row holds them (cardOfRow): an empty text is a text.
		const label = rawText(row.label) || undefined;
		const content = rawText(row.text);
		const summary = rawText(row.summary) || undefined;
		const voice = Number.isInteger(row.speaker) && (row.speaker as number) >= 0 ? (row.speaker as number) : undefined;
		const id = recordId(file.key, KIND_CODES.card[row.kind], [t0, Math.max(t0, t1)], label ? tagOf(label) : undefined);
		const record: CardRecord = {
			...baseOf(file, "card", id, t0, t1, [strAt(row, "text"), strAt(row, "summary"), strAt(row, "label")].filter(Boolean).join("\n")),
			card_kind: row.kind,
			short_id: "",
			labelled: row.labelled === true,
			posts,
			keys: fitList(posts.map((p) => `${p.kind}:${p.key}`)),
			ready: "",
			in_ms: t0,
			out_ms: Math.max(t0, t1),
		};
		if (content !== undefined) record.content = content;
		drafts.push(
			withSome(record, {
				rules,
				stamp,
				language: row.kind === "speech" ? input.language || undefined : undefined,
				label,
				summary,
				role: isRole(row.role) ? row.role : undefined,
				voice,
				cut: cut || undefined,
			}),
		);
	}
	// The same kind, range and label is the same card (lib/cards/types.ts cardKey): a repeated row is kept once, the labelled copy first.
	const byId = new Map<string, CardRecord>();
	for (const d of drafts) {
		const held = byId.get(d.id);
		if (!held || (!held.labelled && d.labelled)) byId.set(d.id, d);
	}
	const unique = [...byId.values()].sort(
		(a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms || cmpStr(a.card_kind, b.card_kind) || cmpStr(a.label, b.label),
	);
	const ordinal = new Map<CardKind, number>();
	for (const c of unique) {
		const k = (ordinal.get(c.card_kind) ?? 0) + 1;
		ordinal.set(c.card_kind, k);
		c.short_id = `${CARD_LETTERS[c.card_kind]}${k}`;
	}

	const words = keptWords(input.words);
	const sttWords = words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
	const turns = (input.turns ?? [])
		.map((t) => ({ voice: t.voice, start: numAt(t, "start", "start_sec") ?? 0, end: numAt(t, "end", "end_sec") ?? 0 }))
		.filter((t) => Number.isInteger(t.voice) && t.end > t.start);
	const context = unique.filter((c) => c.card_kind === "scene" || c.card_kind === "appearance" || c.card_kind === "text");
	// The features read the texts trimmed, as they did before the records kept them as saved.
	const said = (c: CardRecord) => (c.content ?? "").trim();
	const scenes = unique.filter((c) => c.card_kind === "scene" && said(c)).map((c) => ({ t: (c.t0_ms - offset) / 1000, description: said(c) }));
	for (const c of unique) {
		c.ready = readyText(c, context.filter((o) => o !== c));
		if (c.card_kind !== "speech" || words.length === 0) continue;
		const t0s = (c.t0_ms - offset) / 1000;
		const t1s = (c.t1_ms - offset) / 1000;
		const snapped = snapRangeToWords(sttWords, t0s, t1s);
		c.in_ms = ms(snapped.startSec) + offset;
		c.out_ms = Math.max(c.in_ms, ms(snapped.endSec) + offset);
		c.features = cardFeatures({ t0s, t1s, text: said(c) }, sttWords, turns, scenes);
	}
	assertUniqueIds(unique);
	return unique;
}

/** clip-prescore.ts signals for a stretch read as a clip. */
export function cardFeatures(
	card: { t0s: number; t1s: number; text: string },
	words: ReadonlyArray<{ text: string; start: number; end: number }>,
	turns: ReadonlyArray<{ voice: number; start: number; end: number }>,
	scenes: ReadonlyArray<{ t: number; description: string }>,
): CardFeatures {
	let first = -1;
	let last = -1;
	for (let i = 0; i < words.length; i++) {
		if (words[i].start >= card.t0s - 0.001 && words[i].end <= card.t1s + 0.001) {
			if (first < 0) first = i;
			last = i;
		}
	}
	const pick: PrescorePick = {
		start_sec: card.t0s,
		end_sec: card.t1s,
		text: card.text,
		...(first >= 0 ? { startWordIdx: first, endWordIdx: last + 1 } : {}),
	};
	const features: CardFeatures = {
		opening: round3(openingSignal(card.text)),
		edges: round3(edgeSignal(pick, words)),
		length: round3(lengthSignal(card.t1s - card.t0s)),
		pace: round3(paceSignal(pick)),
	};
	const speaker = turns.length ? speakerSignal(pick, turns) : undefined;
	const vision = scenes.length ? visionSignal(pick, scenes) : undefined;
	if (speaker !== undefined) features.speaker = round3(speaker);
	if (vision !== undefined) features.vision = round3(vision);
	return features;
}

/**
 * The cards back as lib/cards/types.ts Cards (the address's seconds; a
 * voice signpost named by `address` again), which lib/cards/store.ts saves
 * and a tab keeps in SavedCards.
 */
export function cardsFromRecords(
	cards: readonly CardRecord[],
	opts: BuildOptions & { address?: { provider: string; fileId: string } } = {},
): Array<{
	kind: CardKind;
	t0: number;
	t1: number;
	speaker?: number | null;
	label?: string;
	text?: string;
	summary?: string;
	role?: CardRole;
	labelled?: boolean;
	signposts: CardPost[];
}> {
	const offset = offsetOf(opts);
	return [...cards]
		.sort((a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms)
		.map((c) => {
			const signposts = c.posts.map((p) => {
				const key = opts.address ? voiceKeyAt(p.key, opts.address) : p.key;
				return key === p.key ? p : { ...p, key };
			});
			return withSome({ kind: c.card_kind, t0: (c.t0_ms - offset) / 1000, t1: (c.t1_ms - offset) / 1000, signposts, labelled: c.labelled } as ReturnType<typeof cardsFromRecords>[number], {
				speaker: c.voice,
				label: c.label,
				text: c.content,
				summary: c.summary,
				role: c.role,
			});
		});
}

/** One record per signpost the file's cards are filed under. */
export function signpostsFromCards(file: RecordFile, cards: readonly CardRecord[]): SignpostRecord[] {
	const groups = new Map<string, { kind: SignpostKind; key: string; labels: Map<string, number>; cards: CardRecord[] }>();
	for (const c of cards) {
		for (const p of c.posts) {
			const k = `${p.kind}:${p.key}`;
			const g = groups.get(k) ?? { kind: p.kind, key: p.key, labels: new Map<string, number>(), cards: [] as CardRecord[] };
			// A card keeps each label as saved; the signpost names it trimmed, by its key when it has none.
			const label = p.label.trim() || p.key;
			g.labels.set(label, (g.labels.get(label) ?? 0) + 1);
			g.cards.push(c);
			groups.set(k, g);
		}
	}
	const rules = cards.find((c) => c.rules)?.rules;
	const out: SignpostRecord[] = [];
	for (const [k, g] of [...groups].sort((a, b) => cmpStr(a[0], b[0]))) {
		const labels = [...g.labels].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).map(([l]) => l);
		const under = [...g.cards].sort((a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms || cmpStr(a.short_id, b.short_id));
		const t0 = Math.min(...under.map((c) => c.t0_ms));
		const t1 = Math.max(...under.map((c) => c.t1_ms));
		const record: SignpostRecord = {
			...baseOf(file, "signpost", recordId(file.key, KIND_CODES.signpost, [], tagOf(k)), t0, t1, labels.join(" / ")),
			post_kind: g.kind,
			key: g.key,
			label: labels[0],
			cards: [...new Set(under.map((c) => c.short_id))],
			keys: [k],
		};
		out.push(withSome(record, { rules, spellings: labels.slice(1, 9) }));
	}
	assertUniqueIds(out);
	return out;
}

/** A clip_links row, or a tab's LinkEnds (seconds, both ends in the file). */
export interface LinkIn {
	a_provider?: string;
	a_file_id?: string;
	a_t0_ms?: number;
	a_t1_ms?: number;
	a_title?: string | null;
	a_text?: string | null;
	b_provider?: string;
	b_file_id?: string;
	b_t0_ms?: number;
	b_t1_ms?: number;
	b_title?: string | null;
	b_text?: string | null;
	a?: { t0: number; t1: number };
	b?: { t0: number; t1: number };
	kind: string;
	strength?: number | null;
	why?: string | null;
	origin?: string | null;
	basis?: string | null;
}

export interface LinkOptions extends BuildOptions {
	/** The address the rows were read under: a row with an end anywhere else is not a link inside this file. */
	address?: { provider: string; fileId: string };
	/** CARD_RULES of the build that made the card links, for the loose and sequence ones. */
	rules?: number;
}

function endsOf(row: LinkIn, offset: number): { a: Span; b: Span } | null {
	if (row.a && row.b) {
		const a: Span = [ms(row.a.t0) + offset, ms(row.a.t1) + offset];
		const b: Span = [ms(row.b.t0) + offset, ms(row.b.t1) + offset];
		return { a, b };
	}
	const nums = [row.a_t0_ms, row.a_t1_ms, row.b_t0_ms, row.b_t1_ms].map(Number);
	if (!nums.every(Number.isFinite)) return null;
	return { a: [Math.round(nums[0]) + offset, Math.round(nums[1]) + offset], b: [Math.round(nums[2]) + offset, Math.round(nums[3]) + offset] };
}

/**
 * The links inside one file as link records: both ends in this address, made
 * by a build (origin auto). A link a person pinned or hid is theirs (plan
 * H1) and stays where it is; one to another file is not a record of this file.
 */
export function linksFromRows(file: RecordFile, rows: readonly LinkIn[], opts: LinkOptions = {}): LinkRecord[] {
	const offset = offsetOf(opts);
	// clip_links keeps one build-made row per pair and kind (clip_links_pair_kind_owner_key, owner ''); a repeat is kept once.
	const byId = new Map<string, LinkRecord>();
	for (const row of rows) {
		if (!isLinkKind(row.kind)) continue;
		if (row.origin && row.origin !== "auto") continue;
		if (row.a_provider !== undefined || row.b_provider !== undefined) {
			const sameFile = row.a_provider === row.b_provider && row.a_file_id === row.b_file_id;
			const here = !opts.address || (row.a_provider === opts.address.provider && row.a_file_id === opts.address.fileId);
			if (!sameFile || !here) continue;
		}
		const ends = endsOf(row, offset);
		if (!ends) continue;
		const { a, b } = ends;
		const strength = numAt(row, "strength");
		const origin = LINKS[row.kind].origin;
		const basis = row.basis === "idea" ? "idea" : "card";
		const id = recordId(file.key, KIND_CODES.link, [a[0], b[0]], tagOf(`${row.kind}|${a[0]}|${a[1]}|${b[0]}|${b[1]}`));
		if (byId.has(id)) continue;
		// `why`, titles and texts as the row holds them (lib/clip/links/store.ts linkOfRow), cut only past what a writer saves.
		let cut = false;
		const kept = (value: string | undefined, max: number): string | undefined => {
			if (value === undefined || value.length <= max) return value;
			cut = true;
			return value.slice(0, max);
		};
		const why = kept(row.why == null ? "" : String(row.why), LINK_LIMITS.why) as string;
		const record: LinkRecord = {
			...baseOf(file, "link", id, Math.min(a[0], b[0]), Math.max(a[1], b[1]), [clean(row.why, 240), strAt(row, "a_title"), strAt(row, "b_title")].filter(Boolean).join("\n")),
			link_kind: row.kind,
			basis,
			a,
			b,
			why,
		};
		for (const [field, max] of [
			["a_title", LINK_LIMITS.title],
			["a_text", LINK_LIMITS.text],
			["b_title", LINK_LIMITS.title],
			["b_text", LINK_LIMITS.text],
		] as const) {
			const value = kept(rawText(row[field]), max);
			if (value !== undefined) record[field] = value;
		}
		const clamped = strength === undefined ? undefined : Math.max(0, Math.min(1, strength));
		byId.set(
			id,
			withSome(record, {
				rules: origin !== "typed" && basis === "card" && opts.rules ? cardRules(opts.rules) : undefined,
				strength: clamped,
				confidence: clamped,
				cut: cut || undefined,
			}),
		);
	}
	const out = [...byId.values()].sort((x, y) => x.t0_ms - y.t0_ms || cmpStr(x.id, y.id));
	assertUniqueIds(out);
	return out;
}

/** The link records back as clip_links rows under one address. */
export function linkRowsFromRecords(
	links: readonly LinkRecord[],
	address: { provider: string; fileId: string },
	opts?: BuildOptions,
): Array<Record<string, unknown>> {
	const offset = offsetOf(opts);
	return links.map((l) =>
		withSome(
			{
				a_provider: address.provider,
				a_file_id: address.fileId,
				a_t0_ms: l.a[0] - offset,
				a_t1_ms: l.a[1] - offset,
				b_provider: address.provider,
				b_file_id: address.fileId,
				b_t0_ms: l.b[0] - offset,
				b_t1_ms: l.b[1] - offset,
				kind: l.link_kind,
				why: l.why,
				origin: "auto",
				basis: l.basis,
			} as Record<string, unknown>,
			{ strength: l.strength, a_title: l.a_title, a_text: l.a_text, b_title: l.b_title, b_text: l.b_text },
		),
	);
}
