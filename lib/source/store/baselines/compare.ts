/**
 * How two answer sets compare (scripts/store-baselines.ts --compare,
 * scripts/store-trial-20.ts, and the shadow reads of lib/source/store/read.ts,
 * which is why it lives in lib: app code never imports from scripts/): per query, the overlap of the top results, how
 * far each one moved, and which fields differ; per reader, a pass or fail
 * against the thresholds below. Pure.
 *
 * Two kinds of reader, two kinds of threshold:
 *   - transcript, cards, links, details: the records are the same rows in
 *     another shape (lib/source/store/records), and each has an exact
 *     inverse. Every item must come back, with the same fields: 1.0.
 *   - search, similar, related, hubs: ranked answers. Postgres full-text
 *     ranking and turbopuffer's BM25 order ties differently, the rows'
 *     transcript queries are unordered and a HighLevel 429 drops files from
 *     reach (plan line 134), so a rerun of the rows readers alone already
 *     moves. What must hold is that the same files and moments are found;
 *     the order is reported, never failed on.
 */

import type { Answer, AnswerSet, Hit, Reader } from "./shapes";

export interface Threshold {
	/** Each metric's floor, per query. */
	min: Record<string, number>;
	/** Share of the reader's queries that must pass. */
	queries: number;
	why: string;
}

/** How many top results of the baseline are checked, and how deep the other answer is searched for them. */
export const TOP = 10;
export const DEPTH = 30;
/** Two moments are the same when they overlap once each is widened by this much (ms): fusion joins hits a few seconds apart. */
export const NEAR_MS = 3000;
/** Word times are compared to the ms they were rounded to. */
const WORD_MS = 1;

export const THRESHOLDS: Record<Reader, Threshold> = {
	transcript: {
		min: { recall: 1, precision: 1 },
		queries: 1,
		why: "segments keep every kept word with its times (transcriptFromSegments is the inverse): one word lost or moved is a bug",
	},
	cards: {
		min: { cardRecall: 1, cardPrecision: 1, posts: 1, linkRecall: 1, linkPrecision: 1, strengths: 1 },
		queries: 1,
		why: "card and link records are the rows reshaped (cardsFromRecords, linkRowsFromRecords): the graph is a pure function of them",
	},
	links: {
		min: { linkRecall: 1, linkPrecision: 1, strengths: 1 },
		queries: 1,
		why: "every link a build made inside the file is a record; pinned, hidden and cross-file links stay rows by design and are counted apart",
	},
	details: {
		min: { recall: 1, precision: 1 },
		queries: 1,
		why: "frames regroup the vision rows by still time and keep each as its row holds it (frames-2); the window is read back through the rows' own mapping (details-window.ts), so only rows without a time are left out",
	},
	search: {
		min: { fileRecall: 0.8, momentRecall: 0.6 },
		queries: 0.8,
		why: "Postgres ts_rank against BM25, five matchers fused into moments against records, and unordered transcript reads: the same files must be found (8 of 10), most moments (6 of 10) near the same time; order is reported only",
	},
	similar: {
		min: { fileRecall: 0.5, momentRecall: 0.4 },
		queries: 0.7,
		why: "the rows' find-similar adds face, figure and CLIP vectors that are not text records; labels and caption words alone should still find half the files",
	},
	related: {
		min: { strengthRecall: 0.9 },
		queries: 0.8,
		why: "cards ranked by how many signposts they share with the moment, at most 3 a file; at equal counts the rows take row order (uuid) and the records id order, so which tied cards and files fill the list differs by design (measured on the synthetic set: strengths all equal, files 0.76): the strengths must match; moments and files are reported",
	},
	hubs: {
		min: { keyRecall: 0.75, counts: 0.9 },
		queries: 1,
		why: "the same signposts counted over the same files; a hub may count more on records, never fewer: the rows read stops at 12,000 signpost rows per 150 files (lib/cards/store.ts signpostRows), which 20 long files pass",
	},
};

export interface QueryResult {
	query: string;
	reader: Reader;
	/** null: not compared (an answer is missing). */
	pass: boolean | null;
	metrics: Record<string, number>;
	notes: string[];
	diffs: string[];
}

export interface ReaderSummary {
	reader: Reader;
	compared: number;
	passed: number;
	skipped: number;
	pass: boolean | null;
	/** Mean of each metric over the compared queries. */
	means: Record<string, number>;
}

export interface CompareReport {
	results: QueryResult[];
	readers: ReaderSummary[];
	/** Every reader that was compared passed. */
	pass: boolean;
}

const ratio = (n: number, d: number, empty = 1) => (d === 0 ? empty : n / d);
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Counted items: a multiset. */
function counts(items: readonly string[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const it of items) out.set(it, (out.get(it) ?? 0) + 1);
	return out;
}

/** How many of `a` are in `b`, counting repeats. */
function shared(a: readonly string[], b: readonly string[]): number {
	const have = counts(b);
	let n = 0;
	for (const it of a) {
		const left = have.get(it) ?? 0;
		if (left > 0) {
			n += 1;
			have.set(it, left - 1);
		}
	}
	return n;
}

function missing(a: readonly string[], b: readonly string[], max = 5): string[] {
	const have = counts(b);
	const out: string[] = [];
	for (const it of a) {
		const left = have.get(it) ?? 0;
		if (left > 0) have.set(it, left - 1);
		else if (out.length < max) out.push(it);
	}
	return out;
}

const near = (a: Hit, b: Hit) => a.file === b.file && a.t0 - NEAR_MS <= b.t1 && b.t0 - NEAR_MS <= a.t1;

function distinctFiles(hits: readonly Hit[], n: number): string[] {
	const out: string[] = [];
	for (const h of hits) {
		if (out.length >= n) break;
		if (!out.includes(h.file)) out.push(h.file);
	}
	return out;
}

/** Ranked answers: files and moments of the baseline's top found in the other's top, and how far they moved. */
function compareHits(base: readonly Hit[], other: readonly Hit[]): Pick<QueryResult, "metrics" | "diffs" | "notes"> {
	const top = base.slice(0, TOP);
	const deep = other.slice(0, DEPTH);
	const files = distinctFiles(top, TOP);
	const otherFiles = new Set(distinctFiles(deep, DEPTH));
	const ranks: Array<number | null> = top.map((h) => {
		const i = deep.findIndex((o) => near(h, o));
		return i < 0 ? null : i;
	});
	const found = ranks.filter((r): r is number => r !== null);
	const shifts = ranks.flatMap((r, i) => (r === null ? [] : [Math.abs(r - i)]));
	const diffs = top.map((h, i) => `#${i + 1} ${h.file} ${h.t0}-${h.t1}${h.label ? ` ${h.label}` : ""} → ${ranks[i] === null ? "not found" : `#${(ranks[i] as number) + 1}`}`);
	const notes: string[] = [];
	if (!base.length && other.length) notes.push(`the baseline found nothing; this answer found ${other.length}`);
	return {
		metrics: {
			fileRecall: r3(ratio(files.filter((f) => otherFiles.has(f)).length, files.length)),
			momentRecall: r3(ratio(found.length, top.length)),
			top1: !top.length ? 1 : ranks[0] !== null && (ranks[0] as number) < 3 ? 1 : 0,
			rankShift: r3(ratio(shifts.reduce((s, x) => s + x, 0), shifts.length, 0)),
		},
		diffs,
		notes,
	};
}

/** Compare one answer with the baseline's. */
export function compareAnswer(base: Answer, other: Answer): Pick<QueryResult, "metrics" | "diffs" | "notes"> {
	if (base.reader !== other.reader) return { metrics: {}, diffs: [`a ${base.reader} answer against a ${other.reader} one`], notes: [] };
	switch (base.reader) {
		case "transcript": {
			const b = base.words;
			const o = (other as typeof base).words;
			let matched = 0;
			const diffs: string[] = [];
			for (let i = 0; i < Math.min(b.length, o.length); i++) {
				const [bt, bs, be] = b[i];
				const [ot, os, oe] = o[i];
				if (bt === ot && Math.abs(bs - os) <= WORD_MS && Math.abs(be - oe) <= WORD_MS) matched += 1;
				else if (diffs.length < 5) diffs.push(`word ${i}: ${JSON.stringify(b[i])} → ${JSON.stringify(o[i])}`);
			}
			if (b.length !== o.length) diffs.push(`${b.length} words → ${o.length}`);
			return { metrics: { recall: r3(ratio(matched, b.length)), precision: r3(ratio(matched, o.length)) }, diffs, notes: [] };
		}
		case "cards": {
			const o = other as typeof base;
			const twins = new Map<string, typeof o.cards>();
			for (const c of o.cards) twins.set(c.key, [...(twins.get(c.key) ?? []), c]);
			const bKeys = base.cards.map((c) => c.key);
			const oKeys = o.cards.map((c) => c.key);
			const diffs: string[] = [];
			let both = 0;
			let posts = 0;
			for (const c of base.cards) {
				const twin = twins.get(c.key)?.shift();
				if (!twin) continue;
				both += 1;
				if (twin.posts.join("|") === c.posts.join("|")) posts += 1;
				else if (diffs.length < 5) diffs.push(`card ${c.key} signposts ${c.posts.join(", ") || "none"} → ${twin.posts.join(", ") || "none"}`);
			}
			const links = compareLinks(base.links, o.links);
			for (const k of missing(bKeys, oKeys)) diffs.push(`card ${k} missing`);
			for (const k of missing(oKeys, bKeys)) diffs.push(`card ${k} extra`);
			return {
				metrics: {
					cardRecall: r3(ratio(shared(bKeys, oKeys), bKeys.length)),
					cardPrecision: r3(ratio(shared(oKeys, bKeys), oKeys.length)),
					posts: r3(ratio(posts, both)),
					...links.metrics,
				},
				diffs: [...diffs, ...links.diffs],
				notes: [],
			};
		}
		case "links": {
			const o = other as typeof base;
			const links = compareLinks(base.links, o.links);
			const notes = base.rowsOnly ? [`${base.rowsOnly} pinned, hidden or cross-file links stay rows (not compared)`] : [];
			return { ...links, notes };
		}
		case "details": {
			const o = (other as typeof base).items;
			const diffs = [...missing(base.items, o).map((x) => `missing ${x}`), ...missing(o, base.items).map((x) => `extra ${x}`)];
			return { metrics: { recall: r3(ratio(shared(base.items, o), base.items.length)), precision: r3(ratio(shared(o, base.items), o.length)) }, diffs, notes: [] };
		}
		case "search":
		case "similar":
			return compareHits(base.hits, (other as typeof base).hits);
		case "related": {
			const o = (other as typeof base).hits;
			const got = compareHits(base.hits, o);
			const strengths = (hits: readonly Hit[]) => hits.slice(0, TOP).map((h) => String(h.score ?? ""));
			got.metrics.strengthRecall = r3(ratio(shared(strengths(base.hits), strengths(o)), Math.min(TOP, base.hits.length)));
			return got;
		}
		case "hubs": {
			const o = (other as typeof base).hubs;
			const keys = base.hubs.map((h) => h.key);
			const oByKey = new Map(o.map((h) => [h.key, h]));
			const both = base.hubs.filter((h) => oByKey.has(h.key));
			// Fewer cards or files than the rows found is a loss; more is what the rows' read cap left out.
			const kept = both.filter((h) => {
				const twin = oByKey.get(h.key);
				return !!twin && twin.files >= h.files && twin.cards >= h.cards * 0.9;
			});
			const diffs = both.map((h) => {
				const twin = oByKey.get(h.key);
				return `hub ${h.key}: ${h.cards} cards in ${h.files} files → ${twin?.cards} in ${twin?.files}`;
			});
			for (const k of missing(keys, o.map((h) => h.key))) diffs.push(`hub ${k} missing`);
			const more = both.filter((h) => (oByKey.get(h.key)?.cards ?? 0) > h.cards).length;
			return {
				metrics: { keyRecall: r3(ratio(both.length, keys.length)), counts: r3(ratio(kept.length, both.length)) },
				diffs,
				notes: more ? [`${more} hubs count more cards on records`] : [],
			};
		}
	}
}

function compareLinks(
	base: ReadonlyArray<{ key: string; strength: number }>,
	other: ReadonlyArray<{ key: string; strength: number }>,
): Pick<QueryResult, "metrics" | "diffs"> {
	const bKeys = base.map((l) => l.key);
	const oKeys = other.map((l) => l.key);
	const oByKey = new Map(other.map((l) => [l.key, l]));
	const both = base.filter((l) => oByKey.has(l.key));
	const same = both.filter((l) => Math.abs((oByKey.get(l.key)?.strength ?? Number.NaN) - l.strength) <= 0.001);
	const diffs = [
		...missing(bKeys, oKeys).map((k) => `link ${k} missing`),
		...missing(oKeys, bKeys).map((k) => `link ${k} extra`),
		...both
			.filter((l) => !same.includes(l))
			.slice(0, 5)
			.map((l) => `link ${l.key} strength ${l.strength} → ${oByKey.get(l.key)?.strength}`),
	];
	return {
		metrics: {
			linkRecall: r3(ratio(shared(bKeys, oKeys), bKeys.length)),
			linkPrecision: r3(ratio(shared(oKeys, bKeys), oKeys.length)),
			strengths: r3(ratio(same.length, both.length)),
		},
		diffs,
	};
}

/** Compare every query two runs answered: `base` is the baseline (rows), `other` the run being checked. */
export function compareSets(base: AnswerSet, other: AnswerSet, thresholds: Record<Reader, Threshold> = THRESHOLDS): CompareReport {
	const theirs = new Map(other.answers.map((a) => [a.query, a]));
	const results: QueryResult[] = [];
	for (const b of base.answers) {
		const o = theirs.get(b.query);
		const notes: string[] = [];
		if (b.notSearched?.length) notes.push(`baseline did not search ${b.notSearched.join(", ")}`);
		if (o?.notSearched?.length) notes.push(`${other.reader} did not search ${o.notSearched.join(", ")}`);
		if (!b.answer) {
			results.push({ query: b.query, reader: b.reader, pass: null, metrics: {}, notes: [...notes, `no baseline answer${b.error ? `: ${b.error}` : ""}`], diffs: [] });
			continue;
		}
		if (!o?.answer) {
			const why = o ? `no answer: ${o.error ?? "empty"}` : "not asked";
			results.push({ query: b.query, reader: b.reader, pass: o ? false : null, metrics: {}, notes: [...notes, why], diffs: [] });
			continue;
		}
		const got = compareAnswer(b.answer, o.answer);
		const floor = thresholds[b.reader].min;
		const low = Object.entries(floor).filter(([k, v]) => !((got.metrics[k] ?? 0) >= v));
		results.push({
			query: b.query,
			reader: b.reader,
			pass: low.length === 0,
			metrics: got.metrics,
			notes: [...notes, ...got.notes, ...low.map(([k, v]) => `${k} ${got.metrics[k] ?? "–"} < ${v}`)],
			diffs: got.diffs,
		});
	}
	const readers: ReaderSummary[] = [];
	for (const reader of new Set(results.map((r) => r.reader))) {
		const mine = results.filter((r) => r.reader === reader);
		const compared = mine.filter((r) => r.pass !== null);
		const passed = compared.filter((r) => r.pass).length;
		const means: Record<string, number> = {};
		for (const k of new Set(compared.flatMap((r) => Object.keys(r.metrics)))) {
			const xs = compared.map((r) => r.metrics[k]).filter((x) => Number.isFinite(x));
			if (xs.length) means[k] = r3(xs.reduce((s, x) => s + x, 0) / xs.length);
		}
		readers.push({
			reader,
			compared: compared.length,
			passed,
			skipped: mine.length - compared.length,
			pass: compared.length ? passed / compared.length >= thresholds[reader].queries : null,
			means,
		});
	}
	return { results, readers, pass: readers.every((r) => r.pass !== false) };
}

const shownMetrics = (m: Record<string, number>) =>
	Object.entries(m)
		.map(([k, v]) => `${k} ${v}`)
		.join(", ");

/** The report as lines: each query, then each reader against its threshold. */
export function reportText(report: CompareReport, opts: { diffs?: number; thresholds?: Record<Reader, Threshold> } = {}): string {
	const thresholds = opts.thresholds ?? THRESHOLDS;
	const lines: string[] = [];
	for (const r of report.results) {
		const mark = r.pass === null ? "SKIP" : r.pass ? "pass" : "FAIL";
		lines.push(`${mark} ${r.query}: ${shownMetrics(r.metrics) || "–"}${r.notes.length ? `; ${r.notes.join("; ")}` : ""}`);
		for (const d of r.pass === false || r.reader === "search" || r.reader === "similar" ? r.diffs.slice(0, opts.diffs ?? 3) : []) lines.push(`    ${d}`);
	}
	lines.push("");
	for (const s of report.readers) {
		const t = thresholds[s.reader];
		const mark = s.pass === null ? "SKIP" : s.pass ? "PASS" : "FAIL";
		lines.push(
			`${mark} ${s.reader}: ${s.passed}/${s.compared} queries passed (needs ${Math.round(t.queries * 100)}%)${s.skipped ? `, ${s.skipped} skipped` : ""}; means ${shownMetrics(s.means) || "–"}; floors ${shownMetrics(t.min)}`,
		);
	}
	lines.push(report.pass ? "All compared readers passed." : "Some readers failed.");
	return lines.join("\n");
}
