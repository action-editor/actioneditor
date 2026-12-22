/**
 * The look-alike windows in the source store, checked end to end with real
 * windows: the ones a tab and a box made from the same clips
 * (scripts/clip-window-parity.ts leaves tab-windows.json and box-windows.json
 * in TRIAL_DIR). Writes both sides through lib/source/store/look.ts under
 * made-up providers, then, reading only from the store:
 *
 *   - every window read back against the one sent (what 16 bits cost);
 *   - the tab's window against the box's at the same time;
 *   - a typed description (each side's own text vector) against both sides' windows;
 *   - a window as the query (find similar) against the other side's windows;
 *   - how typical each window is of its file against the exact figure.
 *
 * Usage: TRIAL_DIR=<folder> npx tsx scripts/look-store-check.ts [--keep]
 * The records are removed afterwards unless --keep. Needs TURBOPUFFER_API_KEY.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "dotenv";

config({ path: ".env.local" });

type SideFile = { name: string; durationSec: number; windows: Array<{ t0: number; t1: number; embedding: number[] }> };
type Side = { files: SideFile[]; queries: Array<{ query: string; embedding: number[] }> };

const DIR = process.env.TRIAL_DIR ?? "./clip-window-parity";
const cos = (a: number[], b: number[]) => {
	let d = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		d += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return d / (Math.sqrt(na * nb) || 1);
};
const stats = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return `median ${s[Math.floor(s.length / 2)]?.toFixed(4)}, lowest ${s[0]?.toFixed(4)}, of ${s.length}`;
};

async function main() {
	const look = await import("@/lib/source/store/look");
	const { storeRequest } = await import("@/lib/source/store/turbopuffer");
	(await import("./store-account")).useTrialAccount();
	const sides: Record<"tab" | "box", Side> = {
		tab: JSON.parse(readFileSync(join(DIR, "tab-windows.json"), "utf8")),
		box: JSON.parse(readFileSync(join(DIR, "box-windows.json"), "utf8")),
	};
	const provider = (side: string) => `look-check-${side}`;
	const refs = (side: "tab" | "box") => sides[side].files.map((f) => ({ provider: provider(side), fileId: f.name }));
	const keys: string[] = [];
	try {
		let started = Date.now();
		for (const side of ["tab", "box"] as const) {
			for (const f of sides[side].files) {
				await look.putLookWindows(provider(side), f.name, f.windows);
				keys.push(await look.storeFileKey(provider(side), f.name));
			}
		}
		const total = sides.tab.files.reduce((n, f) => n + f.windows.length, 0) + sides.box.files.reduce((n, f) => n + f.windows.length, 0);
		console.log(`written: ${total} windows of ${sides.tab.files.length} clips from each side in ${Date.now() - started} ms`);

		// Read back.
		started = Date.now();
		const back: Record<string, Map<string, Map<number, number[]>>> = { tab: new Map(), box: new Map() };
		const kept: number[] = [];
		for (const side of ["tab", "box"] as const) {
			for (const f of sides[side].files) {
				const rows = await look.readLookWindows({ provider: provider(side), fileId: f.name, vectors: true });
				if (rows.length !== f.windows.length) throw new Error(`${side} ${f.name}: ${rows.length} read back of ${f.windows.length} written`);
				const byT0 = new Map(rows.map((r) => [r.t0, r.embedding ?? []]));
				back[side].set(f.name, byT0);
				for (const w of f.windows) kept.push(cos(w.embedding, byT0.get(Number(w.t0.toFixed(3))) ?? byT0.get(w.t0) ?? []));
			}
		}
		console.log(`read back in ${Date.now() - started} ms; sent against stored (16 bits): ${stats(kept)}`);

		// Tab against box, from the store.
		const pair: number[] = [];
		for (const f of sides.tab.files) {
			const box = back.box.get(f.name);
			for (const [t0, v] of back.tab.get(f.name) ?? []) {
				const other = box?.get(t0);
				if (other) pair.push(cos(v, other));
			}
		}
		console.log(`the same window from a tab and from a box: ${stats(pair)}`);

		// A typed description.
		const all = [...refs("tab"), ...refs("box")];
		const name = (h: { provider: string; fileId: string; t0: number }) => `${h.fileId}@${h.t0}`;
		let sameTop = 0;
		let overlap = 0;
		let exactSame = 0;
		const times: number[] = [];
		for (const q of sides.tab.queries) {
			const boxQ = sides.box.queries.find((x) => x.query === q.query);
			if (!boxQ) continue;
			const t = Date.now();
			const [tabWords, boxWords] = await Promise.all([
				look.searchLookWindows({ files: refs("box"), embedding: q.embedding, limit: 10 }),
				look.searchLookWindows({ files: refs("box"), embedding: boxQ.embedding, limit: 10 }),
			]);
			const onTab = await look.searchLookWindows({ files: refs("tab"), embedding: q.embedding, limit: 10 });
			times.push(Date.now() - t);
			if (name(tabWords[0]) === name(boxWords[0])) sameTop++;
			// The store's order against an exact one over the same vectors.
			const exact = sides.box.files
				.flatMap((f) => f.windows.map((w) => ({ fileId: f.name, provider: "", t0: w.t0, score: cos(w.embedding, boxQ.embedding) })))
				.sort((x, y) => y.score - x.score)
				.slice(0, 10)
				.map(name);
			exactSame += boxWords.map(name).filter((id, i) => exact[i] === id).length;
			const a = new Set(onTab.map(name));
			overlap += boxWords.filter((h) => a.has(name(h))).length;
			console.log(`  "${q.query}": ${boxWords[0].fileId} at ${boxWords[0].t0} s (${boxWords[0].score.toFixed(3)}); tab's windows with the tab's words: ${onTab[0].fileId} at ${onTab[0].t0} s (${onTab[0].score.toFixed(3)})`);
		}
		const n = sides.tab.queries.length;
		console.log(`the store's top 10 against an exact search of the same vectors: ${exactSame} of ${n * 10} places the same`);
		console.log(`typed description: the same first window whichever side embedded the words in ${sameTop} of ${n}; tab windows + tab words against box windows + box words share ${(overlap / n).toFixed(1)} of the top 10; three searches took a median ${[...times].sort((x, y) => x - y)[Math.floor(times.length / 2)]} ms`);

		// A window as the query.
		let found = 0;
		let sameClip = 0;
		let asked = 0;
		for (const f of sides.tab.files) {
			const windows = f.windows.filter((_, i) => i % Math.max(1, Math.floor(f.windows.length / 4)) === 0).slice(0, 4);
			const vectors = await look.lookVectorsAt({ provider: provider("tab"), fileId: f.name }, windows.map((w) => w.t0));
			for (const v of vectors) {
				asked++;
				const hits = await look.searchLookWindows({ files: refs("box"), embedding: v.embedding ?? [], limit: 3 });
				if (hits[0]?.fileId === f.name && Math.abs(hits[0].t0 - v.t0) < 0.01) found++;
				if (hits[0]?.fileId === f.name) sameClip++;
			}
		}
		console.log(`a tab window as the query: the box's window of the same clip and time came first in ${found} of ${asked}, a window of the same clip in ${sameClip}`);

		// How typical.
		const drift: number[] = [];
		for (const f of sides.box.files) {
			const got = await look.lookCentrality({ provider: provider("box"), fileId: f.name });
			const centre = new Array<number>(512).fill(0);
			for (const w of f.windows) for (let i = 0; i < 512; i++) centre[i] += w.embedding[i];
			if (got.length !== f.windows.length) throw new Error(`${f.name}: ${got.length} likenesses for ${f.windows.length} windows`);
			f.windows.forEach((w, i) => drift.push(Math.abs(cos(w.embedding, centre) - got[i].likeness)));
		}
		console.log(`how typical each window is: furthest from the exact figure ${Math.max(...drift).toFixed(4)} over ${drift.length} windows`);
		console.log(`all windows of all files, from the caller's reach of ${all.length} files: ${(await look.searchLookWindows({ files: all, embedding: sides.tab.queries[0].embedding, limit: 5 })).length} hits`);
	} finally {
		if (!process.argv.includes("--keep") && keys.length) {
			await storeRequest(look.LOOK_NAMESPACE, "", { delete_by_filter: ["file", "In", keys] });
			console.log(`removed the ${keys.length} check files' records`);
		}
	}
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	},
);
