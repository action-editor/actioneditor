/**
 * The fixed queries of a baseline, made from the files' own rows so the same
 * dump always gives the same queries (and a rerun reads exactly what the
 * capture read). Pure.
 *
 * Per file: its transcript, its cards and graph, its stored links, the
 * previewer's details in two 6-second windows, find-similar at 40% and the
 * related moments of the speech card nearest the middle. Across the files:
 * a rare word and a phrase of each file's transcript, the most common
 * on-screen line and object label, and the hubs.
 */

import { type FileDump, refOf } from "./dump";
import type { Query } from "./shapes";

const STOP = new Set(
	"about above after again against because been before being below between both could didn't does doing during each every first from further have having here into itself just like more most other ought over really same should some such than that their theirs them themselves then there these they this those through under until very want were what when where which while who whom will with would your yours yourself".split(
		" ",
	),
);

const tokens = (text: string) => text.toLowerCase().match(/[a-z][a-z']+/g) ?? [];
const content = (w: string) => w.length >= 5 && !STOP.has(w);

interface Word {
	text: string;
	start: number;
	end: number;
}

function wordsOf(d: FileDump): Word[] {
	const list = (d.rows.transcript?.words ?? []) as Array<Record<string, unknown>>;
	const out: Word[] = [];
	for (const w of list) {
		if (w?.deleted === true) continue;
		const text = String(w?.text ?? w?.word ?? "").trim();
		const start = Number(w?.start);
		const end = Number(w?.end);
		if (text && Number.isFinite(start) && Number.isFinite(end)) out.push({ text, start, end });
	}
	return out;
}

/** The content word said least often but at least twice; ties alphabetical. */
function rareWord(words: readonly Word[]): string | null {
	const n = new Map<string, number>();
	for (const w of words) for (const t of tokens(w.text)) if (content(t)) n.set(t, (n.get(t) ?? 0) + 1);
	const ranked = [...n].filter(([, c]) => c >= 2).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
	return ranked[0]?.[0] ?? null;
}

/** Two content words in a row from the middle of the file onward. */
function phrase(words: readonly Word[]): string | null {
	const flatWords = words.flatMap((w) => tokens(w.text));
	for (let i = Math.floor(flatWords.length / 2); i < flatWords.length - 1; i++) {
		if (content(flatWords[i]) && content(flatWords[i + 1])) return `${flatWords[i]} ${flatWords[i + 1]}`;
	}
	return null;
}

function mostCommon(values: readonly string[]): string | null {
	const n = new Map<string, number>();
	for (const v of values) if (v) n.set(v, (n.get(v) ?? 0) + 1);
	return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

const at = (sec: number) => Math.round(sec * 100) / 100;

/** The speech card nearest the middle of the file, in seconds. */
function middleCard(d: FileDump, mid: number): { t0: number; t1: number } | null {
	let best: { t0: number; t1: number } | null = null;
	for (const c of (d.rows.cards?.cards ?? []) as unknown as Array<Record<string, unknown>>) {
		if (c.kind !== "speech") continue;
		const t0 = c.t0_ms !== undefined ? Number(c.t0_ms) / 1000 : Number(c.t0);
		const t1 = c.t1_ms !== undefined ? Number(c.t1_ms) / 1000 : Number(c.t1);
		if (!Number.isFinite(t0) || !Number.isFinite(t1)) continue;
		if (!best || Math.abs((t0 + t1) / 2 - mid) < Math.abs((best.t0 + best.t1) / 2 - mid)) best = { t0, t1 };
	}
	return best;
}

export const MAX_SEARCHES = 40;

/** The queries for these files, in a fixed order with stable ids. */
export function planQueries(files: readonly FileDump[]): Query[] {
	const out: Query[] = [];
	const searches = new Map<string, string>();
	files.forEach((d, i) => {
		const n = String(i + 1).padStart(2, "0");
		const file = refOf(d);
		const length = file.durationSec ?? 0;
		out.push({ id: `${n}-transcript`, reader: "transcript", file });
		out.push({ id: `${n}-cards`, reader: "cards", file });
		out.push({ id: `${n}-links`, reader: "links", file });
		if (length > 12) {
			for (const [tag, share] of [
				["a", 0.25],
				["b", 0.6],
			] as const) {
				const from = Math.floor(length * share);
				out.push({ id: `${n}-details-${tag}`, reader: "details", file, fromSec: from, toSec: from + 6 });
			}
			out.push({ id: `${n}-similar`, reader: "similar", file, tSec: at(length * 0.4) });
		}
		const card = middleCard(d, length / 2);
		if (card) out.push({ id: `${n}-related`, reader: "related", file, t0: at(card.t0), t1: at(card.t1) });
		const words = wordsOf(d);
		const rare = rareWord(words);
		if (rare && !searches.has(rare)) searches.set(rare, `a word file ${n} says rarely`);
		const two = phrase(words);
		if (two && !searches.has(two)) searches.set(two, `two words file ${n} says`);
	});
	const lines = files.flatMap((d) => ((d.rows.vision?.textRegions ?? []) as Array<{ text?: string | null }>).map((r) => (r.text ?? "").trim().toLowerCase()));
	const line = mostCommon(lines.filter((l) => l.length >= 4));
	if (line && !searches.has(line)) searches.set(line, "the most common on-screen line");
	const labels = files.flatMap((d) => ((d.rows.vision?.objectTags ?? []) as Array<{ label?: string }>).map((r) => String(r.label ?? "").toLowerCase()));
	const label = mostCommon(labels.filter((l) => l && l !== "person"));
	if (label && !searches.has(label)) searches.set(label, "the most common object");
	[...searches].slice(0, MAX_SEARCHES).forEach(([q, why], i) => {
		out.push({ id: `search-${String(i + 1).padStart(2, "0")}`, reader: "search", q, why });
	});
	if (files.length) out.push({ id: "hubs", reader: "hubs" });
	return out;
}
