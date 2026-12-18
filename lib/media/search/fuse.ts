/**
 * lib/media/search/fuse.ts — one ranked list of moments from several matchers.
 *
 * Each matcher scores its own hits 0..1, and on its own each is a weak signal:
 * a transcript says a word, a caption model saw a thing, a tag fired. Where
 * two of them land within a few seconds of each other in the same file, they
 * are probably describing the same moment, and that agreement is worth more
 * than either score. So hits are clustered per file by time, each cluster
 * keeps the best score per source, and the moment's score is the weighted sum
 * plus a bonus for every extra source that agrees.
 *
 * Pure: no server imports and no Node APIs, because the browser fuses the hits
 * it finds itself with the same rules.
 */

import { clusterByGap } from "@/lib/linking/spans";
import { type FileCoverage, mostlySources } from "./coverage";
import {
	type MatchSource,
	type MomentHit,
	type RawHit,
	reachableKeyOf,
} from "./types";

/** How much a perfect hit from each source is worth. */
export const SOURCE_WEIGHT: Record<MatchSource, number> = {
	name: 1,
	transcript: 1,
	caption: 0.9,
	ocr: 0.8,
	entity: 0.8,
	visual: 0.7,
	meaning: 0.75,
	object: 0.5,
};

/** A hit starting this many seconds after a cluster ends still joins it. */
export const CLUSTER_WINDOW_SEC = 3;

/** Added to a moment's score for each source beyond the first. */
export const AGREEMENT_BONUS = 0.35;

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/** Order among sources that weigh the same: spoken words first, a filename last. */
const TIE_ORDER: readonly MatchSource[] = [
	"transcript",
	"caption",
	"ocr",
	"entity",
	"meaning",
	"visual",
	"object",
	"name",
];

/** Sources whose hits carry the still a moment shows, preferred in this order. */
const STILL_SOURCES: readonly MatchSource[] = ["caption", "visual"];

/** Products of different weights and scores that are equal on paper differ in the last bits. */
const EPSILON = 1e-9;

export interface FuseOptions {
	/** Default CLUSTER_WINDOW_SEC. */
	windowSec?: number;
	/** Most moments returned. Default DEFAULT_LIMIT, at most MAX_LIMIT. */
	limit?: number;
	/** File display data, keyed by `reachableKeyOf(provider, fileId)`. */
	names?: Map<string, { name: string; sourceId: string; url?: string | null }>;
	/**
	 * How much of each file matched, keyed like `names`. A matcher covering most of
	 * a file stays out of the clusters, so it does not chain everything else into
	 * one moment, and its hits come back as one moment marked `standing`, ranked
	 * by score like any other. A file with no entry is clustered as usual.
	 */
	coverage?: ReadonlyMap<string, FileCoverage>;
}

function tieRank(source: MatchSource): number {
	const at = TIE_ORDER.indexOf(source);
	return at === -1 ? TIE_ORDER.length : at;
}

function isMatchSource(value: unknown): value is MatchSource {
	return typeof value === "string" && Object.hasOwn(SOURCE_WEIGHT, value);
}

/** A hit fit to cluster, or null. Non-finite times drop it; an end before the start becomes the start. */
function cleanHit(hit: RawHit): RawHit | null {
	if (!hit || typeof hit !== "object") return null;
	if (typeof hit.provider !== "string" || !hit.provider) return null;
	if (typeof hit.fileId !== "string" || !hit.fileId) return null;
	if (!isMatchSource(hit.source)) return null;
	if (!Number.isFinite(hit.t0) || !Number.isFinite(hit.t1)) return null;
	const score = Number.isFinite(hit.score)
		? Math.min(1, Math.max(0, hit.score))
		: 0;
	return {
		provider: hit.provider,
		fileId: hit.fileId,
		t0: hit.t0,
		t1: Math.max(hit.t0, hit.t1),
		source: hit.source,
		score,
		snippet: typeof hit.snippet === "string" ? hit.snippet : "",
		stillUrl:
			typeof hit.stillUrl === "string" && hit.stillUrl ? hit.stillUrl : null,
	};
}

interface Cluster {
	provider: string;
	fileId: string;
	t0: number;
	t1: number;
	/** The best hit of each source in the cluster. */
	best: Map<MatchSource, RawHit>;
	/** Every hit that carries a still, for picking the moment's still. */
	stills: RawHit[];
}

function openCluster(hit: RawHit): Cluster {
	const cluster: Cluster = {
		provider: hit.provider,
		fileId: hit.fileId,
		t0: hit.t0,
		t1: hit.t1,
		best: new Map(),
		stills: [],
	};
	addHit(cluster, hit);
	return cluster;
}

function addHit(cluster: Cluster, hit: RawHit): void {
	cluster.t1 = Math.max(cluster.t1, hit.t1);
	const current = cluster.best.get(hit.source);
	// Equal scores keep the first, unless only the newcomer has words to show.
	if (
		!current ||
		hit.score > current.score ||
		(hit.score === current.score && !current.snippet && hit.snippet)
	) {
		cluster.best.set(hit.source, hit);
	}
	if (hit.stillUrl) cluster.stills.push(hit);
}

/** weight × score of a source's best hit in the cluster. */
function strength(cluster: Cluster, source: MatchSource): number {
	return SOURCE_WEIGHT[source] * (cluster.best.get(source)?.score ?? 0);
}

/** Highest weight × score first; ties by TIE_ORDER. */
function byStrength(cluster: Cluster) {
	return (a: MatchSource, b: MatchSource) => {
		const diff = strength(cluster, b) - strength(cluster, a);
		if (Math.abs(diff) > EPSILON) return diff;
		return tieRank(a) - tieRank(b);
	};
}

/** A caption or visual hit's still first, else any hit's; the strongest such hit wins. */
function pickStill(cluster: Cluster): string | null {
	const preferred = (s: MatchSource) => (STILL_SOURCES.includes(s) ? 0 : 1);
	let pick: RawHit | null = null;
	for (const hit of cluster.stills) {
		if (!pick) {
			pick = hit;
			continue;
		}
		const tier = preferred(hit.source) - preferred(pick.source);
		if (tier !== 0) {
			if (tier < 0) pick = hit;
			continue;
		}
		const diff =
			SOURCE_WEIGHT[hit.source] * hit.score -
			SOURCE_WEIGHT[pick.source] * pick.score;
		if (diff > EPSILON) pick = hit;
		else if (
			Math.abs(diff) <= EPSILON &&
			tieRank(hit.source) < tieRank(pick.source)
		) {
			pick = hit;
		}
	}
	return pick?.stillUrl ?? null;
}

function toMoment(
	cluster: Cluster,
	meta: { name: string; sourceId: string; url?: string | null } | undefined,
): MomentHit {
	const sources = [...cluster.best.keys()];
	let score = 0;
	for (const source of sources) score += strength(cluster, source);
	score += AGREEMENT_BONUS * (sources.length - 1);

	const matchedOn = [...sources].sort(
		(a, b) => SOURCE_WEIGHT[b] - SOURCE_WEIGHT[a] || tieRank(a) - tieRank(b),
	);
	const snippet =
		[...sources]
			.sort(byStrength(cluster))
			.map((source) => cluster.best.get(source)?.snippet ?? "")
			.find((text) => text.length > 0) ?? "";

	return {
		provider: cluster.provider,
		fileId: cluster.fileId,
		sourceId: meta?.sourceId ?? "",
		name: meta?.name || cluster.fileId,
		url: meta?.url ?? null,
		t0: cluster.t0,
		t1: cluster.t1,
		score,
		matchedOn,
		snippet,
		stillUrl: pickStill(cluster),
	};
}

function clampLimit(limit: number | undefined): number {
	if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit as number)));
}

function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A rows matcher's own cut (search.ts ROW_CUTS): the most hits its function
 * returns for `sources`, best first by `by`, then by time. `rank` is
 * RawHit.ranked.rank (search_moments and search_text_regions order by
 * ts_rank_cd); `score` is the hit's own score (search_tags orders its tags by
 * theirs, objects and names in one cut).
 */
export interface MatcherCut {
	sources: readonly MatchSource[];
	max: number;
	by: "rank" | "score";
}

/**
 * The hits of a search read in parts (records for some files, rows for the
 * rest, D5) cut as one read of every file cuts them: per cut, its best `max`
 * by its own order, then time, then file. Each part kept its own best `max`
 * of its files, so together they hold every hit one read would keep, and
 * more. Hits of no cut, and a `rank` cut's hits without a rank, are kept.
 * Returns the hits kept, in their order and the same objects, and how many
 * were left out.
 */
export function cutJointly(hits: readonly RawHit[], cuts: readonly MatcherCut[]): { hits: RawHit[]; left: number } {
	const out = new Set<RawHit>();
	for (const cut of cuts) {
		const value = (h: RawHit): number => (cut.by === "rank" ? (h.ranked?.rank ?? Number.NaN) : h.score);
		const mine = hits.filter((h) => cut.sources.includes(h.source) && Number.isFinite(value(h)));
		if (mine.length <= cut.max) continue;
		mine.sort((a, b) => value(b) - value(a) || a.t0 - b.t0 || compareText(a.provider, b.provider) || compareText(a.fileId, b.fileId));
		for (const h of mine.slice(cut.max)) out.add(h);
	}
	return { hits: out.size > 0 ? hits.filter((h) => !out.has(h)) : [...hits], left: out.size };
}

/**
 * The hits of matchers that score rank / best (RawHit.ranked: caption, ocr)
 * scored again against the best rank of their matcher among all `hits`, as
 * the matcher scores them (rank / best × scale; 0.5 × scale when no rank is
 * above 0). A search read in parts (records for some files, rows for the
 * rest) has each part score against its own best; one ranking needs one
 * best, the one a read of every file would have found. Hits whose score does
 * not change are the same objects; the others are copies.
 */
export function rescoreRanks(hits: readonly RawHit[]): RawHit[] {
	const best = new Map<MatchSource, number>();
	for (const h of hits) {
		if (h.ranked && Number.isFinite(h.ranked.rank)) best.set(h.source, Math.max(best.get(h.source) ?? 0, h.ranked.rank));
	}
	return hits.map((h) => {
		if (!h.ranked || !Number.isFinite(h.ranked.rank)) return h;
		const top = best.get(h.source) ?? 0;
		const share = top > 0 ? h.ranked.rank / top : 0.5;
		const score = Math.min(1, Math.max(0, share * h.ranked.scale));
		return score === h.score ? h : { ...h, score };
	});
}

/**
 * Cluster hits into moments and rank them. Per file, hits sorted by start join
 * the open cluster while they start no later than `windowSec` after its end.
 * A moment scores Σ weight × best score per source, plus AGREEMENT_BONUS for
 * each source beyond the first. Sorted by score, then start, then file id.
 */
export function fuseHits(raw: RawHit[], opts: FuseOptions = {}): MomentHit[] {
	const windowSec =
		Number.isFinite(opts.windowSec) && (opts.windowSec as number) >= 0
			? (opts.windowSec as number)
			: CLUSTER_WINDOW_SEC;
	const limit = clampLimit(opts.limit);

	const byFile = new Map<string, RawHit[]>();
	for (const candidate of raw ?? []) {
		const hit = cleanHit(candidate);
		if (!hit) continue;
		const key = reachableKeyOf(hit.provider, hit.fileId);
		const list = byFile.get(key);
		if (list) list.push(hit);
		else byFile.set(key, [hit]);
	}

	const moments: MomentHit[] = [];
	for (const [key, hits] of byFile) {
		hits.sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
		const meta = opts.names?.get(key);
		const coverage = opts.coverage?.get(key);
		const standing = mostlySources(coverage);
		const asCluster = (group: readonly RawHit[]): Cluster => {
			const cluster = openCluster(group[0]);
			for (const hit of group.slice(1)) addHit(cluster, hit);
			return cluster;
		};
		const timed = hits.filter((hit) => !standing.has(hit.source));
		for (const group of clusterByGap(timed, windowSec, { touching: true })) {
			moments.push(toMoment(asCluster(group), meta));
		}
		// Hits of a matcher that covers most of the file are one moment, whatever their times.
		const spreadHits = hits.filter((hit) => standing.has(hit.source));
		const spread = spreadHits.length > 0 ? asCluster(spreadHits) : null;
		if (spread) {
			// Row caps can cut a long file's hits short; the measure read every row.
			const spans = [...standing].map((source) => coverage?.bySource[source]);
			const t0 = Math.min(spread.t0, ...spans.map((span) => span?.t0 ?? spread.t0));
			const t1 = Math.max(spread.t1, ...spans.map((span) => span?.t1 ?? spread.t1));
			moments.push({ ...toMoment(spread, meta), t0, t1, standing: true, coverage: coverage?.share ?? 0 });
		}
	}

	moments.sort((a, b) => {
		const diff = b.score - a.score;
		if (Math.abs(diff) > EPSILON) return diff;
		return (
			a.t0 - b.t0 ||
			compareText(a.fileId, b.fileId) ||
			compareText(a.provider, b.provider)
		);
	});
	return moments.slice(0, limit);
}

/**
 * Roll moments up per file, keyed by `reachableKeyOf`: the best moment, its
 * score as the file's score, and how many moments the file had among those
 * given. Entries are ordered best file first (score, then count, then the
 * earlier best moment).
 */
export function rankFiles(
	moments: MomentHit[],
): Map<string, { score: number; count: number; best: MomentHit }> {
	const byFile = new Map<
		string,
		{ score: number; count: number; best: MomentHit }
	>();
	for (const moment of moments ?? []) {
		const key = reachableKeyOf(moment.provider, moment.fileId);
		const entry = byFile.get(key);
		if (!entry) {
			byFile.set(key, { score: moment.score, count: 1, best: moment });
			continue;
		}
		entry.count += 1;
		const diff = moment.score - entry.best.score;
		if (diff > EPSILON || (Math.abs(diff) <= EPSILON && moment.t0 < entry.best.t0)) {
			entry.best = moment;
			entry.score = moment.score;
		}
	}
	return new Map(
		[...byFile.entries()].sort(([keyA, a], [keyB, b]) => {
			const diff = b.score - a.score;
			if (Math.abs(diff) > EPSILON) return diff;
			return b.count - a.count || a.best.t0 - b.best.t0 || compareText(keyA, keyB);
		}),
	);
}

/** The words of a query worth matching; the rule lives in lib/linking/text.ts. */
export { queryWords as tokenizeQuery } from "@/lib/linking/text";
