/**
 * SourceSearch — finding a source file without knowing which source it is in.
 *
 * The Sources accordion is organised by *where* a file lives, which is the one
 * thing a user often can't remember. With a HighLevel location, Included
 * Storage and My Files, locating a clip
 * means opening each one in turn. Search collapses that into a single flat list
 * spanning every source at once.
 *
 * Two kinds of match, because a filename is frequently useless — phone
 * uploads arrive as `IMG_4821.mov`:
 *
 *   name        the filename contains the query. Cloud sources are searched by
 *               their provider APIs through /api/media/search.
 *
 *   transcript  something *said* in the file matches. Served by the same route
 *               with `transcripts=1`, which returns a snippet of the surrounding
 *               words so the row can show why it matched.
 *
 *   moment      a span inside the file matches: words said, a vision caption,
 *               text on screen, an object or a tagged entity. The route returns
 *               these as `moments` (lib/media/search); a row with some carries a
 *               count, and the hook hands the moments out per file so the row
 *               can open them under itself (MomentCountBadge + MomentList).
 *
 * Name matches rank above transcript matches, and those above files found
 * only by a moment: naming a file is deliberate, so a filename hit is the
 * stronger statement of intent.
 */

import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { MEANING_POSSIBLE_PREFIX } from "@/lib/cards/meaning";
import {
	ChevronDown,
	ChevronRight,
	Grid2x2,
	LayoutGrid,
	List,
	Loader2,
	Search,
	X,
} from "lucide-react";
import { getEditorHost } from "@/packages/editor-host";
import { filterByFileMatch, MOSTLY_SHARE, WHOLE_SHARE } from "@/lib/media/search/coverage";
import { type FileMatch, type MomentHit, reachableKeyOf } from "@/lib/media/search/types";

/** How file items are laid out, mirroring the Assets panel's media views. */
export type SourceViewMode = "large" | "small" | "list";

/** The subset of a browsed source item that selection needs. */
export interface SourceSearchItem {
	id: string;
	type: "file";
	name: string;
	size?: number;
	url?: string;
	contentType?: string;
}

export interface SourceSearchHit {
	/** Unique across the merged list. */
	key: string;
	/** Sources-accordion provider (HighLevel | SharedStorage). */
	provider: string;
	/** Sources-accordion source id, so the hit can be selected like a browsed row. */
	sourceId: string;
	/** Name of the source it lives in, shown as the row's origin. */
	accountName: string;
	item: SourceSearchItem;
	/** "moment": found only by something inside the file (see `moments` on the hook). */
	matchedOn: "name" | "transcript" | "moment";
	/** Words around the match: transcript text, or the best moment's snippet. */
	snippet?: string;
	/** How many of the search's moments are in this file, when it has any. */
	momentCount?: number;
	/** 0..1 of the file that captions, on-screen text or tags matched, when measured. */
	coverage?: number;
}

interface SearchApiResult {
	accountId: string;
	accountName: string;
	fileId: string;
	name: string;
	size?: number;
	url?: string | null;
	contentType?: string;
	matchedOn?: "name" | "transcript" | "moment";
	snippet?: string;
	provider?: string;
	source: string;
	/** How many of the response's `moments` are in this file. */
	momentCount?: number;
	coverage?: number;
	durationSec?: number;
}

/** Typing pause before hitting the network, matching CloudSourcesSection. */
const DEBOUNCE_MS = 300;
/**
 * Typing pause before the look inside files (words said, captions, on-screen
 * text, tags). It reads far more of the database than the name search, so it
 * waits for the typing to stop rather than run once per word.
 */
const INSIDE_DEBOUNCE_MS = 700;
/** Typing pause before the search by meaning: it runs a model in this browser, so it waits longest. */
const MEANING_DEBOUNCE_MS = 900;
/** Below this a query matches almost everything and is not worth a round trip. */
const MIN_QUERY_LENGTH = 2;
/** Most moments a search row opens under itself; the file's own search box finds the rest. */
export const ROW_MOMENT_LIMIT = 5;

const NO_MOMENTS: ReadonlyMap<string, MomentHit[]> = new Map();

/** Moments grouped by file (`provider::fileId`), each file's best first as the route ranked them. */
function groupMoments(moments: readonly MomentHit[]): ReadonlyMap<string, MomentHit[]> {
	if (moments.length === 0) return NO_MOMENTS;
	const byFile = new Map<string, MomentHit[]>();
	for (const m of moments) {
		if (!m || typeof m.fileId !== "string" || typeof m.provider !== "string") {
			continue;
		}
		const key = reachableKeyOf(m.provider, m.fileId);
		const list = byFile.get(key);
		if (list) list.push(m);
		else byFile.set(key, [m]);
	}
	return byFile;
}

/** The moments a search found inside one hit's file. */
export function hitMoments(
	moments: ReadonlyMap<string, MomentHit[]>,
	hit: Pick<SourceSearchHit, "provider" | "item">,
): MomentHit[] {
	return moments.get(reachableKeyOf(hit.provider, hit.item.id)) ?? [];
}

function rankByName<T extends { item: { name: string } }>(
	hits: T[],
	lowerQ: string,
): T[] {
	return [...hits].sort((a, b) => {
		const an = a.item.name.toLowerCase();
		const bn = b.item.name.toLowerCase();
		const aStarts = an.startsWith(lowerQ) ? 0 : 1;
		const bStarts = bn.startsWith(lowerQ) ? 0 : 1;
		if (aStarts !== bStarts) return aStarts - bStarts;
		return an.localeCompare(bn);
	});
}

export interface UseSourceSearchResult {
	hits: SourceSearchHit[];
	loading: boolean;
	error: string | null;
	/** True once the query is long enough that the accordion is replaced. */
	active: boolean;
	/**
	 * Spans inside files that matched, keyed `provider::fileId` (reachableKeyOf,
	 * see hitMoments), each file's best first. Empty with `moments: false`.
	 */
	moments: ReadonlyMap<string, MomentHit[]>;
	/** How many files are mostly the query and how many only contain it, when measured. */
	coverageCounts: { mostly: number; contains: number } | null;
	/** True when part of the look inside files did not answer: matches may be missing. */
	partial: boolean;
	/**
	 * True when nothing matched and what is listed is only the closest by
	 * meaning (under the floor of lib/cards/meaning.ts): the screen says so.
	 */
	possible: boolean;
	/**
	 * Set when the My Files part of the answer came from our own record of the
	 * person's files, or may be short: when it was true, and whether it is whole.
	 */
	myFiles: MyFilesNote | null;
	/** Search again, asking the file provider for the current list. */
	refresh: () => void;
}

export type MyFilesNote = { asOf: number | null; fromIndex: boolean; complete: boolean };

/** "just now", "4 min ago", "2 h ago" for the note under the search box. */
export function agoLabel(asOf: number | null, now = Date.now()): string {
	if (asOf == null) return "an earlier time";
	const min = Math.floor(Math.max(0, now - asOf) / 60_000);
	if (min < 1) return "just now";
	if (min < 60) return `${min} min ago`;
	return `${Math.floor(min / 60)} h ago`;
}

type SearchApiResponse = {
	myFiles?: MyFilesNote;
	results?: SearchApiResult[];
	moments?: MomentHit[];
	coverageCounts?: { mostly: number; contains: number };
	/** From `pass=moments`: every measured file, keyed `provider::fileId`. */
	coverageByFile?: Record<string, { share: number; durationSec: number }>;
	/** Passes that did not answer; what they would have found is missing. */
	notSearched?: string[];
};

function remoteHit(r: SearchApiResult): SourceSearchHit {
	return {
		key: `${r.accountId}::${r.fileId}::${r.matchedOn ?? "name"}`,
		provider: r.provider ?? "SharedStorage",
		sourceId: r.accountId,
		accountName: r.accountName,
		item: {
			id: r.fileId,
			type: "file" as const,
			name: r.name,
			size: r.size,
			url: r.url ?? undefined,
			contentType: r.contentType,
		},
		matchedOn: r.matchedOn ?? "name",
		snippet: r.snippet,
		...(r.momentCount ? { momentCount: r.momentCount } : {}),
		...(typeof r.coverage === "number" ? { coverage: r.coverage } : {}),
	};
}

/**
 * One answer from the name search and, when it has come back, the look inside
 * files. A file both found keeps its name row and gains the moment count and
 * coverage; files only the look inside found follow, in its order.
 */
export function searchAnswer(names: SearchApiResponse, inside: SearchApiResponse | null): SearchAnswer {
	const named = (names.results ?? []).map(remoteHit);
	if (!inside) {
		return {
			remote: named,
			moments: Array.isArray(names.moments) ? groupMoments(names.moments) : NO_MOMENTS,
			coverageCounts: names.coverageCounts ?? null,
			partial: (names.notSearched?.length ?? 0) > 0,
			myFiles: names.myFiles ?? null,
		};
	}
	const moments = Array.isArray(inside.moments) ? groupMoments(inside.moments) : NO_MOMENTS;
	const measured = inside.coverageByFile ?? {};
	const listed = new Set<string>();
	const remote = named.map((hit) => {
		const key = reachableKeyOf(hit.provider, hit.item.id);
		listed.add(key);
		const count = moments.get(key)?.length ?? 0;
		const share = measured[key]?.share;
		return {
			...hit,
			...(count > 0 ? { momentCount: count } : {}),
			...(typeof share === "number" ? { coverage: share } : {}),
		};
	});
	for (const hit of (inside.results ?? []).map(remoteHit)) {
		const key = reachableKeyOf(hit.provider, hit.item.id);
		if (listed.has(key)) continue;
		listed.add(key);
		remote.push(hit);
	}
	return {
		remote,
		moments,
		coverageCounts: inside.coverageCounts ?? null,
		partial: (names.notSearched?.length ?? 0) > 0 || (inside.notSearched?.length ?? 0) > 0,
		myFiles: names.myFiles ?? inside.myFiles ?? null,
	};
}

/** What a search of the files on This computer found, in the list's own shapes. */
type LocalAnswer = { hits: SourceSearchHit[]; moments: ReadonlyMap<string, MomentHit[]>; weak?: WeakAnswer };
/** The closest by meaning when nothing matched: shown only when the whole search found nothing else. */
type WeakAnswer = { hits: SourceSearchHit[]; moments: MomentHit[] };
/** The most weak matches a search box lists. */
const WEAK_MAX = 2;
const isWeak = (snippet: string | null | undefined): boolean => typeof snippet === "string" && snippet.startsWith(MEANING_POSSIBLE_PREFIX);
/** A weak match's line without the note the AI Director reads: the search box says it once, above the list. */
const plain = <T extends { snippet?: string | null }>(row: T): T => (isWeak(row.snippet) ? { ...row, snippet: (row.snippet as string).slice(MEANING_POSSIBLE_PREFIX.length) } : row);

/**
 * Search the files on This computer in this browser: names, what is said,
 * labels, on-screen text, captions, what the stills look like, and what the
 * cards mean where they were made searchable by meaning. Nothing is sent
 * anywhere. Empty when there are no such files.
 */
async function searchThisComputer(query: string, possible = false): Promise<LocalAnswer> {
	const [{ listLocalSources, LOCAL_SOURCE_ID }, { searchLocalLibrary, LOCAL_PROVIDER }] = await Promise.all([
		import("../services/local-sources"),
		import("../services/local-vision"),
	]);
	const files = await listLocalSources();
	if (files.length === 0) return { hits: [], moments: NO_MOMENTS };
	const byId = new Map(files.map((f) => [f.id, f]));
	// Typed into a search box: stills are matched when CLIP is already here, and nobody is asked to download it.
	const found = await searchLocalLibrary(query, { visual: true, quiet: true, ...(possible ? { possibleMeaning: true } : {}) });
	// Under the floor: kept apart, for when nothing else matched anywhere.
	const weakMoments = found.moments.filter((m) => isWeak(m.snippet)).slice(0, WEAK_MAX);
	const weakFiles = new Set(weakMoments.map((m) => m.fileId));
	const sureFiles = new Set(found.moments.filter((m) => !isWeak(m.snippet)).map((m) => m.fileId));
	const weakHits: SourceSearchHit[] = [];
	const hits: SourceSearchHit[] = [];
	for (const r of found.results) {
		const file = byId.get(r.fileId);
		if (!file) continue;
		const matchedOn = r.matchedOn === "name" ? "name" : r.matchedOn === "transcript" ? "transcript" : "moment";
		const weak = isWeak(r.snippet) && !sureFiles.has(r.fileId);
		if (weak && !weakFiles.has(r.fileId)) continue;
		(weak ? weakHits : hits).push({
			key: `${LOCAL_SOURCE_ID}::${r.fileId}::${matchedOn}`,
			provider: LOCAL_PROVIDER,
			sourceId: LOCAL_SOURCE_ID,
			accountName: "This computer",
			item: { id: r.fileId, type: "file", name: file.name, size: file.size, contentType: file.type },
			matchedOn,
			...(r.snippet ? { snippet: weak ? plain(r).snippet : r.snippet } : {}),
			...(r.momentCount ? { momentCount: weak ? weakMoments.filter((m) => m.fileId === r.fileId).length : r.momentCount } : {}),
		});
	}
	return {
		hits,
		moments: groupMoments(found.moments.filter((m) => !isWeak(m.snippet))),
		...(weakHits.length ? { weak: { hits: weakHits, moments: weakMoments.map(plain) } } : {}),
	};
}

/** Past this many seconds apart, a card found by meaning is a moment of its own in its file. */
const MEANING_JOIN_SEC = 2;

/**
 * Cards found by what they mean, added to a file's moments: one that falls
 * on a moment already there marks it "means the same" too, the rest follow.
 */
function withMeaningMoments(moments: ReadonlyMap<string, MomentHit[]>, found: readonly MomentHit[]): ReadonlyMap<string, MomentHit[]> {
	if (found.length === 0) return moments;
	const out = new Map<string, MomentHit[]>(moments);
	for (const m of found) {
		const key = reachableKeyOf(m.provider, m.fileId);
		const list = [...(out.get(key) ?? [])];
		const at = list.findIndex((o) => o.t0 < m.t1 + MEANING_JOIN_SEC && o.t1 > m.t0 - MEANING_JOIN_SEC);
		if (at >= 0) {
			if (!list[at].matchedOn.includes("meaning")) list[at] = { ...list[at], matchedOn: [...list[at].matchedOn, "meaning"] };
		} else list.push(m);
		out.set(key, list);
	}
	return out;
}

/** The account's cards that mean what the search means (services/account-meaning-search.ts). Empty on any failure: the words still match. */
async function searchAccountMeaning(query: string, signal: AbortSignal, possible = false): Promise<{ hits: SourceSearchHit[]; moments: MomentHit[]; weak?: WeakAnswer }> {
	const { searchAccountCardsByMeaning } = await import("../services/account-meaning-search");
	const found = await searchAccountCardsByMeaning(query, signal, possible ? { possible: true } : {});
	const hits = (found.results as unknown as SearchApiResult[]).map(remoteHit);
	// No card reached the floor: what came back is the closest few, each marked (lib/cards/meaning.ts).
	if (found.moments.some((m) => m.possible)) {
		const moments = found.moments.slice(0, WEAK_MAX).map(plain);
		const files = new Set(moments.map((m) => reachableKeyOf(m.provider, m.fileId)));
		return {
			hits: [],
			moments: [],
			weak: {
				hits: hits.filter((h) => files.has(reachableKeyOf(h.provider, h.item.id))).map((h) => ({ ...plain(h), momentCount: moments.filter((m) => m.fileId === h.item.id).length })),
				moments,
			},
		};
	}
	return { hits, moments: found.moments };
}

type SearchAnswer = {
	myFiles: MyFilesNote | null;
	remote: SourceSearchHit[];
	moments: ReadonlyMap<string, MomentHit[]>;
	coverageCounts: UseSourceSearchResult["coverageCounts"];
	partial: boolean;
};

export function useSourceSearch(
	query: string,
	opts?: {
		kinds?: string;
		transcripts?: boolean;
		/**
		 * false: no look inside files, so no moments and no files found only by
		 * one. For pickers that can only take HighLevel and My Files.
		 */
		moments?: boolean;
		/** Only files that are mostly the query, or only those that contain it. */
		fileMatch?: FileMatch;
		/** Also search the files on This computer, in this browser (the Sources tab). */
		local?: boolean;
		/**
		 * When nothing matches at all, list the closest few by meaning and say
		 * so (`possible` in the result). For a list that can show that note.
		 */
		possible?: boolean;
	},
): UseSourceSearchResult {
	const trimmed = query.trim();
	const active = trimmed.length >= MIN_QUERY_LENGTH;

	const [remote, setRemote] = useState<SourceSearchHit[]>([]);
	const [moments, setMoments] =
		useState<ReadonlyMap<string, MomentHit[]>>(NO_MOMENTS);
	const [coverageCounts, setCoverageCounts] = useState<UseSourceSearchResult["coverageCounts"]>(null);
	const [partial, setPartial] = useState(false);
	const [myFiles, setMyFiles] = useState<MyFilesNote | null>(null);
	// The files on This computer, searched in this browser beside the server's answer.
	const [onThisComputer, setOnThisComputer] = useState<LocalAnswer | null>(null);
	const [localLoading, setLocalLoading] = useState(false);
	const wantLocal = opts?.local === true;
	const wantPossible = opts?.possible === true && !opts?.fileMatch;
	useEffect(() => {
		if (!active || !wantLocal) {
			setOnThisComputer(null);
			setLocalLoading(false);
			return;
		}
		let live = true;
		setLocalLoading(true);
		const timer = window.setTimeout(() => {
			searchThisComputer(trimmed, wantPossible)
				.then((answer) => {
					if (live) setOnThisComputer(answer);
				})
				.catch((err) => {
					console.warn("[source-search] the files on this computer were not searched:", err);
					if (live) setOnThisComputer(null);
				})
				.finally(() => {
					if (live) setLocalLoading(false);
				});
		}, DEBOUNCE_MS);
		return () => {
			live = false;
			window.clearTimeout(timer);
		};
	}, [active, wantLocal, trimmed]);
	// A Refresh press: the next names request asks the provider for the list.
	const [refreshTick, setRefreshTick] = useState(0);
	const wantFresh = useRef(false);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const t = useTranslations("pipelineSources.sourceSearch");
	// Only the newest query's response may write state; a slow earlier request
	// must not overwrite results for what the user has since typed.
	const requestRef = useRef(0);
	// What each filter answered for this search, so going back to one is instant.
	const answers = useRef<{ search: string; byFilter: Map<string, SearchAnswer> }>({ search: "", byFilter: new Map() });

	useEffect(() => {
		if (!active) {
			setRemote([]);
			setMoments(NO_MOMENTS);
			setCoverageCounts(null);
			setLoading(false);
			setError(null);
			return;
		}

		const seq = ++requestRef.current;
		const search = JSON.stringify([trimmed, opts?.kinds, opts?.transcripts, opts?.moments]);
		if (answers.current.search !== search) answers.current = { search, byFilter: new Map() };
		const filter = opts?.fileMatch ?? "all";
		const apply = (answer: SearchAnswer) => {
			setRemote(answer.remote);
			setMoments(answer.moments);
			setCoverageCounts(answer.coverageCounts);
			setPartial(answer.partial);
			setMyFiles(answer.myFiles);
			setError(null);
		};
		const fresh = wantFresh.current;
		wantFresh.current = false;
		const known = answers.current.byFilter.get(filter);
		if (known) {
			apply(known);
			setLoading(false);
			return;
		}
		// A guest has no cloud sources: nothing is asked of the server, and nothing failed.
		if (!getEditorHost().libraries.account) {
			apply({ remote: [], moments: NO_MOMENTS, coverageCounts: null, partial: false, myFiles: null });
			setLoading(false);
			return;
		}
		setLoading(true);
		// A newer search aborts this one's requests, so they stop holding connections.
		const abort = new AbortController();
		const request = async (extra: Record<string, string>) => {
			const params = new URLSearchParams({
				q: trimmed,
				// Text documents are selectable sources here even though the
				// editor's importer ignores them, so ask for them explicitly.
				kinds: opts?.kinds ?? "media,document",
				...extra,
			});
			if (opts?.transcripts !== false) params.set("transcripts", "1");
			if (opts?.fileMatch) params.set("fileMatch", opts.fileMatch);
			const res = await fetch(`/api/media/search?${params.toString()}`, {
				credentials: "same-origin",
				signal: abort.signal,
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return (await res.json()) as SearchApiResponse;
		};
		const live = () => requestRef.current === seq && !abort.signal.aborted;
		const fail = () => {
			setError(t("cloudSearchFailed"));
			setRemote([]);
			setMoments(NO_MOMENTS);
			setCoverageCounts(null);
			setPartial(false);
			setMyFiles(null);
		};
		// Names first, then the look inside files: the names do not wait for it.
		// A filter is on what the look inside measured, so it stays one request.
		const twoStep = opts?.moments !== false && !opts?.fileMatch;
		let names: SearchApiResponse | null = null;
		let inside: SearchApiResponse | null = null;
		let pending = twoStep ? 2 : 1;
		const settle = () => {
			pending -= 1;
			if (pending > 0 || !live()) return;
			setLoading(false);
			if (names) answers.current.byFilter.set(filter, searchAnswer(names, inside));
		};
		const timer = window.setTimeout(async () => {
			try {
				names = await request({
					...(twoStep || opts?.moments === false ? { moments: "0" } : {}),
					...(fresh ? { refresh: "1" } : {}),
				});
				if (live()) apply(searchAnswer(names, inside));
			} catch {
				if (live()) fail();
			} finally {
				settle();
			}
		}, DEBOUNCE_MS);
		const insideTimer = twoStep
			? window.setTimeout(async () => {
					try {
						inside = await request({ pass: "moments" });
						// Without the names there is nothing to add these to yet; they join when the names land.
						if (live() && names) apply(searchAnswer(names, inside));
					} catch {
						// The names stand without the look inside.
					} finally {
						settle();
					}
				}, INSIDE_DEBOUNCE_MS)
			: 0;

		return () => {
			window.clearTimeout(timer);
			window.clearTimeout(insideTimer);
			abort.abort();
		};
	}, [
		active,
		trimmed,
		opts?.kinds,
		opts?.transcripts,
		opts?.moments,
		opts?.fileMatch,
		refreshTick,
		t,
	]);

	// Cards that mean what was typed, across the account's files. After the typing stops, and only
	// when the meaning model is already on this computer: a search box never asks to download it.
	const [meant, setMeant] = useState<{ search: string; hits: SourceSearchHit[]; moments: MomentHit[]; weak?: WeakAnswer } | null>(null);
	const wantMeaning = active && opts?.moments !== false && !opts?.fileMatch;
	useEffect(() => {
		if (!wantMeaning || !getEditorHost().libraries.account) {
			setMeant(null);
			return;
		}
		const abort = new AbortController();
		const timer = window.setTimeout(async () => {
			const found = await searchAccountMeaning(trimmed, abort.signal, wantPossible);
			if (!abort.signal.aborted) setMeant({ search: trimmed, ...found });
		}, MEANING_DEBOUNCE_MS);
		return () => {
			window.clearTimeout(timer);
			abort.abort();
		};
	}, [wantMeaning, wantPossible, trimmed, refreshTick]);
	const meantNow = meant && meant.search === trimmed && wantMeaning ? meant : null;

	const refresh = useCallback(() => {
		wantFresh.current = true;
		answers.current = { search: "", byFilter: new Map() };
		setRefreshTick((n) => n + 1);
	}, []);

	// The closest by meaning, from the account's cards and this computer's, when the whole search found nothing.
	const weak = useMemo((): WeakAnswer | null => {
		if (!active || !wantPossible || loading || localLoading || error) return null;
		if (remote.length > 0 || moments.size > 0 || (onThisComputer?.hits.length ?? 0) > 0 || (meantNow?.hits.length ?? 0) > 0) return null;
		const hits = [...(meantNow?.weak?.hits ?? []), ...(onThisComputer?.weak?.hits ?? [])];
		const found = [...(meantNow?.weak?.moments ?? []), ...(onThisComputer?.weak?.moments ?? [])];
		return hits.length > 0 ? { hits, moments: found } : null;
	}, [active, wantPossible, loading, localLoading, error, remote, moments, onThisComputer, meantNow]);

	const hits = useMemo(() => {
		if (!active) return [];
		if (weak) return weak.hits;
		const lowerQ = trimmed.toLowerCase();
		const measured = new Map(
			remote.filter((hit) => typeof hit.coverage === "number").map((hit) => [`${hit.sourceId}::${hit.item.id}`, hit.coverage]),
		);

		// A file matched by name is already listed; drop a transcript or moment
		// hit for the same file rather than showing it twice. Both kinds stay in
		// the route's order (transcripts, then files found only by a moment).
		const byFile = new Set<string>();
		const named: SourceSearchHit[] = [];
		const transcribed: SourceSearchHit[] = [];
		// A filter is on what the server measured, so the files on this computer are left out of one.
		const here = opts?.fileMatch ? [] : (onThisComputer?.hits ?? []);
		// Files found only by a card's meaning follow the rest; one listed already is not listed twice.
		const listedIds = new Set([...here, ...remote].map((h) => `${h.sourceId}::${h.item.id}`));
		const onlyMeant = (meantNow?.hits ?? []).filter((h) => !listedIds.has(`${h.sourceId}::${h.item.id}`));
		for (const hit of [...here, ...remote, ...onlyMeant]) {
			const id = `${hit.sourceId}::${hit.item.id}`;
			if (hit.matchedOn === "name") {
				if (byFile.has(id)) continue;
				byFile.add(id);
				named.push(hit);
			} else {
				transcribed.push(hit);
			}
		}
		const listed = [
			...rankByName(named, lowerQ),
			...transcribed.filter((h) => !byFile.has(`${h.sourceId}::${h.item.id}`)),
		].map((hit) => {
			const coverage = measured.get(`${hit.sourceId}::${hit.item.id}`);
			return coverage === undefined ? hit : { ...hit, coverage };
		});
		// Filtered here too, so a press narrows the rows at once; the server's
		// answer then replaces them, since a filtered search reaches further down.
		return opts?.fileMatch ? filterByFileMatch(listed, opts.fileMatch) : listed;
	}, [active, trimmed, remote, onThisComputer, meantNow, weak, opts?.fileMatch]);

	const allMoments = useMemo(() => {
		const local = onThisComputer?.moments;
		const merged = !local || local.size === 0 ? moments : new Map([...moments, ...local]);
		if (weak) return groupMoments(weak.moments);
		return meantNow ? withMeaningMoments(merged, meantNow.moments) : merged;
	}, [moments, onThisComputer, meantNow, weak]);

	return {
		hits,
		loading: loading || localLoading,
		error,
		active,
		moments: active ? allMoments : NO_MOMENTS,
		coverageCounts: active ? coverageCounts : null,
		partial: active && partial,
		possible: active && weak !== null,
		myFiles: active ? myFiles : null,
		refresh,
	};
}

/** "Whole video" or "72% of the video" on a search row, for a file that is mostly the query. */
export const FileCoverageBadge: React.FC<{ share?: number; className?: string }> = ({ share, className = "" }) => {
	const t = useTranslations("pipelineSources.sourceSearch");
	return typeof share === "number" && share >= MOSTLY_SHARE ? (
		<span
			title={t("coverageTitle")}
			className={`inline-flex items-center rounded-full border border-border bg-background-tertiary px-1.5 py-0.5 text-9px leading-none whitespace-nowrap text-text-secondary shrink-0 ${className}`}
		>
			{share >= WHOLE_SHARE
				? t("wholeVideo")
				: t("shareOfVideo", { percent: Math.max(1, Math.round(share * 100)) })}
		</span>
	) : null;
};

/**
 * All / Mostly this / Contains this over a search's files. Shows only once some
 * file is mostly the query, or a filter is on, so it can be taken off again.
 */
export const FileMatchFilter: React.FC<{
	value: FileMatch | null;
	onChange: (value: FileMatch | null) => void;
	counts: { mostly: number; contains: number } | null;
}> = ({ value, onChange, counts }) => {
	const t = useTranslations("pipelineSources.sourceSearch");
	if (!value && !counts?.mostly) return null;
	const options: ReadonlyArray<readonly [FileMatch | null, string]> = [
		[null, t("filterAll")],
		["mostly", counts ? t("mostlyThisCount", { count: counts.mostly }) : t("mostlyThis")],
		["contains", counts ? t("containsThisCount", { count: counts.contains }) : t("containsThis")],
	];
	return (
		<div role="group" aria-label={t("filterLabel")} className="flex flex-wrap gap-1 px-3 py-1.5">
			{options.map(([option, label]) => (
				<button
					key={label}
					type="button"
					aria-pressed={value === option}
					onClick={() => onChange(option)}
					className={`rounded-full border px-2 py-0.5 text-10px leading-none whitespace-nowrap transition-colors ${
						value === option
							? "border-primary/40 bg-primary/15 text-text-primary"
							: "border-border text-text-secondary hover:text-text-primary"
					}`}
				>
					{label}
				</button>
			))}
		</div>
	);
};

/**
 * "N moments" on a search row. It opens the row's moments under it; the row
 * renders the list (MomentList, at most ROW_MOMENT_LIMIT) with the id passed
 * as `controls`.
 */
export const MomentCountBadge: React.FC<{
	count: number;
	open: boolean;
	onToggle: () => void;
	/** The id of the list it opens. */
	controls?: string;
	className?: string;
}> = ({ count, open, onToggle, controls, className = "" }) => {
	const t = useTranslations("pipelineSources.sourceSearch");
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				onToggle();
			}}
			aria-expanded={open}
			aria-controls={controls}
			aria-label={open ? t("hideMomentsLabel", { count }) : t("showMomentsLabel", { count })}
			title={open ? t("hideMatches") : t("showMatches")}
			className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-9px leading-none whitespace-nowrap transition-colors shrink-0 ${
				open
					? "border-primary/40 bg-primary/20 text-primary"
					: "border-primary/30 bg-primary/10 text-primary hover:bg-primary/20"
			} ${className}`}
		>
			<Chevron size={9} aria-hidden />
			{t("moments", { count })}
		</button>
	);
};

/* ------------------------------------------------------------------ */
/*  Toolbar                                                            */
/* ------------------------------------------------------------------ */

/** Titles are pipelineSources.sourceSearch.viewModes.<mode>. */
const VIEW_MODES: Array<{
	mode: SourceViewMode;
	icon: typeof LayoutGrid;
}> = [
	{ mode: "large", icon: LayoutGrid },
	{ mode: "small", icon: Grid2x2 },
	{ mode: "list", icon: List },
];

export const SourceSearchField: React.FC<{
	query: string;
	onQueryChange: (q: string) => void;
	searching?: boolean;
	placeholder?: string;
}> = ({
	query,
	onQueryChange,
	searching,
	placeholder,
}) => {
	const t = useTranslations("pipelineSources.sourceSearch");
	const clear = useCallback(() => onQueryChange(""), [onQueryChange]);

	return (
		<div className="relative flex-1 min-w-0">
			{searching ? (
				<Loader2
					size={13}
					className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted animate-spin"
				/>
			) : (
				<Search
					size={13}
					className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
				/>
			)}
			<input
				// Not type="search": WebKit draws its own cancel button inside one,
				// which sits next to the clear button below and reads as two
				// delete controls. Escape-to-clear is handled here instead.
				type="text"
				value={query}
				onChange={(e) => onQueryChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Escape") clear();
				}}
				placeholder={placeholder ?? t("placeholder")}
				className="w-full bg-background-tertiary border border-border rounded-md pl-7 pr-7 py-1.5 text-11px text-text-primary placeholder:text-text-muted outline-none focus:border-primary"
			/>
			{query ? (
				<button
					type="button"
					onClick={clear}
					title={t("clearSearch")}
					className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-text-muted hover:text-text-primary transition-colors"
				>
					<X size={11} />
				</button>
			) : null}
		</div>
	);
};

export const SourceSearchBar: React.FC<{
	query: string;
	onQueryChange: (q: string) => void;
	viewMode: SourceViewMode;
	onViewModeChange: (mode: SourceViewMode) => void;
	searching?: boolean;
}> = ({ query, onQueryChange, viewMode, onViewModeChange, searching }) => {
	const t = useTranslations("pipelineSources.sourceSearch");
	return (
	<div className="px-3 py-2 border-b border-border flex items-center gap-2">
		<SourceSearchField
			query={query}
			onQueryChange={onQueryChange}
			searching={searching}
		/>
		<div className="flex items-center bg-background-tertiary border border-border rounded-md p-0.5 shrink-0">
			{VIEW_MODES.map(({ mode, icon: ViewIcon }) => (
				<button
					key={mode}
					type="button"
					onClick={() => onViewModeChange(mode)}
					title={t(`viewModes.${mode}`)}
					className={`p-1 rounded transition-colors ${
						viewMode === mode
							? "bg-background-elevated text-text-primary"
							: "text-text-muted hover:text-text-secondary"
					}`}
				>
					<ViewIcon size={12} />
				</button>
			))}
		</div>
	</div>
	);
};

/**
 * Container classes for a list of file items in the given view mode. Shared so
 * search results and the expanded accordion lay out identically.
 */
export function fileListClass(viewMode: SourceViewMode): string {
	if (viewMode === "large") return "grid grid-cols-2 gap-1.5";
	if (viewMode === "small") return "grid grid-cols-3 gap-1.5";
	return "";
}
