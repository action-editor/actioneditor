/**
 * Reads what scripts/model-compare wrote to .tmp/model-compare/results.jsonl,
 * and scores every saved answer again with the rules as they are now: a fix to
 * the scoring needs no new run.
 *
 *   pnpm exec tsx scripts/model-compare/report.ts                 one row per model
 *   pnpm exec tsx scripts/model-compare/report.ts misses [model]  what went wrong, in words
 *   pnpm exec tsx scripts/model-compare/report.ts cases           every case against every model
 *   pnpm exec tsx scripts/model-compare/report.ts copy [case]     the social copy, side by side
 *   pnpm exec tsx scripts/model-compare/report.ts clips [model]   the clips each model picked
 *   pnpm exec tsx scripts/model-compare/report.ts replies [case]  what the Director said back
 *   pnpm exec tsx scripts/model-compare/report.ts json            the first table as JSON
 *
 * With --results name.jsonl it reads the answers a server started with the same words wrote.
 */
import fs from "node:fs";
import path from "node:path";
import { MODELS } from "./models.mjs";
import { ENGLISH_TALK, HINDI_TALK, judgeModelClips } from "./page/cases-clips";
import { DIRECTOR_CASES, HINDI_CASES, judge, PATCH_CASES, patchMissing, STEP_CASES, STEP_PATCHES } from "./page/cases-director";
import { HINDI_SOCIAL, OWN_LANGUAGE, ownTags, SOCIAL_CASES, socialProblems } from "./page/cases-social";
import { runDirectorMcpTool, startCase, takeCase } from "./page/editor-sim";
import { stubDomParser } from "./stub-dom";

stubDomParser();

// Rows of a JSON file: what is in them is written by page/entry.ts.
// biome-ignore lint/suspicious/noExplicitAny: read loosely, printed only
type Row = Record<string, any>;

const words = process.argv.slice(2);
const named = words.indexOf("--results");
const [, results = "results.jsonl"] = named < 0 ? [] : words.splice(named, 2);
const FILE = path.resolve(import.meta.dirname, "../../.tmp/model-compare", path.basename(results));
const rows: Row[] = fs.existsSync(FILE) ? fs.readFileSync(FILE, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const [view = "table", pick] = words;

/** The verdict of the current rules on a saved answer. Kinds that need no second look keep theirs. */
async function scored(row: Row): Promise<Row> {
	if (row.error) return row;
	const social = [...SOCIAL_CASES, ...HINDI_SOCIAL, ...OWN_LANGUAGE].find((c) => c.id === row.test);
	if (row.copy && social) {
		// Rows from before the question had a name of its own are told by their prompt.
		const written = (row.llm ?? []).findLast((c: Row) => c.step === "social-tags" || /List \d+ hashtags for a/.test(c.prompt ?? ""))?.text;
		const problems = socialProblems(social, written ? { ...row.copy, tags: ownTags(written) } : row.copy);
		return { ...row, ok: problems.length === 0, why: problems.join("; "), problems };
	}
	const talk = [ENGLISH_TALK, HINDI_TALK].find((t) => t.id === row.test);
	if (row.details && talk) {
		const found = row.details.map((d: Row) => ({ ...d, detection_method: d.detection_method ?? row.method }));
		return { ...row, ...judgeModelClips(talk, found) };
	}
	const change = [...PATCH_CASES, ...STEP_PATCHES].find((c) => c.id === row.test);
	if (row.patch && change) {
		const missing = patchMissing(change, row.patch);
		return { ...row, ok: !missing, why: missing ?? "" };
	}
	const turn = { director: DIRECTOR_CASES, hindi: HINDI_CASES, steps: STEP_CASES }[row.suite as string]?.find((c) => c.id === row.test);
	if (row.calls && turn) {
		startCase(turn.project, turn.files ?? []);
		for (const { tool, args } of row.calls) await runDirectorMcpTool(tool, args ?? {}, { detailLimit: 4000 });
		return { ...row, ...judge(turn, { ...takeCase(), reply: row.reply, waiting: row.waiting === true }) };
	}
	return row;
}

// A case run again after a fix replaces the run before it.
const runs: Row[] = [];
for (const row of new Map(rows.filter((r) => r.kind === "run").map((r) => [r.key, r])).values()) runs.push(await scored(row));
const order = [...MODELS.map((m) => m.id), ...new Set(runs.map((r) => r.model))];
const ids = [...new Set(order)].filter((id) => runs.some((r) => r.model === id) || rows.some((r) => r.kind === "load" && r.model === id));
const labelOf = (id: string) => MODELS.find((m) => m.id === id)?.label ?? id;

const median = (list: number[]) => {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
const of = (list: Row[]) => ({ ok: list.filter((r) => r.ok).length, all: list.length });
const share = (list: Row[]) => {
	const { ok, all } = of(list);
	return all ? `${ok}/${all}` : "–";
};

/** The same step with the same arguments, done again: the model did not see it was finished. */
const repeats = (r: Row) => {
	const seen = (r.calls ?? []).map((c: Row) => JSON.stringify([c.tool, c.args]));
	return new Set(seen).size < seen.length;
};

function summary(id: string) {
	const mine = runs.filter((r) => r.model === id);
	const by = (suite: string) => mine.filter((r) => r.suite === suite);
	const turns = [...by("director"), ...by("hindi").filter((r) => r.calls)];
	const english = by("director");
	const clips = by("clips");
	const speed = by("speed").at(-1)?.llm ?? [];
	const load = rows.filter((r) => r.kind === "load" && r.model === id);
	const answers = mine.flatMap((r) => r.llm ?? []);
	const sum = (list: Row[], key: string) => list.reduce((n, r) => n + (r[key] ?? 0), 0);
	return {
		model: labelOf(id),
		loaded: load.some((r) => r.ok),
		loadSeconds: median(load.filter((r) => r.ok && !r.downloaded).map((r) => r.ms / 1000)),
		readPerSec: speed[0]?.readPerSec ?? null,
		writePerSec: speed[1]?.writePerSec ?? null,
		director: of(english),
		firstTool: { ok: english.filter((r) => r.toolRight).length, all: english.length },
		repeated: { ok: turns.filter(repeats).length, all: turns.length },
		turnSeconds: median(turns.map((r) => r.ms / 1000)),
		intent: of(by("intent")),
		storyboard: of(by("storyboard")),
		steps: of(by("steps")),
		next: of(by("next")),
		clips: { good: sum(clips, "good"), want: sum(clips, "want"), traps: sum(clips, "traps"), other: sum(clips, "other"), clean: sum(clips, "clean"), runs: clips.length, seconds: median(clips.map((r) => r.ms / 1000)) },
		social: of(by("social")),
		language: of(by("language")),
		hindi: of(by("hindi")),
		cutOff: answers.filter((c) => c.finish === "length" && !/^Speed check/.test(c.step)).length,
		answers: answers.length,
		hiddenRuns: mine.filter((r) => r.hidden).length,
		breakdowns: rows.filter((r) => r.kind === "breakdown" && r.model === id).length,
		/** The app loaded the model again by itself: its engine was nearly full, or had failed. */
		reloads: answers.flatMap((c) => c.reloads ?? []).length,
	};
}

const fixed = (n: number | null | undefined, digits = 0) => (n === null || n === undefined ? "–" : n.toFixed(digits));
const pair = ({ ok, all }: { ok: number; all: number }) => (all ? `${ok}/${all}` : "–");

if (view === "table") {
	console.log("| Model | Director | Right tool first | Repeated a finished step | Messages read | Storyboard | Several steps | Sees what is left | Good clips | Clips to leave out | Social | In the talk's own language | Hindi | Turn | Reads /s | Writes /s | Cut off |");
	console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	for (const id of ids) {
		const s = summary(id);
		console.log(`| ${s.model}${s.loaded ? "" : " (did not load)"} | ${pair(s.director)} | ${pair(s.firstTool)} | ${pair(s.repeated)} | ${pair(s.intent)} | ${pair(s.storyboard)} | ${pair(s.steps)} | ${pair(s.next)} | ${s.clips.runs ? `${s.clips.good}/${s.clips.want}` : "–"} | ${s.clips.runs ? s.clips.traps : "–"} | ${pair(s.social)} | ${pair(s.language)} | ${pair(s.hindi)} | ${fixed(s.turnSeconds)} s | ${fixed(s.readPerSec)} | ${fixed(s.writePerSec, 1)} | ${s.cutOff}/${s.answers} |`);
	}
	const odd = ids.map(summary).filter((s) => s.hiddenRuns || s.breakdowns || s.reloads);
	for (const s of odd) console.log(`${s.model}: ${s.hiddenRuns} runs with the tab in the background, ${s.reloads} times loaded again by the app, ${s.breakdowns} breakdowns.`);
} else if (view === "json") {
	console.log(JSON.stringify(ids.map((id) => ({ id, ...summary(id) })), null, "\t"));
} else if (view === "misses") {
	for (const id of ids.filter((x) => !pick || x === pick)) {
		console.log(`\n## ${labelOf(id)}`);
		for (const r of runs.filter((x) => x.model === id && !x.ok)) {
			const did = r.calls ? ` | did: ${r.calls.map((c: Row) => `${c.tool}${c.ok ? "" : " (refused)"}`).join(" → ") || "nothing"} | said: ${String(r.reply ?? "").replace(/\s+/g, " ").slice(0, 140)}` : "";
			console.log(`- ${r.suite} ${r.test} #${r.repeat}: ${r.why}${did}`);
		}
	}
} else if (view === "cases") {
	const tests = [...new Set(runs.filter((r) => r.suite !== "speed").map((r) => `${r.suite}|${r.test}`))];
	console.log(`| Case | ${ids.map(labelOf).join(" | ")} |`);
	console.log(`|---|${ids.map(() => "---").join("|")}|`);
	for (const test of tests) {
		const [suite, name] = test.split("|");
		console.log(`| ${suite}: ${name} | ${ids.map((id) => share(runs.filter((r) => r.model === id && r.suite === suite && r.test === name))).join(" | ")} |`);
	}
} else if (view === "copy") {
	for (const test of [...new Set(runs.filter((r) => r.copy).map((r) => r.test))].filter((t) => !pick || t === pick)) {
		console.log(`\n# ${test}`);
		for (const r of runs.filter((x) => x.copy && x.test === test)) {
			const { title, description, tags, call_to_action, youtube_title, youtube_description } = r.copy;
			console.log(`\n## ${labelOf(r.model)} #${r.repeat}${r.why ? `  [${r.why}]` : ""}\ntitle: ${title}\ndescription: ${description}\ntags: ${tags.join(" ")}\nCTA: ${call_to_action}${youtube_title ? `\nYouTube title: ${youtube_title}\nYouTube description: ${youtube_description}` : ""}`);
		}
	}
} else if (view === "clips") {
	for (const r of runs.filter((x) => x.clips && (!pick || x.model === pick))) {
		console.log(`\n## ${labelOf(r.model)} ${r.test} #${r.repeat}: ${r.good} of ${r.want} good, ${r.traps} to leave out, ${r.other} other, ${r.clean} cut cleanly, ${Math.round(r.ms / 1000)} s${r.method === "llm" ? "" : ` (${r.method})`}`);
		for (const c of r.clips) console.log(`  ${c.start}-${c.end}  ${c.is ? `${c.is.kind === "good" ? "✓" : "✗"} ${c.is.name}` : "· nothing marked"}${c.clean ? " (clean cut)" : ""}  "${c.title}"`);
	}
} else if (view === "replies") {
	for (const test of [...new Set(runs.filter((r) => r.calls).map((r) => r.test))].filter((t) => !pick || t === pick)) {
		console.log(`\n# ${test}`);
		for (const r of runs.filter((x) => x.calls && x.test === test)) console.log(`- ${r.ok ? "✓" : "✗"} ${labelOf(r.model)}: ${String(r.reply).replace(/\s+/g, " ")}`);
	}
} else {
	console.error(`no view "${view}"`);
	process.exit(1);
}
