/**
 * Clip links in the database: building a file's links when its ideas are
 * saved, and reading what relates to a note inside a scope.
 *
 * The table has no owner. A build draws its candidates only from files the
 * building user can reach, and a read shows a link only when the viewer can
 * reach both ends, so the same rows serve every account that shares a file.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type ReachGap, reachGaps, recentReachableKeys } from "@/lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "@/lib/media/search/types";
import { lookVectorsInRanges } from "@/lib/source/store/look";
import { matchSpeakers, type SpeakerVector } from "@/lib/source/store/people";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { isStoreUnavailable } from "@/lib/source/store/turbopuffer";
import { storedSpeakers } from "@/lib/source/vision/people-copy";
import { type CrossFileSegmentHit, searchSegmentsAcrossFiles } from "@/lib/source/vision/segments";
import { personAliases } from "@/lib/cards/people";
import { relatedByCardsRead, scopeSignpostsRead } from "@/lib/cards/signpost-read";
import { LINKS } from "@/lib/linking/registry";
import { hasSentence, NO_SUBJECT } from "@/lib/linking/stored";
import { addLooseFacts, tagFacts, typedFacts, voiceFacts, windowLookFacts } from "./facts";
import { keepTopLinks, looseLinks, meanVector, type TopicHub, topicHubs } from "./score";
import {
	conflictKey,
	keyInShape,
	LINK_TABLE as TABLE,
	type LinkTableShape,
	learnLinkTableShape,
	linkTableShape,
	PAIR_KEY,
	rowInShape,
	upsertLinkRows,
} from "./table";
import {
	type ClipLink,
	fileKey,
	isLinkKind,
	LINK_KINDS,
	type LinkKind,
	type LinkNote,
	type LinkNoteInfo,
	type LinkScope,
	noteId,
	noteKey,
	noteOverlap,
	type RelatedNote,
	sameFile,
} from "./types";
import { fileTranscript } from "@/lib/transcript/file";
import { storeReaderWanted } from "@/lib/source/store/read-flags";
import { storedLinkOrder } from "@/lib/source/store/read-order";

/** PostgREST returns at most this many rows per request (max_rows). */
const PAGE_ROWS = 1000;
/** Row ids per `.in("id", …)`, so request URLs stay short. */
const ROW_ID_CHUNK = 100;
/** How alike two voices' faces have to be to count as one speaker. */
const VOICE_MATCH_FLOOR = 0.75;
const VOICE_FILES_PER_NOTE = 6;
/** Files whose ideas one build or one read compares against. */
export const MAX_SCOPE_FILES = 300;
const ID_CHUNK = 150;
const TEXT_KEPT = 240;
/**
 * A look link across files wants a window this like the stretch. CLIP,
 * 2026-11-14: a stretch against its best window in a clip of the same footage
 * scored 0.994, against a clip of other shots 0.67 to 0.85; a still's best
 * frame in its own video was 0.948 or more for nine in ten, in another video
 * 0.905 at the ninetieth percentile.
 */
const LOOK_HIT_FLOOR = 0.93;
const LOOK_HITS_PER_NOTE = 3;

export interface ScopeFile {
	provider: string;
	fileId: string;
	name?: string;
	/** What a player or a render needs to open the file, when the listing had it. */
	sourceId?: string;
	url?: string;
}

function chunked<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

function ms(sec: number): number {
	return Math.round(sec * 1000);
}

function short(text: string | undefined, max = TEXT_KEPT): string | null {
	const t = (text ?? "").replace(/\s+/g, " ").trim();
	return t ? t.slice(0, max) : null;
}

// ─── Scope ───────────────────────────────────────────────────────────────────

/** Which reachable files a scope covers. */
export function filesInScope(keys: Iterable<ReachableKey>, _scope: LinkScope): ScopeFile[] {
	const out: ScopeFile[] = [];
	for (const key of keys) {
		// A pipeline's keys arrive already narrowed to its selection.
		out.push({
			provider: key.provider,
			fileId: key.fileId,
			name: key.name,
			...(key.sourceId ? { sourceId: key.sourceId } : {}),
			...(key.url ? { url: key.url } : {}),
		});
	}
	return out;
}

export async function scopeFiles(
	supabase: SupabaseClient,
	userId: string,
	scope: LinkScope,
): Promise<ScopeFile[]> {
	const reach = await recentReachableKeys(supabase, userId, scope.kind === "pipeline" ? { pipelineId: scope.pipelineId } : {});
	return filesInScope(reach.keys.values(), scope);
}

// ─── Notes ───────────────────────────────────────────────────────────────────

/** A file's saved clip ideas as notes. Joined ideas and whole-file ideas are not moments. */
export function ideaNotes(
	file: { provider: string; fileId: string; name?: string },
	ideas: unknown,
): LinkNoteInfo[] {
	if (!Array.isArray(ideas)) return [];
	const out: LinkNoteInfo[] = [];
	for (const raw of ideas) {
		if (!raw || typeof raw !== "object") continue;
		const idea = raw as Record<string, unknown>;
		if (Array.isArray(idea.spans) || idea.isFullVideo === true) continue;
		const t0 = Number(idea.start_sec);
		const t1 = Number(idea.end_sec);
		if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 - t0 < 1) continue;
		const score = Number(idea.score);
		out.push({
			provider: file.provider,
			fileId: file.fileId,
			t0,
			t1,
			title: typeof idea.title === "string" ? idea.title : undefined,
			text: typeof idea.text === "string" ? idea.text.slice(0, 1200) : undefined,
			score: Number.isFinite(score) ? score : undefined,
			fileName: file.name,
		});
	}
	return out;
}

/** Run `task` over `items`, a few at a time. */
async function pooled<T, R>(items: readonly T[], size: number, task: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(task))));
	return out;
}

/** Most files one scope is checked for ideas. */
const MAX_SCOPE_LISTED = 6000;

/**
 * The saved ideas of a scope's files, as notes. Every file is first checked
 * for ideas (ids only), so the limit on how many are compared counts files
 * that have some, not files that happen to come first. A read that fails
 * leaves its files out and sets `failed`: a list to show can do without them,
 * a build that replaces links cannot. `leftOut` are the files past the
 * limits: never checked (past MAX_SCOPE_LISTED), or with ideas that were not
 * compared (past MAX_SCOPE_FILES). Nothing is known of their ideas; every
 * other file's ideas were read, or it has none.
 */
export async function loadIdeaNotes(
	supabase: SupabaseClient,
	files: readonly ScopeFile[],
): Promise<{ notes: LinkNoteInfo[]; analysed: number; truncated: boolean; failed: boolean; leftOut: ScopeFile[] }> {
	let failed = false;
	const byProvider = new Map<string, ScopeFile[]>();
	for (const f of files.slice(0, MAX_SCOPE_LISTED)) {
		const list = byProvider.get(f.provider);
		if (list) list.push(f);
		else byProvider.set(f.provider, [f]);
	}
	const jobs: Array<{ provider: string; ids: string[] }> = [];
	for (const [provider, list] of byProvider) {
		for (const ids of chunked(list.map((f) => f.fileId), ID_CHUNK)) jobs.push({ provider, ids });
	}
	const found = await pooled(jobs, 6, async ({ provider, ids }) => {
		const { data, error } = await supabase
			.from("external_media_transcripts")
			.select("provider_file_id")
			.eq("provider", provider)
			.in("provider_file_id", ids)
			.eq("clip_analysis_status", "done");
		if (error || !Array.isArray(data)) {
			failed = true;
			return [] as Array<{ provider: string; fileId: string }>;
		}
		return (data as Array<{ provider_file_id?: string }>).map((row) => ({ provider, fileId: String(row.provider_file_id ?? "") }));
	});
	// In the order the scope listed them, which puts the asked-about file first.
	const has = new Set(found.flat().map((f) => fileKey(f.provider, f.fileId)));
	const withIdeas = files.filter((f) => has.has(fileKey(f.provider, f.fileId)));
	const compared = withIdeas.slice(0, MAX_SCOPE_FILES);
	const names = new Map(compared.map((f) => [fileKey(f.provider, f.fileId), f.name]));
	const loads: Array<{ provider: string; ids: string[] }> = [];
	const comparedBy = new Map<string, string[]>();
	for (const f of compared) {
		const list = comparedBy.get(f.provider);
		if (list) list.push(f.fileId);
		else comparedBy.set(f.provider, [f.fileId]);
	}
	for (const [provider, ids] of comparedBy) for (const part of chunked(ids, 60)) loads.push({ provider, ids: part });
	const loaded = await pooled(loads, 4, async ({ provider, ids }) => {
		const { data, error } = await fileTranscript(supabase, "external_media_transcripts", "provider_file_id, filename, clip_analysis_json")
			.eq("provider", provider)
			.in("provider_file_id", ids);
		if (error || !Array.isArray(data)) {
			failed = true;
			return [] as LinkNoteInfo[];
		}
		return (data as Array<Record<string, unknown>>).flatMap((row) => {
			const fileId = String(row.provider_file_id ?? "");
			return ideaNotes(
				{ provider, fileId, name: names.get(fileKey(provider, fileId)) ?? (typeof row.filename === "string" ? row.filename : undefined) },
				row.clip_analysis_json,
			);
		});
	});
	return {
		notes: loaded.flat(),
		analysed: withIdeas.length,
		truncated: withIdeas.length > MAX_SCOPE_FILES || files.length > MAX_SCOPE_LISTED,
		failed,
		leftOut: [...withIdeas.slice(MAX_SCOPE_FILES), ...files.slice(MAX_SCOPE_LISTED)],
	};
}

/**
 * Every row of one read, a page at a time in the order the read sets: a read
 * of more rows than one answer holds gets them all, not the first 1,000 in
 * no order. Throws the first error.
 */
async function everyRow<T>(
	what: string,
	page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
	const out: T[] = [];
	for (let from = 0; ; from += PAGE_ROWS) {
		const { data, error } = await page(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(`${what}: ${error.message}`);
		if (!Array.isArray(data)) throw new Error(`${what}: no rows`);
		out.push(...(data as T[]));
		if (data.length < PAGE_ROWS) return out;
	}
}

/**
 * People, logos and products tagged inside each note's stretch. False when
 * the tags were not read: the notes then have none, and that says nothing
 * about what they show.
 */
async function attachEntities(
	supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	notes: LinkNoteInfo[],
): Promise<boolean> {
	let data: Array<{ t_sec?: number; label?: string; kind?: string }>;
	try {
		// Every tag of the file: a long one has thousands, and the ones a note covers can be anywhere.
		data = await everyRow("source_entity_tags", (from, to) =>
			supabase
				.from("source_entity_tags")
				.select("t_sec, label, kind")
				.eq("provider", file.provider)
				.eq("provider_file_id", file.fileId)
				.order("id")
				.range(from, to),
		);
	} catch (e) {
		passLeft("the entity tags", "entity", e);
		return false;
	}
	for (const note of notes) {
		const labels = new Set<string>();
		const kinds: Record<string, string> = {};
		for (const row of data) {
			const t = Number(row.t_sec);
			if (!row.label || t < note.t0 - 0.5 || t > note.t1 + 0.5) continue;
			labels.add(row.label);
			// What a link's subject names the tag as (facts.ts tagSubject).
			const key = row.label.toLowerCase().replace(/\s+/g, " ").trim();
			if (typeof row.kind === "string" && !kinds[key]) kinds[key] = row.kind;
		}
		if (labels.size > 0) {
			note.entities = [...labels].slice(0, 12);
			if (Object.keys(kinds).length > 0) note.entityKinds = kinds;
		}
	}
	return true;
}

/**
 * The mean sentence-window vector each note covers (CLIP; what the stretch
 * looks like). False when the source store did not answer: the notes then have
 * no vectors, and that says nothing about how they look.
 */
async function attachEmbeddings(
	_supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	notes: LinkNoteInfo[],
): Promise<boolean> {
	try {
		const vectors = await lookVectorsInRanges(file, notes.map((n) => ({ t0: n.t0, t1: n.t1 })), 24);
		notes.forEach((note, i) => {
			note.embedding = meanVector(vectors[i] ?? []);
		});
		return true;
	} catch (e) {
		passLeft("the window vectors", "look", e);
		return false;
	}
}

/**
 * Log a pass whose kind of link a build leaves as it was: skipped when the
 * store's breaker held the read back (lib/source/store/turbopuffer.ts), failed
 * otherwise. A server with no store key (a local run) says nothing.
 */
function passLeft(what: string, kind: string, e: unknown): void {
	if (isStoreUnavailable(e) && e.retryAt === null) return;
	const how = isStoreUnavailable(e) ? "skipped (store unavailable)" : "failed";
	console.warn(`[clip-links] ${what} ${how}; the file's ${kind} links are left as they were:`, e instanceof Error ? e.message : e);
}

/** The note a moment falls in, or a few seconds around it when no idea covers it. */
function noteAt(
	candidates: readonly LinkNoteInfo[],
	provider: string,
	fileId: string,
	t0: number,
	t1: number,
): LinkNoteInfo {
	const mid = (t0 + t1) / 2;
	const inside = candidates.find(
		(c) => c.provider === provider && c.fileId === fileId && mid >= c.t0 && mid <= c.t1,
	);
	if (inside) return inside;
	const from = Math.max(0, Math.min(t0, mid - 4));
	return { provider, fileId, t0: from, t1: Math.max(t1, from + 8) };
}

// ─── Build ───────────────────────────────────────────────────────────────────

export interface TypedPair {
	a: LinkNoteInfo;
	b: LinkNoteInfo;
}

/** Decides how pairs relate; the box job passes one that asks its model (typed.ts). */
export type TypePairsFn = (pairs: TypedPair[]) => Promise<ClipLink[]>;

/**
 * A pass of a build, as `unchanged` names it: the words (topic and same-point
 * links), the tags (entity), the look and the voices (speaker), which need no
 * model, and the typed links a model makes.
 */
export type LinkPass = "topic" | "entity" | "look" | "speaker" | "typed";

export interface BuildLinksResult {
	notes: number;
	candidates: number;
	links: number;
	typed: number;
	/**
	 * Passes that did not answer this time (a database read for entity and
	 * speaker links, the source store for look and speaker links, the model
	 * for typed ones): the file's saved links of that kind were left as they
	 * were. A build that could not read the file's ideas or all of the other
	 * files' names every pass and changed nothing; so does one whose write
	 * failed, which leaves every earlier link (some new ones may stand beside
	 * them), and one whose list of the user's files had a source that failed
	 * (`reachGaps`). Absent when every pass answered.
	 */
	unchanged?: LinkPass[];
	/**
	 * The user's files were not all listed (lib/media/search/reachable.ts
	 * `gaps`). A source that failed (My Files during a HighLevel rate limit):
	 * no earlier link was removed, since a link to one of its files would
	 * look stale, and every pass is in `unchanged`; new links were still
	 * written. A source that was cut: links to files left out of the list
	 * were kept. Absent when the list was whole.
	 */
	reachGaps?: ReachGap[];
	/**
	 * Earlier links kept although this build did not make them again, because
	 * it did not look at their other end: a file past the limits on how many
	 * files a build compares, or one a cut list left out. Absent when none.
	 */
	held?: number;
}

/** The pairs worth a typed look: the strongest loose links, then neighbours in the file. */
export function pairsToType(
	notes: readonly LinkNoteInfo[],
	candidates: readonly LinkNoteInfo[],
	loose: readonly ClipLink[],
	max = 12,
): TypedPair[] {
	const byKey = new Map<string, LinkNoteInfo>();
	for (const n of [...candidates, ...notes]) byKey.set(noteKey(n), n);
	const out: TypedPair[] = [];
	const seen = new Set<string>();
	const add = (a: LinkNoteInfo | undefined, b: LinkNoteInfo | undefined) => {
		if (!a || !b || !a.text || !b.text) return;
		const key = [noteKey(a), noteKey(b)].sort().join("|");
		if (seen.has(key) || out.length >= max) return;
		seen.add(key);
		out.push({ a, b });
	};
	const wordy = loose
		.filter((l) => l.kind === "topic" || l.kind === "same_point")
		.sort((x, y) => y.strength - x.strength);
	for (const link of wordy.slice(0, Math.ceil(max * 0.7))) add(byKey.get(noteKey(link.a)), byKey.get(noteKey(link.b)));
	const inOrder = [...notes].sort((x, y) => x.t0 - y.t0);
	for (let i = 0; i + 1 < inOrder.length; i++) add(inOrder[i], inOrder[i + 1]);
	return out;
}

/**
 * A link as a row of the table, with its subject and evidence (left out by
 * table.ts while the table has no such columns). Null for a link that does
 * not say why: one is never saved.
 */
function rowOf(link: ClipLink, info: Map<string, LinkNoteInfo>): Record<string, unknown> | null {
	if (!hasSentence(link.why)) return null;
	const a = info.get(noteKey(link.a));
	const b = info.get(noteKey(link.b));
	return {
		a_provider: link.a.provider,
		a_file_id: link.a.fileId,
		a_t0_ms: ms(link.a.t0),
		a_t1_ms: ms(link.a.t1),
		a_title: short(a?.title, 160),
		a_text: short(a?.text),
		b_provider: link.b.provider,
		b_file_id: link.b.fileId,
		b_t0_ms: ms(link.b.t0),
		b_t1_ms: ms(link.b.t1),
		b_title: short(b?.title, 160),
		b_text: short(b?.text),
		kind: link.kind,
		strength: Math.round(link.strength * 1000) / 1000,
		why: link.why.slice(0, 240),
		subject: link.subject ?? NO_SUBJECT,
		evidence: link.evidence ?? null,
		origin: "auto",
		owner_id: "",
		basis: "idea",
	};
}

// ─── The same voice in other files ───────────────────────────────────────────

interface VoiceTurn {
	voice: number;
	start: number;
	end: number;
}

/** The voice that talks for most of a stretch, or null when no turn covers it. */
export function dominantVoice(turns: readonly VoiceTurn[], t0: number, t1: number): number | null {
	const seconds = new Map<number, number>();
	for (const t of turns) {
		const shared = Math.min(t.end, t1) - Math.max(t.start, t0);
		if (shared > 0) seconds.set(t.voice, (seconds.get(t.voice) ?? 0) + shared);
	}
	let best: number | null = null;
	let most = 0;
	for (const [voice, sec] of seconds) {
		if (sec > most) {
			best = voice;
			most = sec;
		}
	}
	return most >= Math.min(2, (t1 - t0) * 0.3) ? best : null;
}

async function loadTurns(supabase: SupabaseClient, provider: string, fileIds: string[]): Promise<Map<string, VoiceTurn[]>> {
	const out = new Map<string, VoiceTurn[]>();
	for (const ids of chunked(fileIds, 40)) {
		// Every turn, a page at a time: a long talk has thousands. A read that
		// failed throws, since it is not "nobody talks there": the file's
		// speaker links would all go.
		const rows = await everyRow<Record<string, unknown>>("source_speaker_turns", (from, to) =>
			supabase
				.from("source_speaker_turns")
				.select("provider_file_id, voice, start_sec, end_sec")
				.eq("provider", provider)
				.in("provider_file_id", ids)
				.order("id")
				.range(from, to),
		);
		for (const row of rows) {
			const id = String(row.provider_file_id ?? "");
			const turn = { voice: Number(row.voice), start: Number(row.start_sec), end: Number(row.end_sec) };
			if (!Number.isFinite(turn.voice) || !(turn.end > turn.start)) continue;
			const list = out.get(id);
			if (list) list.push(turn);
			else out.set(id, [turn]);
		}
	}
	return out;
}

/**
 * Speaker links across files. Nobody is named in the index, so "the same
 * speaker" is two voices whose faces match: the speakers pass keeps, per
 * voice per file, the face whose mouth moved while it talked, and those live
 * in the source store (lib/source/store/people.ts). A note is linked to the
 * strongest ideas the same voice speaks in other files.
 */
export async function speakerLinks(
	supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	notes: LinkNoteInfo[],
	candidates: readonly LinkNoteInfo[],
): Promise<ClipLink[]> {
	const own = await storedSpeakers(supabase, file);
	if (own.length === 0) return [];
	const ownTurns = (await loadTurns(supabase, file.provider, [file.fileId])).get(file.fileId) ?? [];
	const noteVoice = new Map<string, number>();
	for (const n of notes) {
		const voice = dominantVoice(ownTurns, n.t0, n.t1);
		if (voice != null) {
			noteVoice.set(noteKey(n), voice);
			if (!n.speaker) n.speaker = `Speaker ${voice + 1}`;
		}
	}
	if (noteVoice.size === 0) return [];

	// The other files that have ideas to link to.
	const byProvider = new Map<string, Set<string>>();
	for (const c of candidates) {
		if (c.provider === file.provider && c.fileId === file.fileId) continue;
		const set = byProvider.get(c.provider);
		if (set) set.add(c.fileId);
		else byProvider.set(c.provider, new Set([c.fileId]));
	}
	const others = [...byProvider].flatMap(([provider, ids]) => [...ids].slice(0, MAX_SCOPE_FILES).map((fileId) => ({ provider, fileId })));
	if (others.length === 0) return [];
	/** own voice → matching voices elsewhere, best first. */
	const matches = new Map<number, Array<{ provider: string; fileId: string; voice: number; score: number }>>();
	// Faces one pass matched are compared only with faces the same pass matched.
	const byModel = new Map<string, SpeakerVector[]>();
	for (const v of own) byModel.set(v.model, [...(byModel.get(v.model) ?? []), v]);
	for (const [model, mine] of byModel) {
		const found = await matchSpeakers(
			mine.map((v) => v.embedding),
			others,
			VOICE_MATCH_FLOOR,
			{ model, limit: VOICE_FILES_PER_NOTE },
		);
		mine.forEach((v, i) => {
			if (found[i].length) matches.set(v.voice, found[i]);
		});
	}
	if (matches.size === 0) return [];

	const wanted = new Map<string, Set<string>>();
	for (const list of matches.values()) {
		for (const m of list.slice(0, VOICE_FILES_PER_NOTE)) {
			const set = wanted.get(m.provider);
			if (set) set.add(m.fileId);
			else wanted.set(m.provider, new Set([m.fileId]));
		}
	}
	const turnsByFile = new Map<string, VoiceTurn[]>();
	for (const [provider, ids] of wanted) {
		for (const [fileId, turns] of await loadTurns(supabase, provider, [...ids])) turnsByFile.set(fileKey(provider, fileId), turns);
	}

	const links: ClipLink[] = [];
	for (const note of notes) {
		const voice = noteVoice.get(noteKey(note));
		if (voice == null) continue;
		for (const m of (matches.get(voice) ?? []).slice(0, VOICE_FILES_PER_NOTE)) {
			const turns = turnsByFile.get(fileKey(m.provider, m.fileId)) ?? [];
			const theirs = candidates
				.filter((c) => c.provider === m.provider && c.fileId === m.fileId && dominantVoice(turns, c.t0, c.t1) === m.voice)
				.sort((x, y) => (y.score ?? 0) - (x.score ?? 0))
				.slice(0, 2);
			for (const other of theirs) {
				const noteFirst = noteKey(note) <= noteKey(other);
				const [a, b] = noteFirst ? [note, other] : [other, note];
				links.push({
					a,
					b,
					kind: "speaker",
					strength: Math.min(1, 0.5 + (m.score - VOICE_MATCH_FLOOR) / (1 - VOICE_MATCH_FLOOR) / 2),
					why: "The same voice is talking in both.",
					// The voices in the order of the link's ends.
					...(noteFirst ? voiceFacts(voice, m.voice, m.score) : voiceFacts(m.voice, voice, m.score)),
				});
			}
		}
	}
	return links;
}

/**
 * Work out and save every link of one file's ideas, replacing what was saved
 * for it. Candidates are the ideas of files `userId` can reach. Loose links
 * need no model; `typePairs` adds the typed ones when the caller has a model.
 * Never throws: links are an extra, and a failed build leaves the old rows.
 *
 * A kind is replaced only when its pass answered. Look and speaker links come
 * from the source store: when it does not answer (its breaker holds reads, a
 * request fails or times out), the file's saved look or speaker links stay as
 * they were and none of that kind is written, rather than all of them being
 * removed with nothing in their place. Entity links stay the same way when
 * the file's tags or the tag search are not read, speaker links when the
 * turns are not, and typed links when `typePairs` throws. Every pass links to
 * the other files' ideas, so a build that cannot read the file's ideas or all
 * of theirs changes nothing. The new links are written before the earlier
 * ones go (replaceFileLinks): a write that fails leaves every earlier link.
 *
 * An earlier link goes only when the build looked at its other end and did
 * not link to it again: a link is not stale because its other file was not
 * listed or not compared. So when a source of the user's files failed (the
 * list is not every file they can reach), no earlier link goes at all; when
 * a source was cut, links to files not on the list stay; and links to a
 * file past the build's limits (MAX_SCOPE_FILES files compared,
 * MAX_SCOPE_LISTED checked for ideas) stay, unless the note at this file's
 * end is no longer one of its ideas. `held` counts what stayed that way.
 */
export async function rebuildFileLinks(
	supabase: SupabaseClient,
	userId: string,
	file: { provider: string; fileId: string; name?: string },
	opts: {
		ideas?: unknown;
		typePairs?: TypePairsFn;
		/** Told the pairs worth typing when no model is at hand here, so a caller with one can type them and call again. */
		onPairs?: (pairs: TypedPair[]) => void;
	} = {},
	deps: { listReachableKeys?: typeof recentReachableKeys } = {},
): Promise<BuildLinksResult> {
	const empty: BuildLinksResult = { notes: 0, candidates: 0, links: 0, typed: 0 };
	/** A build that changed nothing: every pass is named. */
	const leftAsWas: BuildLinksResult = {
		...empty,
		unchanged: ["topic", "entity", "look", "speaker", ...(opts.typePairs ? (["typed"] as const) : [])],
	};
	try {
		let ideas = opts.ideas;
		if (ideas === undefined) {
			const { data, error } = await fileTranscript(supabase, "external_media_transcripts", "clip_analysis_json, filename")
				.eq("provider", file.provider)
				.eq("provider_file_id", file.fileId)
				.maybeSingle();
			// A read that failed is not "no ideas", which removes every link of the file.
			if (error) {
				console.warn("[clip-links] the file's ideas were not read; its links are left as they were:", error.message);
				return leftAsWas;
			}
			ideas = (data as { clip_analysis_json?: unknown } | null)?.clip_analysis_json;
		}
		const notes = ideaNotes(file, ideas);
		if (notes.length === 0) {
			await deleteFileLinks(supabase, file);
			await recordsAfterPass(supabase, [file], "links");
			return empty;
		}
		/** Kinds whose pass did not answer this time: their saved links are left as they are. */
		const notRebuilt = new Set<LinkKind>();
		const [tagged, embedded] = await Promise.all([attachEntities(supabase, file, notes), attachEmbeddings(supabase, file, notes)]);
		if (!tagged) notRebuilt.add("entity");
		if (!embedded) notRebuilt.add("look");

		const reach = await (deps.listReachableKeys ?? recentReachableKeys)(supabase, userId, {});
		const self = reachableKeyOf(file.provider, file.fileId);
		const others: ScopeFile[] = [];
		for (const [key, value] of reach.keys) {
			if (key === self) continue;
			others.push({ provider: value.provider, fileId: value.fileId, name: value.name });
		}
		const { notes: candidates, failed, leftOut } = await loadIdeaNotes(supabase, others);
		// Every pass links to the other files' ideas: with some unread, the links to those files would all go.
		if (failed) {
			console.warn("[clip-links] the other files' ideas were not all read; the file's links are left as they were");
			return { ...leftAsWas, notes: notes.length };
		}
		// Tag and look searches take a file list; the files with ideas first, then the rest, up to the limit.
		const withIdeas = new Set(candidates.map((c) => fileKey(c.provider, c.fileId)));
		const scoped = [
			...others.filter((f) => withIdeas.has(fileKey(f.provider, f.fileId))),
			...others.filter((f) => !withIdeas.has(fileKey(f.provider, f.fileId))),
		].slice(0, MAX_SCOPE_FILES);
		const removal = removalRule(file, notes, {
			reach,
			gaps: reachGaps(reach),
			ideasLeftOut: leftOut,
			searched: scoped,
		});

		const links = looseLinks(notes, candidates);
		/** The links worked out from words, tags and looks: their subjects come from relate() once the strongest are kept. */
		const loose = new Set(links);
		const info = new Map<string, LinkNoteInfo>();
		for (const n of [...candidates, ...notes]) info.set(noteKey(n), n);
		const ordered = (a: LinkNote, b: LinkNote): [LinkNote, LinkNote] => (noteKey(a) <= noteKey(b) ? [a, b] : [b, a]);

		// The same people, logos and products in other files.
		const labels = [...new Set(notes.flatMap((n) => n.entities ?? []))].slice(0, 12);
		if (labels.length > 0 && scoped.length > 0) {
			const { data, error } = await supabase.rpc("search_tags", {
				p_providers: scoped.map((f) => f.provider),
				p_file_ids: scoped.map((f) => f.fileId),
				p_terms: labels,
				p_from: null,
				p_to: null,
				p_limit: 120,
			});
			if (error) {
				passLeft("the tag search", "entity", error.message);
				notRebuilt.add("entity");
			}
			const perNote = new Map<string, number>();
			for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
				const label = String(row.label ?? "");
				const t = Number(row.t_sec);
				if (!label || !Number.isFinite(t)) continue;
				const other = noteAt(candidates, String(row.provider ?? ""), String(row.file_id ?? ""), t, t);
				const tag = typeof row.kind === "string" && row.kind ? { label, kind: row.kind } : { label };
				for (const note of notes) {
					if (!note.entities?.some((e) => e.toLowerCase() === label.toLowerCase())) continue;
					const count = perNote.get(noteKey(note)) ?? 0;
					if (count >= 6) continue;
					const [a, b] = ordered(note, other);
					if (links.some((l) => l.kind === "entity" && noteKey(l.a) === noteKey(a) && noteKey(l.b) === noteKey(b))) continue;
					perNote.set(noteKey(note), count + 1);
					info.set(noteKey(other), other);
					links.push({ a, b, kind: "entity", strength: 0.6, why: `Both show ${label}.`, ...tagFacts([tag], { at: Math.round(t * 1000) / 1000 }) });
				}
			}
		}

		// Stretches that look alike, in other files. A file with no windows finds
		// nothing; a search the store does not answer stops the pass, since none
		// of its look links are written then.
		if (scoped.length > 0 && !notRebuilt.has("look")) {
			for (const note of notes) {
				if (!note.embedding) continue;
				let hits: CrossFileSegmentHit[];
				try {
					hits = await searchSegmentsAcrossFiles({
						supabase,
						providers: scoped.map((f) => f.provider),
						fileIds: scoped.map((f) => f.fileId),
						embedding: note.embedding,
						limit: 12,
					});
				} catch (e) {
					passLeft("a look-alike search", "look", e);
					notRebuilt.add("look");
					break;
				}
				const files = new Set<string>();
				for (const hit of hits) {
					if (hit.score < LOOK_HIT_FLOOR || files.size >= LOOK_HITS_PER_NOTE) break;
					const fk = reachableKeyOf(hit.provider, hit.fileId);
					if (files.has(fk)) continue;
					files.add(fk);
					const other = noteAt(candidates, hit.provider, hit.fileId, hit.t0, hit.t1);
					info.set(noteKey(other), other);
					const [a, b] = ordered(note, other);
					links.push({
						a,
						b,
						kind: "look",
						strength: Math.min(1, 0.5 + (hit.score - LOOK_HIT_FLOOR) / (1 - LOOK_HIT_FLOOR) / 2),
						why: "The two stretches look alike.",
						...windowLookFacts(hit),
					});
				}
			}
		}

		// No voices, or none that match, is an answer: no speaker links. A store that does not answer is not.
		try {
			links.push(...(await speakerLinks(supabase, file, notes, candidates)));
		} catch (e) {
			passLeft("the voices", "speaker", e);
			notRebuilt.add("speaker");
		}

		// A kind left as it was takes no place from the others.
		const kept = keepTopLinks(links.filter((l) => !notRebuilt.has(l.kind)), { of: notes });
		let typed: ClipLink[] = [];
		let typedRebuilt = false;
		const pairs = opts.typePairs || opts.onPairs ? pairsToType(notes, candidates, kept) : [];
		opts.onPairs?.(pairs);
		if (opts.typePairs) {
			try {
				typed = await opts.typePairs(pairs);
				typedRebuilt = true;
			} catch (e) {
				console.warn("[clip-links] the pairs were not typed; the file's typed links are left as they were:", e instanceof Error ? e.message : e);
			}
		}

		// What each kept link is about and what it was made from (facts.ts): the loose ones from relate(), with
		// word rarity over the set looseLinks weighed; the typed ones are a model's reading of the pair.
		addLooseFacts(
			kept.filter((l) => loose.has(l)),
			[...notes, ...candidates],
		);
		for (const link of typed) if (link.subject === undefined) Object.assign(link, typedFacts());

		const rows = new Map<string, Record<string, unknown>>();
		let refused = 0;
		for (const link of [...kept, ...typed]) {
			if (!isLinkKind(link.kind)) continue;
			const row = rowOf(link, info);
			if (!row) {
				refused += 1;
				continue;
			}
			rows.set(`${noteKey(link.a)}|${noteKey(link.b)}|${link.kind}`, row);
		}
		if (refused > 0) console.warn(`[clip-links] ${refused} link(s) that do not say why were not saved`);
		// Only now, with every replacement worked out, are the kinds that answered replaced.
		const { held } = await replaceFileLinks(supabase, file, [...rows.values()], {
			keepTyped: !typedRebuilt,
			keep: notRebuilt,
			mayRemove: removal.mayRemove,
		});
		// A link record has both ends in one file: only this file's records can change.
		await recordsAfterPass(supabase, [file], "links");
		const unchanged: LinkPass[] = [];
		if (removal.removesNothing) {
			// A source of the user's files failed: no earlier link of any kind went.
			unchanged.push(...(leftAsWas.unchanged ?? []));
		} else {
			if (notRebuilt.has("entity")) unchanged.push("entity");
			if (notRebuilt.has("look")) unchanged.push("look");
			if (notRebuilt.has("speaker")) unchanged.push("speaker");
			if (opts.typePairs && !typedRebuilt) unchanged.push("typed");
		}
		if (removal.gaps.length > 0) {
			console.warn(
				`[clip-links] the user's files were not all listed (${removal.gaps.map((g) => `${g.source} ${g.how}: ${g.reason}`).join("; ")}); ${
					removal.removesNothing ? "no earlier link was removed" : "links to files not listed were kept"
				}`,
			);
		}
		return {
			notes: notes.length,
			candidates: candidates.length,
			links: rows.size,
			typed: typed.length,
			...(unchanged.length ? { unchanged } : {}),
			...(removal.gaps.length > 0 ? { reachGaps: removal.gaps } : {}),
			...(held > 0 ? { held } : {}),
		};
	} catch (err) {
		// A read or a write failed: no earlier link was removed (replaceFileLinks).
		console.warn("[clip-links] build skipped; the file's links are left as they were", err);
		return leftAsWas;
	}
}

/** One end of a link as the table holds it. */
function rowEnd(row: Record<string, unknown>, p: "a" | "b"): LinkNote {
	return {
		provider: String(row[`${p}_provider`] ?? ""),
		fileId: String(row[`${p}_file_id`] ?? ""),
		t0: Number(row[`${p}_t0_ms`]) / 1000,
		t1: Number(row[`${p}_t1_ms`]) / 1000,
	};
}

/**
 * Which of a file's earlier built links a build may remove when it did not
 * make them again: only those whose other end it looked at. That is the file
 * itself; for entity and look links, a file its tag and look searches
 * covered (`searched`); for the others, a file whose ideas it compared or
 * found to have none (every file but `ideasLeftOut`); and, when every source
 * of the user's files answered whole, a file they no longer reach. A link
 * whose note at this file's end is no longer one of its ideas goes whatever
 * its other end. When a source failed nothing goes: the list is not every
 * file the user can reach, and the ideas compared are not all of theirs.
 */
function removalRule(
	file: { provider: string; fileId: string },
	notes: readonly LinkNoteInfo[],
	o: {
		reach: { keys: ReadonlyMap<string, unknown> };
		gaps: ReachGap[];
		ideasLeftOut: readonly ScopeFile[];
		searched: readonly ScopeFile[];
	},
): { gaps: ReachGap[]; removesNothing: boolean; mayRemove: (row: Record<string, unknown>) => boolean } {
	const removesNothing = o.gaps.some((g) => g.how === "failed");
	if (removesNothing) return { gaps: o.gaps, removesNothing, mayRemove: () => false };
	const listedWhole = o.gaps.length === 0;
	const self = reachableKeyOf(file.provider, file.fileId);
	const ideas = new Set(notes.map(noteKey));
	const notCompared = new Set(o.ideasLeftOut.map((f) => reachableKeyOf(f.provider, f.fileId)));
	const searched = new Set(o.searched.map((f) => reachableKeyOf(f.provider, f.fileId)));
	const mayRemove = (row: Record<string, unknown>): boolean => {
		const a = rowEnd(row, "a");
		const b = rowEnd(row, "b");
		const aHere = reachableKeyOf(a.provider, a.fileId) === self;
		const bHere = reachableKeyOf(b.provider, b.fileId) === self;
		// The note at this file's end is no longer an idea: no build makes the link again.
		if ((aHere && !ideas.has(noteKey(a))) || (bHere && !ideas.has(noteKey(b)))) return true;
		if (aHere && bHere) return true;
		const there = aHere ? b : a;
		const other = reachableKeyOf(there.provider, there.fileId);
		// Not on the list: no longer theirs, unless the list was cut and it is in the part left out.
		if (!o.reach.keys.has(other)) return listedWhole;
		return row.kind === "entity" || row.kind === "look" ? searched.has(other) : !notCompared.has(other);
	};
	return { gaps: o.gaps, removesNothing, mayRemove };
}

/** Kinds a build without a model can make again; the others took a model call and are kept. */
const REBUILT_WITHOUT_MODEL: readonly LinkKind[] = ["topic", "entity", "speaker", "look", "same_point"];

/**
 * The kinds of a file's built links a build replaces: every kind (null), or
 * with `keepTyped` only the kinds a build without a model makes again. `keep`
 * spares the kinds a build did not make again (their pass did not answer).
 */
function replacedKinds(opts: { keepTyped?: boolean; keep?: Iterable<LinkKind> }): LinkKind[] | null {
	const keep = new Set(opts.keep ?? []);
	const from: readonly LinkKind[] | null = opts.keepTyped ? REBUILT_WITHOUT_MODEL : keep.size ? LINK_KINDS : null;
	return from ? from.filter((k) => !keep.has(k)) : null;
}

/**
 * Remove a file's built links, at either end, of the kinds `replacedKinds`
 * names. Throws when a delete fails.
 */
export async function deleteFileLinks(
	supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	opts: { keepTyped?: boolean; keep?: Iterable<LinkKind> } = {},
): Promise<void> {
	const kinds = replacedKinds(opts);
	if (kinds && kinds.length === 0) return;
	for (const end of ["a", "b"] as const) {
		let query = supabase
			.from(TABLE)
			.delete()
			.eq(`${end}_provider`, file.provider)
			.eq(`${end}_file_id`, file.fileId)
			.eq("origin", "auto")
			.eq("basis", "idea");
		if (kinds) query = query.in("kind", kinds);
		const { error } = await query;
		if (error) throw new Error(`${TABLE}: ${error.message}`);
	}
}

export interface LinkReplacePlan {
	/** New rows for a link saved before: updated where it is. */
	again: Array<Record<string, unknown>>;
	/** New rows for a link not saved before: added, unless another row (a card's) holds it already. */
	fresh: Array<Record<string, unknown>>;
	/** Ids of earlier rows that go once the new rows are written. */
	stale: string[];
	/** Earlier rows the build did not make again and may not remove. */
	held: number;
}

/**
 * How a build's rows replace the file's earlier ones, on the table's unique
 * rule in `shape` (table.ts): a row with the same place in it is the same
 * link, updated where it is. A build makes one link of a kind between two
 * moments, so under the subject rule an earlier row of a pair and kind the
 * build made again under another subject (one kept before links had
 * subjects, or shared words that changed) is replaced by the new row: it
 * goes whatever `mayRemove` says. An earlier row the build did not make
 * again goes when `mayRemove` allows it (always without one).
 */
export function planLinkReplace(
	rows: ReadonlyArray<Record<string, unknown>>,
	earlier: ReadonlyArray<Record<string, unknown>>,
	shape: Pick<LinkTableShape, "key">,
	mayRemove?: (row: Record<string, unknown>) => boolean,
): LinkReplacePlan {
	const before = new Map<string, Record<string, unknown>>();
	for (const row of earlier) if (row.id != null) before.set(String(row.id), row);
	const byKey = new Map<string, Record<string, unknown>>();
	for (const row of before.values()) byKey.set(keyInShape(row, shape), row);
	const madeAgain = new Set(rows.map((row) => keyInShape(row, { key: "pair" })));
	const again: Array<Record<string, unknown>> = [];
	const fresh: Array<Record<string, unknown>> = [];
	const stays = new Set<string>();
	for (const row of rows) {
		const had = byKey.get(keyInShape(row, shape));
		if (had) stays.add(String(had.id));
		(had ? again : fresh).push(row);
	}
	const stale: string[] = [];
	let held = 0;
	for (const row of before.values()) {
		const id = String(row.id);
		if (stays.has(id)) continue;
		if (madeAgain.has(keyInShape(row, { key: "pair" })) || (mayRemove?.(row) ?? true)) stale.push(id);
		else held += 1;
	}
	return { again, fresh, stale, held };
}

/** Thrown inside replaceFileLinks when the table refused a request for its shape (table.ts learned what it has). */
class ShapeRefused extends Error {}

/**
 * The file's earlier built links of `kinds` (every kind when null), at
 * either end, with their subjects when the table has them. Throws
 * ShapeRefused when the table refused the read for its shape (learned for
 * the next try), an Error when a read failed.
 */
async function earlierFileLinks(
	supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	kinds: LinkKind[] | null,
	shape: LinkTableShape,
): Promise<Array<Record<string, unknown>>> {
	const byId = new Map<string, Record<string, unknown>>();
	for (const end of ["a", "b"] as const) {
		for (let from = 0; ; from += PAGE_ROWS) {
			let query = supabase
				.from(TABLE)
				.select(`id, ${PAIR_KEY}${shape.columns ? ", subject" : ""}`)
				.eq(`${end}_provider`, file.provider)
				.eq(`${end}_file_id`, file.fileId)
				.eq("origin", "auto")
				.eq("basis", "idea");
			if (kinds) query = query.in("kind", kinds);
			const { data, error } = await query.order("id").range(from, from + PAGE_ROWS - 1);
			if (error) {
				if (learnLinkTableShape(error, shape)) throw new ShapeRefused(error.message);
				throw new Error(`${TABLE}: ${error.message}`);
			}
			const page = (data ?? []) as unknown as Array<Record<string, unknown>>;
			for (const row of page) if (row.id != null) byId.set(String(row.id), row);
			if (page.length < PAGE_ROWS) break;
		}
	}
	return [...byId.values()];
}

/**
 * Put a build's rows in place of the file's built links of the kinds
 * `replacedKinds` names. The new rows are written first and only then do the
 * earlier ones go, so a write that fails leaves every earlier link (a removal
 * that fails leaves the new ones beside them, until the next build): never
 * fewer links than before. A link saved before is updated where it is. An
 * earlier link the build did not make again goes when `mayRemove` allows it
 * (always without one); `held` counts the ones it kept (planLinkReplace).
 * Works on the table before and after its subject migration: a read or a
 * write refused for the table's shape starts again in the shape the refusal
 * shows (table.ts), and no earlier row has gone by then. Throws when a read
 * or a write fails.
 */
async function replaceFileLinks(
	supabase: SupabaseClient,
	file: { provider: string; fileId: string },
	rows: ReadonlyArray<Record<string, unknown>>,
	opts: { keepTyped?: boolean; keep?: Iterable<LinkKind>; mayRemove?: (row: Record<string, unknown>) => boolean },
): Promise<{ held: number }> {
	const kinds = replacedKinds(opts);
	if (kinds && kinds.length === 0) return { held: 0 };
	for (let attempt = 0; ; attempt++) {
		const shape = linkTableShape();
		try {
			const plan = planLinkReplace(rows, await earlierFileLinks(supabase, file, kinds, shape), shape, opts.mayRemove);
			// A link saved before takes the new strength and words where it is. A new
			// one is added, unless another row (a card's) already holds it.
			const writes = [
				...chunked(plan.again, 200).map((batch) => ({ batch, ignoreDuplicates: false })),
				...chunked(plan.fresh, 200).map((batch) => ({ batch, ignoreDuplicates: true })),
			];
			for (const { batch, ignoreDuplicates } of writes) {
				const { error } = await supabase.from(TABLE).upsert(
					batch.map((row) => rowInShape(row, shape)),
					{ onConflict: conflictKey(shape), ...(ignoreDuplicates ? { ignoreDuplicates: true } : {}) },
				);
				if (!error) continue;
				// Refused for the table's shape: all again in the shape the refusal shows. The rows
				// written so far are read back as earlier ones and updated where they are.
				if (learnLinkTableShape(error, shape)) throw new ShapeRefused(error.message);
				throw new Error(`${TABLE}: ${error.message}`);
			}
			for (const ids of chunked(plan.stale, ROW_ID_CHUNK)) {
				const { error } = await supabase.from(TABLE).delete().in("id", ids);
				if (error) throw new Error(`${TABLE}: ${error.message}`);
			}
			return { held: plan.held };
		} catch (e) {
			if (!(e instanceof ShapeRefused) || attempt >= 2) throw e instanceof ShapeRefused ? new Error(`${TABLE}: ${e.message}`) : e;
		}
	}
}

// ─── Read ────────────────────────────────────────────────────────────────────

export interface StoredLink {
	link: ClipLink;
	a: LinkNoteInfo;
	b: LinkNoteInfo;
	origin: "auto" | "manual" | "hidden";
}

function linkOfRow(row: Record<string, unknown>): StoredLink | null {
	if (!isLinkKind(row.kind)) return null;
	const end = (p: "a" | "b"): LinkNoteInfo => ({
		provider: String(row[`${p}_provider`] ?? ""),
		fileId: String(row[`${p}_file_id`] ?? ""),
		t0: Number(row[`${p}_t0_ms`]) / 1000,
		t1: Number(row[`${p}_t1_ms`]) / 1000,
		title: typeof row[`${p}_title`] === "string" ? (row[`${p}_title`] as string) : undefined,
		text: typeof row[`${p}_text`] === "string" ? (row[`${p}_text`] as string) : undefined,
	});
	const a = end("a");
	const b = end("b");
	return {
		link: { a, b, kind: row.kind, strength: Number(row.strength) || 0, why: String(row.why ?? "") },
		a,
		b,
		origin: row.origin === "manual" || row.origin === "hidden" ? row.origin : "auto",
	};
}

/** Saved links read at each end of one file, strongest first: the weakest past it are left out. */
const MAX_STORED_LINKS = 2000;

/** File ids the records read sends in a PostgREST `or` filter as they are (no quoting). */
const PLAIN_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Each end's saved rows of the file, strongest first, up to MAX_STORED_LINKS
 * an end, and how many rows each end read. `leaveOutBuilt` leaves out the
 * links a build made inside the file (origin auto, both ends here), which the
 * store's link records hold.
 */
async function linkEnds(
	supabase: SupabaseClient,
	userId: string,
	file: { provider: string; fileId: string },
	leaveOutBuilt: boolean,
): Promise<{ a: Array<{ id: string; link: StoredLink }>; b: Array<{ id: string; link: StoredLink }>; read: { a: number; b: number }; cut: boolean }> {
	const owners = ["", userId];
	let cut = false;
	const read = { a: 0, b: 0 };
	const readEnd = async (end: "a" | "b"): Promise<Array<{ id: string; link: StoredLink }>> => {
		const other = end === "a" ? "b" : "a";
		const rows: Array<Record<string, unknown>> = [];
		for (let from = 0; from < MAX_STORED_LINKS; from += PAGE_ROWS) {
			let q = supabase.from(TABLE).select("*").eq(`${end}_provider`, file.provider).eq(`${end}_file_id`, file.fileId).in("owner_id", owners);
			if (leaveOutBuilt) q = q.or(`origin.neq.auto,${other}_provider.neq.${file.provider},${other}_file_id.neq.${file.fileId}`);
			const { data, error } = await q
				.order("strength", { ascending: false })
				.order("id")
				.range(from, Math.min(from + PAGE_ROWS, MAX_STORED_LINKS) - 1);
			if (error || !Array.isArray(data)) break;
			rows.push(...(data as Array<Record<string, unknown>>));
			if (data.length < PAGE_ROWS) break;
		}
		if (rows.length >= MAX_STORED_LINKS) cut = true;
		read[end] = rows.length;
		const out: Array<{ id: string; link: StoredLink }> = [];
		for (const row of rows) {
			const link = linkOfRow(row);
			if (link) out.push({ id: String(row.id ?? ""), link });
		}
		return out;
	};
	const [a, b] = await Promise.all([readEnd("a"), readEnd("b")]);
	return { a, b, read, cut };
}

/** The a end's links then the b end's, each strongest first in an order of what the links are (never their row ids), each link once. */
function joinEnds(ends: { a: Array<{ id: string; link: StoredLink }>; b: Array<{ id: string; link: StoredLink }> }): StoredLink[] {
	const out: StoredLink[] = [];
	const seen = new Set<string>();
	for (const list of [ends.a, ends.b]) {
		for (const { id, link } of [...list].sort((x, y) => storedLinkOrder(x.link, y.link))) {
			if (id && seen.has(id)) continue;
			if (id) seen.add(id);
			out.push(link);
		}
	}
	return out;
}

/**
 * A file's saved links: the built ones, and the ones this user pinned or hid
 * (strength 1, so first). Up to MAX_STORED_LINKS at each end, a page at a
 * time. A read that fails shows fewer links; nothing is removed for it. The
 * links a build made inside the file may come from its records in the source
 * store (SOURCE_STORE_READ=links; lib/source/store/read.ts); the pinned,
 * hidden and cross-file ones are always rows, merged in (plan H1).
 */
export async function storedLinksOfFile(
	supabase: SupabaseClient,
	userId: string,
	file: { provider: string; fileId: string },
): Promise<StoredLink[]> {
	const rows = async () => joinEnds(await linkEnds(supabase, userId, file, false));
	if (!storeReaderWanted("links")) return rows();
	const [{ Fallback, isFallback, readThrough }, { fileLinksFromStore }] = await Promise.all([
		import("@/lib/source/store/read"),
		import("@/lib/source/store/readers"),
	]);
	return readThrough<StoredLink[]>({
		reader: "links",
		db: supabase,
		userId,
		file,
		serves: true,
		rows,
		records: async (ctx) => {
			if (!PLAIN_ID.test(file.provider) || !PLAIN_ID.test(file.fileId)) return new Fallback("file id characters");
			const built = await fileLinksFromStore(ctx);
			if (isFallback(built)) return built;
			const ends = await linkEnds(supabase, userId, file, true);
			// The rows read both ends with the built links in them: either end at the cap there would have left links out.
			if (ends.cut || Math.max(ends.read.a, ends.read.b) + built.length >= MAX_STORED_LINKS) return new Fallback("links at the cap");
			return joinEnds({ a: [...ends.a, ...built.map((link) => ({ id: "", link }))], b: ends.b });
		},
	});
}

export interface RelatedResult {
	related: RelatedNote[];
	/** Files the scope covers, and how many of them have clip ideas. */
	files: number;
	analysed: number;
	/** The scope held more files with ideas than one read compares; the rest were left out. */
	truncated: boolean;
	/** The topics the scope's ideas gather around, as ways in. */
	hubs?: Array<{ topic: string; count: number; files: number }>;
}

/** One list from stored and live links: the strongest per other note and kind. */
export function mergeRelated(lists: RelatedNote[][], limit: number): RelatedNote[] {
	const best = new Map<string, RelatedNote>();
	for (const list of lists) {
		for (const item of list) {
			const key = `${noteKey(item.note)}|${item.kind}`;
			const had = best.get(key);
			if (!had || (item.pinned && !had.pinned) || (item.strength > had.strength && !!item.pinned === !!had.pinned)) best.set(key, item);
		}
	}
	// Typed links say more than "similar", so they lead at equal strength.
	const rank = (r: RelatedNote) => r.strength + (r.kind === "topic" || r.kind === "look" ? 0 : 0.05) + (r.pinned ? 1 : 0);
	return [...best.values()].sort((x, y) => rank(y) - rank(x)).slice(0, limit);
}

/**
 * What relates to `note` among the files of `scope` that `userId` can reach.
 * Saved links are shown only when their other end is in the scope; the words
 * of the scope's ideas are compared live as well, so a scope the saved links
 * mostly point outside of is not left empty.
 */
export async function relatedNotes(
	supabase: SupabaseClient,
	userId: string,
	note: LinkNoteInfo,
	scope: LinkScope,
	opts: { limit?: number; kinds?: readonly string[] } = {},
): Promise<RelatedResult> {
	const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 12)));
	const all = await scopeFiles(supabase, userId, scope);
	const own = reachableKeyOf(note.provider, note.fileId);
	const inScope = new Map<string, ScopeFile>();
	for (const f of all) inScope.set(reachableKeyOf(f.provider, f.fileId), f);
	// The note's own file is always in play: related moments of the same video.
	if (!inScope.has(own)) inScope.set(own, { provider: note.provider, fileId: note.fileId, name: note.fileName });
	const files = [...inScope.values()];
	// The note's file first, so the cap never drops it.
	files.sort((x, y) => Number(reachableKeyOf(y.provider, y.fileId) === own) - Number(reachableKeyOf(x.provider, x.fileId) === own));

	const [{ notes: candidates, analysed, truncated }, stored] = await Promise.all([
		loadIdeaNotes(supabase, files),
		storedLinksOfFile(supabase, userId, note),
	]);
	const known = new Map<string, LinkNoteInfo>();
	for (const c of candidates) known.set(noteKey(c), c);
	const names = new Map<string, string | undefined>();
	for (const f of files) names.set(reachableKeyOf(f.provider, f.fileId), f.name);

	const describe = (other: LinkNoteInfo, kind: ClipLink["kind"], strength: number, why: string, outgoing: boolean, pinned = false): RelatedNote => {
		const full = known.get(noteKey(other)) ?? other;
		const home = inScope.get(reachableKeyOf(other.provider, other.fileId));
		return {
			...(pinned ? { pinned: true } : {}),
			note: {
				id: noteId(other),
				...(home?.sourceId ? { sourceId: home.sourceId } : {}),
				...(home?.url ? { url: home.url } : {}),
				provider: other.provider,
				fileId: other.fileId,
				t0: other.t0,
				t1: other.t1,
				title: full.title,
				text: short(full.text) ?? undefined,
				fileName: full.fileName ?? names.get(reachableKeyOf(other.provider, other.fileId)),
				score: full.score,
			},
			kind,
			strength,
			why,
			outgoing,
			sameFile: sameFile(note, other),
		};
	};

	const fromStore: RelatedNote[] = [];
	// Pairs someone marked as not related: left out, whatever a build or the words say.
	const hidden: LinkNoteInfo[] = [];
	for (const { link, a, b, origin } of stored) {
		// An idea's edges move a little when it is edited; the same moment still matches.
		const isA = noteOverlap(a, note) >= 0.6;
		const isB = !isA && noteOverlap(b, note) >= 0.6;
		if (!isA && !isB) continue;
		const other = isA ? b : a;
		if (origin === "hidden") {
			hidden.push(other);
			continue;
		}
		if (!inScope.has(reachableKeyOf(other.provider, other.fileId))) continue;
		// A card link whose two cards both sit inside the moment says nothing about what else relates to it.
		if (origin === "auto" && noteOverlap(other, note) >= 0.3) continue;
		fromStore.push(describe(other, link.kind, link.strength, link.why, isA, origin === "manual"));
	}
	const isHidden = (other: LinkNote) => hidden.some((h) => noteOverlap(h, other) >= 0.6);

	const live: RelatedNote[] = [];
	const self = candidates.find((c) => noteOverlap(c, note) >= 0.6) ?? note;
	if (self.text || self.title) {
		const rest = candidates.filter((c) => c !== self && noteOverlap(c, note) < 0.3);
		for (const link of keepTopLinks(looseLinks([self], rest), { sameFile: limit, acrossFiles: limit, of: [self] })) {
			const selfIsA = noteKey(link.a) === noteKey(self);
			const other = selfIsA ? link.b : link.a;
			live.push(describe(other, link.kind, link.strength, link.why, selfIsA));
		}
	}

	// Cards under the same signposts: there before any idea is written for the other file.
	// Names and voices this user linked to an avatar read as that one person.
	const aliases = await personAliases(supabase, userId);
	// With SOURCE_STORE_READ naming related or hubs, files whose records are current answer from records (lib/cards/signpost-read.ts).
	const read = scope.kind === "pipeline" ? { pipelineId: scope.pipelineId } : {};
	const byCards = (await relatedByCardsRead(supabase, userId, note, files, limit, aliases, read).catch(() => [])).map((r) => {
		const home = inScope.get(reachableKeyOf(r.note.provider, r.note.fileId));
		return { ...r, note: { ...r.note, ...(home?.sourceId ? { sourceId: home.sourceId } : {}), ...(home?.url ? { url: home.url } : {}) } };
	});
	let related = mergeRelated([fromStore, live, byCards], limit * 3).filter((r) => !isHidden(r.note));
	const wanted = opts.kinds;
	if (wanted?.length) related = related.filter((r) => wanted.includes(r.kind));
	const posts = await scopeSignpostsRead(supabase, userId, files, { max: 8, aliases, ...read }).catch(() => []);
	const hubs = posts.length
		? posts.map((p) => ({ topic: p.label, count: p.cards, files: p.files }))
		: topicHubs(candidates, { max: 8 }).map((h) => ({ topic: h.topic, count: h.notes.length, files: h.files }));
	return { related: related.slice(0, limit), files: files.length, analysed, truncated, hubs };
}

// ─── Pinned and hidden links ─────────────────────────────────────────────────

/**
 * Pin a link between two notes, or mark the pair as not related, for one
 * user. The caller has checked that the user can reach both files. A pinned
 * link survives rebuilds; a hidden pair is left out of that user's lists.
 */
export async function saveManualLink(
	supabase: SupabaseClient,
	userId: string,
	a: LinkNoteInfo,
	b: LinkNoteInfo,
	opts: { kind?: ClipLink["kind"]; why?: string; hidden?: boolean } = {},
): Promise<void> {
	const kind = opts.kind && isLinkKind(opts.kind) ? opts.kind : "topic";
	// Loose kinds have no direction, so the pair is stored one way round; typed kinds keep a leading to b.
	const directed = !["topic", "entity", "speaker", "look"].includes(kind);
	const [x, y] = directed || noteKey(a) <= noteKey(b) ? [a, b] : [b, a];
	const info = new Map<string, LinkNoteInfo>([
		[noteKey(x), x],
		[noteKey(y), y],
	]);
	// A person's say: the only one of its kind between the two, resting on nothing but the person.
	const link: ClipLink = {
		a: x,
		b: y,
		kind,
		strength: 1,
		why: opts.why?.trim() || (opts.hidden ? "Marked as not related." : "Pinned."),
		subject: NO_SUBJECT,
		evidence: null,
	};
	const row = { ...rowOf(link, info), origin: opts.hidden ? "hidden" : "manual", owner_id: userId };
	// One say per pair: a pin replaces "not related" and the other way round.
	await removeManualLink(supabase, userId, x, y);
	const { error } = await upsertLinkRows(supabase, [row]);
	if (error) throw new Error(error.message);
}

/** Unpin or unhide: every pinned or hidden row between the two notes goes. */
export async function removeManualLink(supabase: SupabaseClient, userId: string, a: LinkNote, b: LinkNote): Promise<void> {
	for (const [x, y] of [
		[a, b],
		[b, a],
	] as const) {
		await supabase
			.from(TABLE)
			.delete()
			.eq("a_provider", x.provider)
			.eq("a_file_id", x.fileId)
			.eq("a_t0_ms", ms(x.t0))
			.eq("a_t1_ms", ms(x.t1))
			.eq("b_provider", y.provider)
			.eq("b_file_id", y.fileId)
			.eq("b_t0_ms", ms(y.t0))
			.eq("b_t1_ms", ms(y.t1))
			.eq("owner_id", userId)
			.in("origin", ["manual", "hidden"]);
	}
}

// ─── A file's links, and a scope's hubs ──────────────────────────────────────

/** Every saved link of one file whose other end is in the scope: what a planner follows. */
export async function fileLinksInScope(
	supabase: SupabaseClient,
	userId: string,
	file: { provider: string; fileId: string },
	scope: LinkScope,
): Promise<ClipLink[]> {
	const [all, stored] = await Promise.all([scopeFiles(supabase, userId, scope), storedLinksOfFile(supabase, userId, file)]);
	const inScope = new Set(all.map((f) => reachableKeyOf(f.provider, f.fileId)));
	inScope.add(reachableKeyOf(file.provider, file.fileId));
	return stored
		.filter((s) => s.origin !== "hidden")
		.filter((s) => inScope.has(reachableKeyOf(s.a.provider, s.a.fileId)) && inScope.has(reachableKeyOf(s.b.provider, s.b.fileId)))
		.map((s) => s.link);
}

/** The topics a scope's ideas gather around, each with its strongest notes. */
export async function scopeHubs(
	supabase: SupabaseClient,
	userId: string,
	scope: LinkScope,
	opts: { max?: number } = {},
): Promise<{ hubs: Array<TopicHub & { count: number; kind?: string }>; files: number; analysed: number; truncated: boolean }> {
	const files = await scopeFiles(supabase, userId, scope);
	const { notes, analysed, truncated } = await loadIdeaNotes(supabase, files);
	// Signposts from the files' cards when they have them; shared words of the ideas when not.
	const read = scope.kind === "pipeline" ? { pipelineId: scope.pipelineId } : {};
	const posts = await scopeSignpostsRead(supabase, userId, files, { max: opts.max ?? 12, aliases: await personAliases(supabase, userId), ...read }).catch(() => []);
	if (posts.length > 0) {
		return {
			hubs: posts.map((p) => ({
				topic: p.label,
				kind: p.kind,
				count: p.cards,
				files: p.files,
				notes: p.notes.map((n) => ({ provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1, title: n.title, text: n.text, fileName: n.fileName })),
			})),
			files: files.length,
			analysed,
			truncated,
		};
	}
	const hubs = topicHubs(notes, { max: opts.max ?? 12 }).map((h) => ({ ...h, count: h.notes.length, notes: h.notes.slice(0, 8) }));
	return { hubs, files: files.length, analysed, truncated };
}

// ─── Typed links a browser tab worked out ────────────────────────────────────

/**
 * The typed links a tab's model returned, kept only for pairs this build
 * proposed: a caller cannot add a link between moments the build did not
 * put side by side. A link sent without a sentence says what the server's
 * own typing says of its kind (typedLinksFromReply), since none is saved
 * without one.
 */
export function acceptTypedLinks(pairs: readonly TypedPair[], supplied: unknown): ClipLink[] {
	const out: ClipLink[] = [];
	const proposed = new Map<string, TypedPair>();
	for (const p of pairs) proposed.set([noteKey(p.a), noteKey(p.b)].sort().join("|"), p);
	const end = (raw: unknown): LinkNote | null => {
		const r = (raw ?? {}) as Record<string, unknown>;
		const t0 = Number(r.t0);
		const t1 = Number(r.t1);
		if (typeof r.provider !== "string" || typeof r.fileId !== "string" || !Number.isFinite(t0) || !(t1 > t0)) return null;
		return { provider: r.provider, fileId: r.fileId, t0, t1 };
	};
	for (const raw of Array.isArray(supplied) ? supplied.slice(0, 40) : []) {
		const r = (raw ?? {}) as Record<string, unknown>;
		const a = end(r.a);
		const b = end(r.b);
		if (!a || !b || !isLinkKind(r.kind) || ["topic", "entity", "speaker", "look"].includes(r.kind)) continue;
		const pair = proposed.get([noteKey(a), noteKey(b)].sort().join("|"));
		if (!pair) continue;
		// The stored ends are the build's own notes, in the direction the model gave.
		const first = noteKey(pair.a) === noteKey(a) ? pair.a : pair.b;
		const second = first === pair.a ? pair.b : pair.a;
		const strength = Number(r.strength);
		const said = typeof r.why === "string" ? r.why.replace(/\s+/g, " ").trim().slice(0, 240) : "";
		const why = hasSentence(said) ? said : (LINKS[r.kind].fromFirst ?? "");
		if (!hasSentence(why)) continue;
		out.push({
			a: first,
			b: second,
			kind: r.kind,
			strength: Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0.7,
			why,
		});
	}
	return out;
}
