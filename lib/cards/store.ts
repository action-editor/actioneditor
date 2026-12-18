/**
 * Cards in the database: built from a file's transcript and vision index,
 * rebuilt only when either changed, labelled when clip ideas or an index are
 * asked for, and read back by signpost.
 *
 * Server-side. Card links are rows of clip_links with basis "card", so a
 * rebuild of a file's idea links leaves them alone and the other way round.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { StructuredCompleteFn } from "@/lib/ai-director/structured";
import { type LinkFacts, sequenceFacts, typedFacts } from "@/lib/clip/links/facts";
import { LINK_TABLE, upsertLinkRows } from "@/lib/clip/links/table";
import { type ClipLink, isLinkKind, isTypedLinkKind, type LinkNote, noteId, type RelatedNote } from "@/lib/clip/links/types";
import { HUB_SIGNPOST_KINDS, isUnnamedVoice, LINKS as LINK_SPECS, SIGNPOSTS as SIGNPOST_RULES } from "@/lib/linking/registry";
import { hasSentence, NO_SUBJECT } from "@/lib/linking/stored";
import { recentReachableKeys } from "@/lib/media/search/reachable";
import { storeReaderWanted } from "@/lib/source/store/read-flags";
import { byCode, cardLinkOrder, cardOrder, signpostOrder } from "@/lib/source/store/read-order";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { loadVisionOverview } from "@/lib/source/vision/details";
import { isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import { normalizeTranscriptWords } from "@/lib/transcript/words";
import { buildCards, type CardOverview, type CardWord, cardsOfGroups, speechGroups, turnsOf } from "./chunk";
import { applySeamAnswers, refineSpeechGroups, type SeamAnswer, seamsToCheck } from "./refine";
import { labelCards, type LabelResult } from "./label";
import { addSignpost, aliasSignpost, avatarSignpostKey, type Card, type PersonAliases, cardKey, isCardRole, isSignpostKind, type Signpost, type SignpostKind, signpost } from "./types";
import { fileTranscript } from "@/lib/transcript/file";
import { isLlmPause } from "@/lib/llm/complete-slot";

const CARDS = "source_cards";
const SIGNPOSTS = "source_card_signposts";
const BUILDS = "source_card_builds";
/** Card links are clip_links rows with basis card; lib/clip/links/table.ts writes them on whichever unique rule the table has. */
const LINKS = LINK_TABLE;
const CHUNK = 300;
const ID_CHUNK = 150;

export interface CardFile {
	provider: string;
	fileId: string;
	name?: string;
}

const ms = (sec: number) => Math.round(sec * 1000);

function chunked<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** PostgREST returns at most 1000 rows a request; a long file has more cards than that. */
const PAGE = 1000;

type Rows = Array<Record<string, unknown>>;

/** Every row of a query, a page at a time, up to `max`. `page` must order its rows the same way each call. */
async function allRows(page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>, max = 20000): Promise<Rows> {
	const out: Rows = [];
	for (let from = 0; from < max; from += PAGE) {
		const { data, error } = await page(from, from + PAGE - 1);
		if (error || !Array.isArray(data)) break;
		out.push(...(data as Rows));
		if (data.length < PAGE) break;
	}
	return out;
}

export function wordsFromTranscriptJson(raw: unknown): CardWord[] {
	if (isStaleNoSpeechTranscript(raw)) return [];
	const list = (raw as { words?: unknown } | null)?.words;
	const out: CardWord[] = [];
	for (const w of Array.isArray(list) ? list : []) {
		const o = (w ?? {}) as Record<string, unknown>;
		if (o.deleted === true) continue;
		const text = String(o.text ?? o.word ?? "").trim();
		const start = Number(o.start);
		const end = Number(o.end);
		if (text && Number.isFinite(start) && Number.isFinite(end)) out.push({ text, start, end });
	}
	return out;
}

/**
 * A file's transcript words, from wherever they are kept: its own transcript
 * row, or a row for the same file under another provider (the idea job reads
 * them in the same order).
 */
export async function loadFileWords(supabase: SupabaseClient, file: CardFile): Promise<CardWord[]> {
	const { data: rows } = await fileTranscript(supabase, "external_media_transcripts", "provider, transcript_json").eq("provider_file_id", file.fileId).limit(8);
	const list = (Array.isArray(rows) ? rows : []) as Array<{ provider?: string; transcript_json?: unknown }>;
	list.sort((a, b) => Number(b.provider === file.provider) - Number(a.provider === file.provider));
	for (const row of list) {
		const words = wordsFromTranscriptJson(row.transcript_json);
		if (words.length > 0) return words;
	}
	return [];
}

/** Raised when the rules that cut and file cards change, so saved cards are cut again the next time they are read. */
export const CARD_RULES = 2;

/** Word lists that came from the store's segment records (whole ms): only the build stamp reads them. */
const wordsFromRecords = new WeakSet<CardWord[]>();

/**
 * The file's words for the build stamp check: from its segment records when
 * SOURCE_STORE_READ names transcript and they are current, else from rows.
 * The stamp is in whole ms, all the records keep; cards are always cut from
 * the rows' words (ensureFileCards reads them again when the stamp moved).
 */
async function stampWords(supabase: SupabaseClient, userId: string, file: CardFile): Promise<CardWord[]> {
	if (!storeReaderWanted("transcript")) return loadFileWords(supabase, file);
	const [{ readThrough }, readers, { wordsAnswer }] = await Promise.all([
		import("@/lib/source/store/read"),
		import("@/lib/source/store/readers"),
		import("@/lib/source/store/baselines/shapes"),
	]);
	const whole = (words: CardWord[]) => words.map((w) => [w.text, ms(w.start), ms(w.end)]);
	return readThrough({
		reader: "transcript",
		db: supabase,
		userId,
		file,
		serves: true,
		rows: () => loadFileWords(supabase, file),
		records: async (ctx) => {
			const words = await readers.wordsFromStore(ctx);
			if (Array.isArray(words)) wordsFromRecords.add(words);
			return words;
		},
		changedAt: () => transcriptChangedAt(supabase, file),
		view: { rows: whole, records: whole },
		baseline: { rows: wordsAnswer, records: wordsAnswer },
	});
}

/** When the transcript rows loadFileWords reads were last saved: records older than any of them are not current. */
async function transcriptChangedAt(supabase: SupabaseClient, file: CardFile): Promise<Array<string | null>> {
	const { data, error } = await supabase.from("external_media_transcripts").select("transcript_updated_at").eq("provider_file_id", file.fileId).limit(8);
	if (error) throw new Error(error.message);
	return ((data ?? []) as Array<{ transcript_updated_at?: string | null }>).map((r) => r.transcript_updated_at ?? null);
}

/** What source_card_builds keeps of a file's last build. */
interface SavedBuild {
	transcript_stamp?: string;
	vision_stamp?: string;
	built_at?: string | null;
	labelled_at?: string | null;
	refined_at?: string | null;
}

/**
 * A build's saved cards, while its stamps hold: from the file's card records
 * when SOURCE_STORE_READ names cards and the records are of this build
 * (their stamp is the build's), else from rows. Without row ids either way
 * for the callers that pass `fromStore`.
 */
async function savedCards(supabase: SupabaseClient, userId: string, file: CardFile, build: SavedBuild): Promise<Array<Card & { id?: string }>> {
	if (!storeReaderWanted("cards")) return loadFileCards(supabase, file);
	const [{ readThrough }, { cardsFromStore }] = await Promise.all([import("@/lib/source/store/read"), import("@/lib/source/store/readers")]);
	const stamp = [build.transcript_stamp, build.vision_stamp].map((s) => s ?? "").join("|");
	const shown = (cards: Array<Card & { id?: string }>) => cards.map(({ id: _id, ...card }) => card);
	return readThrough<Array<Card & { id?: string }>>({
		reader: "cards",
		db: supabase,
		userId,
		file,
		serves: true,
		rows: () => loadFileCards(supabase, file),
		records: (ctx) => cardsFromStore(ctx, { rules: CARD_RULES, stamp }),
		changedAt: async () => [build.built_at, build.labelled_at, build.refined_at],
		view: { rows: shown, records: shown },
	});
}

/** True when two transcript stamps are of the same words, whatever rules cut them. */
function sameWords(a: string | undefined, b: string | undefined): boolean {
	const words = (stamp: string | undefined) => (stamp ?? "").split(":").slice(0, 2).join(":");
	return words(a) === words(b);
}

/** What a build was made from, short enough to compare. */
export function buildStamps(words: readonly CardWord[], overview: CardOverview | null): { transcript: string; vision: string } {
	const last = words.length ? ms(words[words.length - 1].end) : 0;
	const vision = overview
		? `${overview.captions?.length ?? 0}:${overview.labels?.length ?? 0}:${overview.text?.length ?? 0}:${overview.turns?.length ?? 0}`
		: "";
	return { transcript: `${words.length}:${last}:${CARD_RULES}`, vision: vision === "0:0:0:0" ? "" : vision };
}

function cardOfRow(row: Record<string, unknown>): Card & { id: string } {
	return {
		id: String(row.id ?? ""),
		kind: row.kind as Card["kind"],
		t0: Number(row.t0_ms) / 1000,
		t1: Number(row.t1_ms) / 1000,
		speaker: row.speaker == null ? null : Number(row.speaker),
		label: typeof row.label === "string" ? row.label : "",
		...(typeof row.text === "string" ? { text: row.text } : {}),
		...(typeof row.summary === "string" && row.summary ? { summary: row.summary } : {}),
		...(isCardRole(row.role) ? { role: row.role } : {}),
		labelled: row.labelled === true,
		signposts: [],
	};
}

function rowOfCard(file: CardFile, c: Card): Record<string, unknown> {
	return {
		provider: file.provider,
		provider_file_id: file.fileId,
		kind: c.kind,
		t0_ms: ms(c.t0),
		t1_ms: ms(c.t1),
		speaker: c.speaker ?? null,
		label: c.label ?? "",
		text: c.text ? c.text.slice(0, 4000) : null,
		summary: c.summary ?? null,
		role: c.role ?? null,
		labelled: c.labelled === true,
	};
}

/**
 * A card link as a row, with its subject and evidence (`facts`; table.ts
 * leaves them out while the table has no such columns). Null for a link that
 * does not say why: one is never saved.
 */
function rowOfLink(link: ClipLink, text: Map<string, string | undefined>, facts: LinkFacts): Record<string, unknown> | null {
	if (!hasSentence(link.why)) return null;
	const key = (n: LinkNote) => `${ms(n.t0)}-${ms(n.t1)}`;
	const short = (s: string | undefined) => (s ? s.replace(/\s+/g, " ").trim().slice(0, 240) : null);
	return {
		a_provider: link.a.provider,
		a_file_id: link.a.fileId,
		a_t0_ms: ms(link.a.t0),
		a_t1_ms: ms(link.a.t1),
		a_title: null,
		a_text: short(text.get(key(link.a))),
		b_provider: link.b.provider,
		b_file_id: link.b.fileId,
		b_t0_ms: ms(link.b.t0),
		b_t1_ms: ms(link.b.t1),
		b_title: null,
		b_text: short(text.get(key(link.b))),
		kind: link.kind,
		strength: Math.round(link.strength * 1000) / 1000,
		why: link.why.slice(0, 240),
		subject: facts.subject,
		evidence: facts.evidence,
		origin: "auto",
		owner_id: "",
		basis: "card",
	};
}

/**
 * What a card link is about and rests on: a model's reading for a typed
 * one, who spoke and the pause between for a reply or a carrying on (the
 * speech cards at its ends, by their edges).
 */
function cardLinkFacts(link: ClipLink, speechAt: Map<string, Card>): LinkFacts {
	if (link.subject !== undefined) return { subject: link.subject, evidence: link.evidence ?? null };
	if (isTypedLinkKind(link.kind)) return typedFacts();
	if (link.kind === "response" || link.kind === "continues") {
		const a = speechAt.get(`${ms(link.a.t0)}-${ms(link.a.t1)}`);
		const b = speechAt.get(`${ms(link.b.t0)}-${ms(link.b.t1)}`);
		return sequenceFacts({ t1: link.a.t1, speaker: a?.speaker }, { t0: link.b.t0, speaker: b?.speaker });
	}
	return { subject: NO_SUBJECT, evidence: null };
}

/** A file's cards with their signposts, in time order. Empty when none are built. */
export async function loadFileCards(supabase: SupabaseClient, file: CardFile): Promise<Array<Card & { id: string }>> {
	const [cards, posts] = await Promise.all([
		allRows((from, to) =>
			supabase.from(CARDS).select("*").eq("provider", file.provider).eq("provider_file_id", file.fileId).order("t0_ms").order("id").range(from, to),
		),
		allRows(
			(from, to) =>
				supabase
					.from(SIGNPOSTS)
					.select("card_id, kind, key, label")
					.eq("provider", file.provider)
					.eq("provider_file_id", file.fileId)
					.order("card_id")
					.order("kind")
					.order("key")
					.range(from, to),
			60000,
		),
	]);
	const out = cards.map(cardOfRow);
	const byId = new Map(out.map((c) => [c.id, c]));
	for (const row of posts) {
		const card = byId.get(String(row.card_id ?? ""));
		if (card && isSignpostKind(row.kind)) card.signposts.push({ kind: row.kind, key: String(row.key ?? ""), label: String(row.label ?? "") });
	}
	// In an order of what the cards are, never of their row ids or a database collation, which the store's records can give too.
	for (const card of out) card.signposts.sort(signpostOrder);
	return out.sort((a, b) => cardOrder(a, b) || byCode(a.id, b.id));
}

/**
 * The links between a file's cards, by their ends. With `userId` (a request
 * that shows them) they may come from the file's records in the source store
 * (SOURCE_STORE_READ=cards; lib/source/store/read.ts).
 */
export async function loadCardLinks(supabase: SupabaseClient, file: CardFile, opts: { userId?: string } = {}): Promise<ClipLink[]> {
	if (!opts.userId || !storeReaderWanted("cards")) return cardLinkRows(supabase, file);
	const [{ readThrough }, { cardLinksFromStore }] = await Promise.all([import("@/lib/source/store/read"), import("@/lib/source/store/readers")]);
	return readThrough({
		reader: "cards",
		db: supabase,
		userId: opts.userId,
		file,
		serves: true,
		rows: () => cardLinkRows(supabase, file),
		records: cardLinksFromStore,
	});
}

async function cardLinkRows(supabase: SupabaseClient, file: CardFile): Promise<ClipLink[]> {
	const data = await allRows((from, to) =>
		supabase
			.from(LINKS)
			.select("a_provider, a_file_id, a_t0_ms, a_t1_ms, b_provider, b_file_id, b_t0_ms, b_t1_ms, kind, strength, why")
			.eq("basis", "card")
			.eq("a_provider", file.provider)
			.eq("a_file_id", file.fileId)
			.order("a_t0_ms")
			.order("id")
			.range(from, to),
	);
	const out: ClipLink[] = [];
	for (const row of data) {
		if (!isLinkKind(row.kind)) continue;
		out.push({
			a: { provider: String(row.a_provider), fileId: String(row.a_file_id), t0: Number(row.a_t0_ms) / 1000, t1: Number(row.a_t1_ms) / 1000 },
			b: { provider: String(row.b_provider), fileId: String(row.b_file_id), t0: Number(row.b_t0_ms) / 1000, t1: Number(row.b_t1_ms) / 1000 },
			kind: row.kind,
			strength: Number(row.strength) || 0,
			why: String(row.why ?? ""),
		});
	}
	return out.sort(cardLinkOrder);
}

async function writeSignposts(supabase: SupabaseClient, file: CardFile, cards: readonly Card[]): Promise<void> {
	const data = await allRows((from, to) =>
		supabase.from(CARDS).select("id, kind, t0_ms, t1_ms, label").eq("provider", file.provider).eq("provider_file_id", file.fileId).order("id").range(from, to),
	);
	const ids = new Map<string, string>();
	for (const row of data) {
		ids.set(`${row.kind}:${row.t0_ms}-${row.t1_ms}:${row.label ?? ""}`, String(row.id));
	}
	const rows: Array<Record<string, unknown>> = [];
	for (const card of cards) {
		const id = ids.get(cardKey(card));
		if (!id) continue;
		for (const s of card.signposts) rows.push({ card_id: id, provider: file.provider, provider_file_id: file.fileId, kind: s.kind, key: s.key, label: s.label });
	}
	for (const batch of chunked(rows, CHUNK)) await supabase.from(SIGNPOSTS).upsert(batch, { onConflict: "card_id,kind,key", ignoreDuplicates: true });
}

/** Add card links; a pair already held keeps its row. A write that fails leaves the links out (the next build writes them). */
async function writeLinks(supabase: SupabaseClient, links: readonly ClipLink[], cards: readonly Card[]): Promise<void> {
	const text = new Map<string, string | undefined>();
	const speechAt = new Map<string, Card>();
	for (const c of cards) {
		if (c.kind !== "speech") continue;
		text.set(`${ms(c.t0)}-${ms(c.t1)}`, c.summary || c.text);
		speechAt.set(`${ms(c.t0)}-${ms(c.t1)}`, c);
	}
	const rows = new Map<string, Record<string, unknown>>();
	let refused = 0;
	for (const link of links) {
		if (!isLinkKind(link.kind)) continue;
		const row = rowOfLink(link, text, cardLinkFacts(link, speechAt));
		if (!row) {
			refused += 1;
			continue;
		}
		rows.set(`${row.a_t0_ms}:${row.a_t1_ms}:${row.b_t0_ms}:${row.b_t1_ms}:${row.kind}`, row);
	}
	if (refused > 0) console.warn(`[cards] ${refused} link(s) that do not say why were not saved`);
	for (const batch of chunked([...rows.values()], 200)) {
		const { error } = await upsertLinkRows(supabase, batch, { ignoreDuplicates: true });
		if (error) console.warn("[cards] links not saved", error.message);
	}
}

export interface EnsureCardsResult {
	cards: Array<Card & { id?: string }>;
	/** True when this call cut the cards; false when the saved ones were still good. */
	built: boolean;
	/** True when every speech card has been read by the labelling call. */
	labelled: boolean;
	/** True when a model has checked the cuts between the speech cards. */
	refined: boolean;
}

/**
 * The file's cards, cut now if it has none or its transcript or vision index
 * changed since they were cut. Summaries, roles and topics of speech cards
 * whose edges did not move are carried over. Never throws: a failed build
 * returns what was saved before.
 */
export async function ensureFileCards(
	supabase: SupabaseClient,
	userId: string,
	file: CardFile,
	opts: {
		force?: boolean;
		words?: CardWord[];
		overview?: CardOverview | null;
		/** Speech cards whose cuts a model has checked; they replace the rule-cut ones. */
		speech?: Card[];
		/**
		 * The caller shows the cards without their ids (the cards route, the MCP
		 * cards op): saved cards may come from the file's card records in the
		 * source store, and the build stamp may be checked on its segment
		 * records' words (SOURCE_STORE_READ=cards, transcript; lib/source/store/read.ts).
		 */
		fromStore?: boolean;
	} = {},
): Promise<EnsureCardsResult> {
	try {
		const viaStore = opts.fromStore === true && !opts.force && !opts.speech;
		let words = opts.words ?? (viaStore ? await stampWords(supabase, userId, file) : await loadFileWords(supabase, file));
		const overview: CardOverview | null =
			opts.overview !== undefined ? opts.overview : await loadVisionOverview(supabase, userId, { provider: file.provider, fileId: file.fileId }).catch(() => null);
		let stamps = buildStamps(words, overview);
		const { data: was } = await supabase.from(BUILDS).select("*").eq("provider", file.provider).eq("provider_file_id", file.fileId).maybeSingle();
		const before = was as SavedBuild | null;
		const unchanged = (s: { transcript: string; vision: string }) => !!before && before.transcript_stamp === s.transcript && before.vision_stamp === s.vision;
		if (wordsFromRecords.has(words) && !unchanged(stamps)) {
			// The records' words are whole ms; cards are cut from the rows' words, so a stamp they miss is checked on those.
			words = await loadFileWords(supabase, file);
			stamps = buildStamps(words, overview);
		}
		if (!opts.force && !opts.speech && before && unchanged(stamps)) {
			const cards = viaStore ? await savedCards(supabase, userId, file, before) : await loadFileCards(supabase, file);
			return { cards, built: false, labelled: !!before.labelled_at, refined: !!before.refined_at };
		}
		const saved = await loadFileCards(supabase, file);
		if (words.length === 0 && !stamps.vision) return { cards: saved, built: false, labelled: false, refined: false };

		// Checked cuts outlive a rebuild that only the vision index caused, unless it brought new voice turns.
		const turnCount = (stamp: string | undefined) => (stamp ?? "").split(":")[3] ?? "";
		const keepCuts =
			!opts.speech &&
			!opts.force &&
			!!before?.refined_at &&
			sameWords(before.transcript_stamp, stamps.transcript) &&
			turnCount(before.vision_stamp) === turnCount(stamps.vision);
		const given = opts.speech ?? (keepCuts ? saved.filter((c) => c.kind === "speech") : undefined);
		const refinedAt = opts.speech ? new Date().toISOString() : keepCuts ? (before?.refined_at ?? null) : null;
		// Cut from the words as they read (lib/transcript/words.ts); the stamps stay
		// on the stored words, so saved cards are not cut again for this alone.
		const build = buildCards(file, normalizeTranscriptWords(words), overview, given ? { speech: given.map((c) => ({ ...c, signposts: [...c.signposts] })) } : {});
		// Labels follow a speech card whose edges and words did not move.
		const old = new Map(saved.filter((c) => c.kind === "speech").map((c) => [cardKey(c), c]));
		let carried = 0;
		const speech = build.cards.filter((c) => c.kind === "speech");
		for (const card of speech) {
			const had = old.get(cardKey(card));
			if (!had || had.text !== card.text) continue;
			if (had.summary) card.summary = had.summary;
			if (had.role) card.role = had.role;
			card.labelled = had.labelled;
			// Topics a model wrote are carried; the ones read off the words were just read again.
			if (had.labelled) for (const s of had.signposts) if (s.kind === "topic" && !card.signposts.some((x) => x.kind === s.kind && x.key === s.key)) card.signposts.push(s);
			if (had.labelled) carried += 1;
		}
		const keptLinks = (await loadCardLinks(supabase, file)).filter(
			(l) =>
				l.kind !== "response" &&
				l.kind !== "continues" &&
				[l.a, l.b].every((end) => speech.some((c) => c.labelled && ms(c.t0) === ms(end.t0) && ms(c.t1) === ms(end.t1))),
		);

		await supabase.from(CARDS).delete().eq("provider", file.provider).eq("provider_file_id", file.fileId);
		await supabase.from(LINKS).delete().eq("basis", "card").eq("a_provider", file.provider).eq("a_file_id", file.fileId);
		const rows = new Map<string, Record<string, unknown>>();
		for (const c of build.cards) rows.set(cardKey(c), rowOfCard(file, c));
		for (const batch of chunked([...rows.values()], CHUNK)) {
			const { error } = await supabase.from(CARDS).upsert(batch, { onConflict: "provider,provider_file_id,kind,t0_ms,t1_ms,label", ignoreDuplicates: true });
			if (error) throw new Error(error.message);
		}
		await writeSignposts(supabase, file, build.cards);
		await writeLinks(supabase, [...build.links, ...keptLinks], build.cards);
		const labelled = speech.length > 0 && carried === speech.length;
		await supabase.from(BUILDS).upsert(
			{
				provider: file.provider,
				provider_file_id: file.fileId,
				transcript_stamp: stamps.transcript,
				vision_stamp: stamps.vision,
				cards: rows.size,
				labelled_at: labelled ? (before?.labelled_at ?? new Date().toISOString()) : null,
				refined_at: refinedAt,
				built_at: new Date().toISOString(),
			},
			{ onConflict: "provider,provider_file_id" },
		);
		await recordsAfterPass(supabase, [{ provider: file.provider, fileId: file.fileId }], "cards");
		return { cards: build.cards, built: true, labelled, refined: !!refinedAt };
	} catch (err) {
		console.warn("[cards] build skipped", err);
		return { cards: await loadFileCards(supabase, file).catch(() => []), built: false, labelled: false, refined: false };
	}
}

// ─── Checking the cuts ───────────────────────────────────────────────────────

async function fileGroups(supabase: SupabaseClient, userId: string, file: CardFile, given?: CardWord[]) {
	const words = given ?? (await loadFileWords(supabase, file));
	const overview: CardOverview | null = await loadVisionOverview(supabase, userId, { provider: file.provider, fileId: file.fileId }).catch(() => null);
	// The stored words go back for the stamps; the groups are cut as ensureFileCards cuts them.
	return { words, overview, groups: speechGroups(normalizeTranscriptWords(words), turnsOf(overview)) };
}

/**
 * Have a model check the cuts between a file's speech cards and save the
 * cards its answers make. Runs once per transcript; a second call returns
 * the saved cards. When the model answers nothing readable the rule-cut
 * cards stay and the file is asked about again next time.
 */
export async function refineFileCards(
	supabase: SupabaseClient,
	userId: string,
	file: CardFile,
	complete: StructuredCompleteFn,
	opts: { words?: CardWord[]; signal?: AbortSignal } = {},
): Promise<EnsureCardsResult & { checked: number; moved: number; joined: number }> {
	const { words, overview, groups } = await fileGroups(supabase, userId, file, opts.words);
	const ensured = await ensureFileCards(supabase, userId, file, { words, overview });
	if (ensured.refined || groups.starts.length < 2) return { ...ensured, checked: 0, moved: 0, joined: 0 };
	const result = await refineSpeechGroups(groups, complete, { signal: opts.signal });
	if (opts.signal?.aborted || (result.checked > 0 && result.skipped === result.checked)) return { ...ensured, checked: result.checked, moved: 0, joined: 0 };
	const saved = await ensureFileCards(supabase, userId, file, { words, overview, speech: cardsOfGroups(result.groups) });
	return { ...saved, checked: result.checked, moved: result.moved, joined: result.joined };
}

/** The cuts a browser tab's model is asked about (app/api/cards/seams). Empty once they are checked. */
export async function fileSeams(supabase: SupabaseClient, userId: string, file: CardFile): Promise<{ refined: boolean; seams: Array<{ lines: string[]; cut: number }> }> {
	const { words, overview, groups } = await fileGroups(supabase, userId, file);
	const ensured = await ensureFileCards(supabase, userId, file, { words, overview });
	if (ensured.refined) return { refined: true, seams: [] };
	return { refined: false, seams: seamsToCheck(groups).map((s) => ({ lines: s.lines, cut: s.cut })) };
}

/** Apply a tab's answers. The seams are cut again here from the transcript, so an answer can only move a cut the rules made. */
export async function applyFileSeamAnswers(
	supabase: SupabaseClient,
	userId: string,
	file: CardFile,
	answers: readonly SeamAnswer[],
): Promise<{ refined: boolean; moved: number; joined: number }> {
	const { words, overview, groups } = await fileGroups(supabase, userId, file);
	const ensured = await ensureFileCards(supabase, userId, file, { words, overview });
	if (ensured.refined) return { refined: true, moved: 0, joined: 0 };
	const clean = answers
		.slice(0, 2000)
		.map((a) => ({ seam: Number(a?.seam), start: Number(a?.start) }))
		.filter((a) => Number.isInteger(a.seam) && Number.isInteger(a.start) && a.seam >= 1 && a.start >= 0);
	const outcome = applySeamAnswers(groups, seamsToCheck(groups), clean);
	const saved = await ensureFileCards(supabase, userId, file, { words, overview, speech: cardsOfGroups(outcome.groups) });
	return { refined: saved.refined, moved: outcome.moved, joined: outcome.joined };
}

/** Save what a labelling call wrote onto a file's speech cards, and the links it found. */
export async function saveCardLabels(supabase: SupabaseClient, file: CardFile, cards: readonly Card[], links: readonly ClipLink[]): Promise<void> {
	const speech = cards.filter((c) => c.kind === "speech" && (c.summary || c.role));
	for (const batch of chunked(speech.map((c) => rowOfCard(file, c)), CHUNK)) {
		await supabase.from(CARDS).upsert(batch, { onConflict: "provider,provider_file_id,kind,t0_ms,t1_ms,label" });
	}
	await writeSignposts(supabase, file, speech);
	await writeLinks(supabase, links, cards);
	const all = cards.filter((c) => c.kind === "speech");
	if (all.length > 0 && all.every((c) => c.summary)) {
		await supabase.from(BUILDS).update({ labelled_at: new Date().toISOString() }).eq("provider", file.provider).eq("provider_file_id", file.fileId);
	}
	await recordsAfterPass(supabase, [{ provider: file.provider, fileId: file.fileId }], "card labels");
}

/** The topic labels already in use on the files a user can reach, most used first: the labelling call reuses them. */
export async function knownTopicLabels(supabase: SupabaseClient, userId: string, limit = 40): Promise<string[]> {
	try {
		const reach = await recentReachableKeys(supabase, userId, {});
		const counts = new Map<string, { label: string; n: number }>();
		const files = [...reach.keys.values()].map((k) => ({ provider: k.provider, fileId: k.fileId }));
		for (const row of await signpostRows(supabase, files, ["topic"])) {
			const had = counts.get(row.key);
			if (had) had.n += 1;
			else counts.set(row.key, { label: row.label, n: 1 });
		}
		return [...counts.values()].sort((a, b) => b.n - a.n).slice(0, limit).map((t) => t.label).filter(Boolean);
	} catch {
		return [];
	}
}

/**
 * Cut the file's cards if needed, then have the model read the speech cards
 * that have not been read. The links it finds are saved with the cards.
 */
export async function labelFileCards(
	supabase: SupabaseClient,
	userId: string,
	file: CardFile,
	complete: StructuredCompleteFn,
	opts: { words?: CardWord[]; signal?: AbortSignal } = {},
): Promise<{ cards: Card[]; links: ClipLink[]; result: LabelResult }> {
	// Cuts first, so the summaries are written for the cards that stay.
	const ensured = await refineFileCards(supabase, userId, file, complete, { words: opts.words, signal: opts.signal }).catch(async (err) => {
		if (isLlmPause(err)) throw err;
		console.warn("[cards] cut check skipped", err);
		return ensureFileCards(supabase, userId, file, { words: opts.words });
	});
	const cards = ensured.cards as Card[];
	const none: LabelResult = { labelled: 0, fallback: 0, links: [] };
	if (cards.length === 0) return { cards, links: [], result: none };
	let result = none;
	if (cards.some((c) => c.kind === "speech" && !c.labelled)) {
		const known = [
			...new Set([
				...cards.flatMap((c) => c.signposts.filter((s) => s.kind === "topic").map((s) => s.label)),
				...(await knownTopicLabels(supabase, userId)),
			]),
		];
		result = await labelCards(file, cards, complete, { knownTopics: known, signal: opts.signal });
		await saveCardLabels(supabase, file, cards, result.links);
	}
	return { cards, links: await loadCardLinks(supabase, file), result };
}

// ─── Reading by signpost ─────────────────────────────────────────────────────

export interface ScopeSignpost extends Signpost {
	cards: number;
	files: number;
	/** The strongest few cards under it. */
	notes: Array<{ id: string; provider: string; fileId: string; t0: number; t1: number; title?: string; text?: string; fileName?: string }>;
}

interface ScopeFileRef {
	provider: string;
	fileId: string;
	name?: string;
}

/**
 * The files of a set that have cards. A library reaches thousands of files
 * and only the ones that were transcribed or indexed have any, so signpost
 * reads ask about these alone.
 */
export async function filesWithCards<T extends { provider: string; fileId: string }>(supabase: SupabaseClient, files: readonly T[]): Promise<T[]> {
	if (files.length <= ID_CHUNK) return [...files];
	const providers = [...new Set(files.map((f) => f.provider))];
	const built = await allRows(
		(from, to) => supabase.from(BUILDS).select("provider, provider_file_id").in("provider", providers).gt("cards", 0).order("provider").order("provider_file_id").range(from, to),
		50000,
	);
	const have = new Set(built.map((r) => `${r.provider}\u0000${r.provider_file_id}`));
	return files.filter((f) => have.has(`${f.provider}\u0000${f.fileId}`));
}

export async function signpostRows(
	supabase: SupabaseClient,
	files: readonly ScopeFileRef[],
	kinds: readonly SignpostKind[],
	keys?: readonly string[],
): Promise<Array<{ card_id: string; provider: string; fileId: string; kind: SignpostKind; key: string; label: string }>> {
	const byProvider = new Map<string, string[]>();
	for (const f of await filesWithCards(supabase, files)) {
		const list = byProvider.get(f.provider);
		if (list) list.push(f.fileId);
		else byProvider.set(f.provider, [f.fileId]);
	}
	const out: Array<{ card_id: string; provider: string; fileId: string; kind: SignpostKind; key: string; label: string }> = [];
	for (const [provider, ids] of byProvider) {
		for (const part of chunked(ids.slice(0, 900), ID_CHUNK)) {
			let query = supabase
				.from(SIGNPOSTS)
				.select("card_id, provider_file_id, kind, key, label")
				.eq("provider", provider)
				.in("provider_file_id", part)
				.in("kind", [...kinds]);
			if (keys) query = query.in("key", [...keys].slice(0, 60));
			const data = await allRows((from, to) => query.order("card_id").order("kind").order("key").range(from, to), 12000);
			for (const row of data) {
				if (!isSignpostKind(row.kind)) continue;
				out.push({ card_id: String(row.card_id), provider, fileId: String(row.provider_file_id), kind: row.kind, key: String(row.key), label: String(row.label) });
			}
		}
	}
	return out;
}

export async function cardsById(supabase: SupabaseClient, ids: readonly string[]): Promise<Map<string, Card & { id: string; provider: string; fileId: string }>> {
	const out = new Map<string, Card & { id: string; provider: string; fileId: string }>();
	for (const part of chunked([...new Set(ids)], ID_CHUNK)) {
		const { data } = await supabase.from(CARDS).select("*").in("id", part);
		for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
			out.set(String(row.id), { ...cardOfRow(row), provider: String(row.provider), fileId: String(row.provider_file_id) });
		}
	}
	return out;
}

/** The signposts a set of files is filed under, the ones that span the most files first. */
export async function scopeSignposts(
	supabase: SupabaseClient,
	files: readonly ScopeFileRef[],
	opts: { kinds?: readonly SignpostKind[]; max?: number; aliases?: PersonAliases | null } = {},
): Promise<ScopeSignpost[]> {
	const raw = await signpostRows(supabase, files, opts.kinds ?? HUB_SIGNPOST_KINDS);
	const groups = new Map<string, { post: Signpost; cards: string[]; files: Set<string> }>();
	const counted = new Set<string>();
	for (const found of raw) {
		// Names and voices linked to one avatar are one signpost; a card under two of them counts once.
		const row = aliasSignpost(found, opts.aliases);
		if (counted.has(`${row.card_id}\u0000${row.kind}\u0000${row.key}`)) continue;
		counted.add(`${row.card_id}\u0000${row.kind}\u0000${row.key}`);
		// A voice nobody has named is one file's speaker, not a way in to a library.
		if (isUnnamedVoice(row)) continue;
		const id = `${row.kind}\u0000${row.key}`;
		const group = groups.get(id) ?? { post: { kind: row.kind, key: row.key, label: row.label }, cards: [], files: new Set<string>() };
		group.cards.push(row.card_id);
		group.files.add(`${row.provider}\u0000${row.fileId}`);
		groups.set(id, group);
	}
	const top = [...groups.values()]
		.filter((g) => g.cards.length >= 2)
		.sort((a, b) => b.files.size - a.files.size || b.cards.length - a.cards.length || a.post.label.localeCompare(b.post.label))
		.slice(0, opts.max ?? 12);
	const cards = await cardsById(supabase, top.flatMap((g) => g.cards.slice(0, 8)));
	const names = new Map(files.map((f) => [`${f.provider}\u0000${f.fileId}`, f.name]));
	return top.map((g) => ({
		...g.post,
		cards: g.cards.length,
		files: g.files.size,
		notes: g.cards
			.slice(0, 8)
			.map((id) => cards.get(id))
			.filter((c): c is Card & { id: string; provider: string; fileId: string } => !!c)
			.map((c) => ({
				id: noteId(c),
				provider: c.provider,
				fileId: c.fileId,
				t0: c.t0,
				t1: c.t1,
				title: c.summary,
				text: (c.text ?? c.label ?? "").slice(0, 200),
				fileName: names.get(`${c.provider}\u0000${c.fileId}`),
			})),
	}));
}

/**
 * What relates to a moment through the signposts its cards are filed under:
 * cards elsewhere in the scope that share a topic, a product, a logo or a
 * named person. Two cards under one signpost need no stored link.
 */
export async function relatedByCards(
	supabase: SupabaseClient,
	note: LinkNote & { fileName?: string },
	files: readonly ScopeFileRef[],
	limit = 12,
	aliases?: PersonAliases | null,
): Promise<RelatedNote[]> {
	const own = (await loadFileCards(supabase, note)).filter((c) => c.t0 < note.t1 && c.t1 > note.t0);
	const posts = new Map<string, Signpost>();
	// What to ask the table for: a linked avatar is asked for under every name and voice linked to it.
	const askKeys = new Set<string>();
	for (const card of own) {
		for (const found of card.signposts) {
			const s = aliasSignpost(found, aliases);
			if (!SIGNPOST_RULES[s.kind].relates) continue;
			if (isUnnamedVoice(s)) continue;
			posts.set(`${s.kind}\u0000${s.key}`, s);
			askKeys.add(found.key);
			if (s !== found) for (const [key, alias] of aliases ?? []) if (avatarSignpostKey(alias.avatarId) === s.key) askKeys.add(key);
		}
	}
	if (posts.size === 0) return [];
	const inScope = new Map(files.map((f) => [`${f.provider}\u0000${f.fileId}`, f]));
	inScope.set(`${note.provider}\u0000${note.fileId}`, { provider: note.provider, fileId: note.fileId, name: note.fileName });
	// Asked of the scope's files only, so another account's cards under the same words never come back.
	const hits: Array<{ card_id: string; provider: string; fileId: string; post: Signpost }> = [];
	const rows = await signpostRows(
		supabase,
		[...inScope.values()],
		[...new Set([...posts.values()].map((s) => s.kind))],
		[...askKeys],
	);
	for (const found of rows) {
		const row = aliasSignpost(found, aliases);
		const post = posts.get(`${row.kind}\u0000${row.key}`);
		if (post) hits.push({ card_id: row.card_id, provider: row.provider, fileId: row.fileId, post });
	}
	const shared = new Map<string, Signpost[]>();
	for (const hit of hits) {
		const under = shared.get(hit.card_id) ?? [];
		if (!under.includes(hit.post)) under.push(hit.post);
		shared.set(hit.card_id, under);
	}
	const ranked = [...shared.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, limit * 6);
	const cards = await cardsById(supabase, ranked.map(([id]) => id));
	const out: RelatedNote[] = [];
	const perFile = new Map<string, number>();
	for (const [id, under] of ranked) {
		const card = cards.get(id);
		if (!card || card.kind !== "speech") continue;
		const sameFile = card.provider === note.provider && card.fileId === note.fileId;
		if (sameFile && card.t0 < note.t1 && card.t1 > note.t0) continue;
		const fk = `${card.provider}\u0000${card.fileId}`;
		if ((perFile.get(fk) ?? 0) >= 3) continue;
		perFile.set(fk, (perFile.get(fk) ?? 0) + 1);
		const topic = under.some((s) => s.kind === "topic");
		out.push({
			note: { id: noteId(card), provider: card.provider, fileId: card.fileId, t0: card.t0, t1: card.t1, title: card.summary, text: (card.text ?? "").slice(0, 240), fileName: inScope.get(fk)?.name },
			kind: topic ? "topic" : "entity",
			strength: Math.min(0.9, 0.4 + under.length * 0.12),
			why: `Both are filed under ${under.slice(0, 3).map((s) => `"${s.label}"`).join(", ")}.`,
			outgoing: true,
			sameFile,
		});
		if (out.length >= limit) break;
	}
	return out;
}

// ─── Labels a browser tab sends ──────────────────────────────────────────────

export interface PostedCardLabel {
	t0: number;
	t1: number;
	summary?: string;
	role?: string;
	topics?: string[];
}

export interface PostedCardLink {
	a: { t0: number; t1: number };
	b: { t0: number; t1: number };
	kind: string;
	why?: string;
}

/**
 * Save labels a tab's model wrote. A label is kept only for a speech card the
 * file has and that no model has read yet; a link only when it is a typed
 * kind between two of the file's speech cards. A link sent without a
 * sentence says what the server's own labelling says of its kind
 * (labelCards), since none is saved without one.
 */
export async function acceptCardLabels(
	supabase: SupabaseClient,
	file: CardFile,
	labels: readonly PostedCardLabel[],
	links: readonly PostedCardLink[],
): Promise<{ labelled: number; links: number }> {
	const cards = (await loadFileCards(supabase, file)) as Card[];
	const speech = new Map(cards.filter((c) => c.kind === "speech").map((c) => [`${ms(c.t0)}-${ms(c.t1)}`, c]));
	const edge = (n: { t0?: unknown; t1?: unknown } | null | undefined) => `${ms(Number(n?.t0))}-${ms(Number(n?.t1))}`;
	let labelled = 0;
	for (const raw of labels.slice(0, 2000)) {
		const card = speech.get(edge(raw));
		const summary = typeof raw?.summary === "string" ? raw.summary.replace(/\s+/g, " ").trim().slice(0, 200) : "";
		if (!card || card.labelled || !summary) continue;
		card.summary = summary;
		if (isCardRole(raw.role)) card.role = raw.role;
		card.labelled = true;
		for (const topic of (Array.isArray(raw.topics) ? raw.topics : []).slice(0, 3)) {
			if (typeof topic === "string" && topic.trim()) addSignpost(card, signpost("topic", topic.trim().slice(0, 60)));
		}
		labelled += 1;
	}
	const kept: ClipLink[] = [];
	for (const raw of links.slice(0, 600)) {
		const a = speech.get(edge(raw?.a));
		const b = speech.get(edge(raw?.b));
		if (!a || !b || a === b || !isTypedLinkKind(raw.kind)) continue;
		const said = typeof raw.why === "string" ? raw.why.replace(/\s+/g, " ").trim().slice(0, 200) : "";
		const why = hasSentence(said) ? said : (LINK_SPECS[raw.kind].ofBoth ?? "");
		if (!hasSentence(why)) continue;
		kept.push({
			a: { provider: file.provider, fileId: file.fileId, t0: a.t0, t1: a.t1 },
			b: { provider: file.provider, fileId: file.fileId, t0: b.t0, t1: b.t1 },
			kind: raw.kind,
			strength: 0.8,
			why,
		});
	}
	if (labelled > 0 || kept.length > 0) await saveCardLabels(supabase, file, cards, kept);
	return { labelled, links: kept.length };
}
