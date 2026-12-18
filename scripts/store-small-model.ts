/**
 * Five briefs given to a 3B-class model that has only findCards and
 * makeSequence (store-baselines/small-model.ts), over the records of a dump
 * held in the in-memory store (the same operations a tab runs; the
 * turbopuffer store answers alike, tested). Checks that every call parses,
 * that the picks are refs the model was shown, and that each cut is usable.
 *
 *   pnpm exec tsx scripts/store-small-model.ts --from-fixtures <dir> --scripted
 *   pnpm exec tsx scripts/store-small-model.ts --from-fixtures <dir> --llama http://127.0.0.1:8089 [--model phi3.5-mini-instruct] [--briefs briefs.json]
 *     [--mode free|guided|both] (both by default) [--trace] (each call and what its answer showed) [--show] (each cut)
 *
 * --llama is a llama-server serving the catalog's smallest 3B-class GGUF
 * (lib/llm/backends/model-catalog.ts phi3.5-mini-instruct), started apart, for example:
 *   llama-server -hf bartowski/Phi-3.5-mini-instruct-GGUF:Q4_K_M --port 8089 -c 8192
 * The baselines on record were taken with Llama 3.2 3B, since removed from the catalog.
 * This script starts no model, box or tab. --briefs takes a JSON list of {id, text, maxSec, words}
 * (the default five are about the synthetic files' talk).
 */

import { readFileSync } from "node:fs";
import { bundleStore } from "../lib/source/store/store";
import { buildRecords, readDump, scopeOf } from "./store-baselines/dump";
import { BRIEFS, type Brief, briefsText, llamaServerAsk, type Mode, runBrief, scriptedAsk } from "./store-baselines/small-model";

async function main() {
	const argv = process.argv.slice(2);
	const flag = (name: string) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? (argv[i + 1] ?? "") : undefined;
	};
	const dir = flag("from-fixtures");
	const llama = flag("llama");
	if (!dir || (!llama && !argv.includes("--scripted"))) {
		console.log("Say --from-fixtures <dir> and either --scripted or --llama <url> (see the top of scripts/store-small-model.ts).");
		process.exitCode = 1;
		return;
	}
	const briefsPath = flag("briefs");
	const briefs: Brief[] = briefsPath ? (JSON.parse(readFileSync(briefsPath, "utf8")) as Brief[]) : [...BRIEFS];
	const model = flag("model") || (llama ? "phi3.5-mini-instruct" : "scripted");
	const { files } = readDump(dir);
	const built = await buildRecords(files);
	const store = bundleStore();
	for (const b of built) await store.putRecords(b.records);
	const scope = scopeOf(built);
	const durations = new Map(built.map((b) => [`${b.ref.provider}::${b.ref.fileId}`, b.ref.durationSec ?? Number.POSITIVE_INFINITY]));
	const stats = { replies: 0, droppedSchema: 0 };
	const ask = llama ? llamaServerAsk(llama, { stats }) : scriptedAsk(briefs);
	const modeFlag = flag("mode") || "both";
	if (!["free", "guided", "both"].includes(modeFlag)) throw new Error("--mode is free, guided or both");
	const modes: Mode[] = modeFlag === "both" ? ["free", "guided"] : [modeFlag as Mode];
	console.log(`${briefs.length} briefs, model ${model}, over ${files.length} files, ${modes.join(" and ")}.`);
	const results = [];
	for (const mode of modes) for (const brief of briefs) results.push(await runBrief(ask, model, brief, { store, scope, durations }, { mode }));
	console.log(briefsText(results));
	if (llama) console.log(`${stats.replies} replies; the server refused the schema ${stats.droppedSchema} times (then answered without it).`);
	if (argv.includes("--trace")) {
		for (const r of results) {
			console.log(`\n${r.brief} (${r.mode}):`);
			for (const [i, t] of r.turns.entries()) {
				console.log(`  ${i + 1}. ${t.call ? JSON.stringify(t.call) : `no call (${t.why})`}${t.shown ? ` → ${t.shown.cards} cards, ${t.shown.clips} clips` : ""}`);
			}
		}
	}
	if (argv.includes("--show")) for (const r of results) if (r.cut) console.log(`\n${r.brief}:\n${r.cut.text}`);
	if (results.some((r) => !r.pass) && !llama) process.exitCode = 1;
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
});
