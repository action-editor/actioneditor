/**
 * scripts/mcp-eval/run.ts — CLI for the offline MCP eval (see README.md).
 *
 *   pnpm exec tsx scripts/mcp-eval/run.ts --provider anthropic|openai|scripted \
 *     --model <id>[,<id>…] [--catalog full|guided] [--tasks id,id] \
 *     [--out report.json] [--concurrency 2]
 *
 * Exit code: 0 every task passed, 1 some failed, 2 bad arguments or setup.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
	compareReports,
	DEFAULT_TASKS_FILE,
	type EvalCatalog,
	type EvalReport,
	formatResults,
	formatSummary,
	loadTaskFile,
	type Provider,
	runSuite,
	type SuiteJob,
	scriptedProvider,
	summarize,
	taskRunnableIn,
	toolCapError,
	toolSurface,
	validateTaskFile,
} from "./harness";
import { anthropicProvider, openaiCompatProvider } from "./providers";

const USAGE = `usage: pnpm exec tsx scripts/mcp-eval/run.ts --provider anthropic|openai|scripted --model <id>[,<id>...]
  [--catalog full|guided]   run every task on this catalog (default: each task's own)
  [--tasks id,id]           only these tasks
  [--out report.json]       write the full report
  [--concurrency 2] [--repeat 1] [--max-turns N] [--max-tokens N]
  [--effort low|medium|high|xhigh|max]      anthropic output_config.effort
  [--no-cache]                              anthropic: no cache breakpoints
  [--temperature T] [--extra-body JSON]     openai only
  [--allow-over-cap]                        openai: send more than 128 tools anyway
  [--scripted-wrong]                        scripted: make each task's trap mistake
  [--baseline old-report.json] [--tasks-file path] [--timeout-ms 600000] [--verbose]
env: anthropic needs ANTHROPIC_API_KEY (ANTHROPIC_BASE_URL optional);
     openai needs OPENAI_COMPAT_URL (base incl. /v1) and OPENAI_COMPAT_KEY if the server wants one.`;

export interface CliOptions {
	provider: "anthropic" | "openai" | "scripted";
	models: string[];
	catalog?: EvalCatalog;
	tasks?: string[];
	out?: string;
	concurrency: number;
	repeat: number;
	maxTurns?: number;
	maxTokens?: number;
	effort?: string;
	cache: boolean;
	temperature?: number;
	extraBody?: Record<string, unknown>;
	allowOverCap: boolean;
	scriptedWrong: boolean;
	baseline?: string;
	tasksFile: string;
	verbose: boolean;
	timeoutMs?: number;
}

function int(v: string | undefined, name: string, min: number): number | undefined {
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}`);
	return n;
}

export function parseCli(argv: string[]): CliOptions | { error: string } | { help: true } {
	let values: Record<string, string | boolean | undefined>;
	try {
		({ values } = parseArgs({
			args: argv,
			allowPositionals: false,
			options: {
				provider: { type: "string" },
				model: { type: "string" },
				catalog: { type: "string" },
				tasks: { type: "string" },
				out: { type: "string" },
				concurrency: { type: "string" },
				repeat: { type: "string" },
				"max-turns": { type: "string" },
				"max-tokens": { type: "string" },
				effort: { type: "string" },
				"no-cache": { type: "boolean" },
				temperature: { type: "string" },
				"extra-body": { type: "string" },
				"allow-over-cap": { type: "boolean" },
				"scripted-wrong": { type: "boolean" },
				baseline: { type: "string" },
				"tasks-file": { type: "string" },
				"timeout-ms": { type: "string" },
				verbose: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			},
		}) as { values: Record<string, string | boolean | undefined> });
	} catch (err) {
		return { error: (err as Error).message };
	}
	if (values.help) return { help: true };
	const s = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
	const provider = s("provider");
	if (provider !== "anthropic" && provider !== "openai" && provider !== "scripted")
		return { error: "--provider must be anthropic, openai or scripted" };
	const models = (s("model") ?? (provider === "scripted" ? "" : ""))
		.split(",")
		.map((m) => m.trim())
		.filter(Boolean);
	if (!models.length && provider !== "scripted") return { error: "--model is required" };
	const catalog = s("catalog");
	if (catalog !== undefined && catalog !== "full" && catalog !== "guided")
		return { error: "--catalog must be full or guided" };
	if (provider === "anthropic" && s("temperature") !== undefined)
		return { error: "--temperature is openai only (anthropic-version 2026-10-21 rejects it)" };
	if (provider !== "openai" && s("extra-body") !== undefined) return { error: "--extra-body is openai only" };
	if (provider !== "scripted" && values["scripted-wrong"]) return { error: "--scripted-wrong needs --provider scripted" };
	let extraBody: Record<string, unknown> | undefined;
	if (s("extra-body") !== undefined) {
		try {
			const v = JSON.parse(s("extra-body") as string) as unknown;
			if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
			extraBody = v as Record<string, unknown>;
		} catch (err) {
			return { error: `--extra-body must be a JSON object: ${(err as Error).message}` };
		}
	}
	const temperature = s("temperature") === undefined ? undefined : Number(s("temperature"));
	if (temperature !== undefined && !Number.isFinite(temperature)) return { error: "--temperature must be a number" };
	try {
		return {
			provider,
			models,
			...(catalog ? { catalog } : {}),
			...(s("tasks") ? { tasks: (s("tasks") as string).split(",").map((t) => t.trim()).filter(Boolean) } : {}),
			...(s("out") ? { out: s("out") } : {}),
			concurrency: int(s("concurrency"), "concurrency", 1) ?? 2,
			repeat: int(s("repeat"), "repeat", 1) ?? 1,
			maxTurns: int(s("max-turns"), "max-turns", 1),
			maxTokens: int(s("max-tokens"), "max-tokens", 1),
			effort: s("effort"),
			cache: !values["no-cache"],
			temperature,
			extraBody,
			allowOverCap: !!values["allow-over-cap"],
			scriptedWrong: !!values["scripted-wrong"],
			baseline: s("baseline"),
			tasksFile: s("tasks-file") ?? DEFAULT_TASKS_FILE,
			verbose: !!values.verbose,
			timeoutMs: int(s("timeout-ms"), "timeout-ms", 1000),
		} as CliOptions;
	} catch (err) {
		return { error: (err as Error).message };
	}
}

export interface CliIo {
	log: (s: string) => void;
	error: (s: string) => void;
	env: Record<string, string | undefined>;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
}

function gitSha(): string | undefined {
	try {
		const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
		return r.status === 0 ? r.stdout.trim() : undefined;
	} catch {
		return undefined;
	}
}

function buildProviders(o: CliOptions, io: CliIo): Provider[] | string {
	const http = { fetchImpl: io.fetchImpl, sleep: io.sleep, timeoutMs: o.timeoutMs };
	if (o.provider === "scripted") {
		const names = o.models.length ? o.models : [o.scriptedWrong ? "scripted-wrong" : "scripted"];
		return names.map((model) => scriptedProvider({ wrong: o.scriptedWrong, model }));
	}
	if (o.provider === "anthropic") {
		const apiKey = io.env.ANTHROPIC_API_KEY;
		if (!apiKey) return "ANTHROPIC_API_KEY is not set";
		return o.models.map((model) =>
			anthropicProvider({
				...http,
				apiKey,
				model,
				baseUrl: io.env.ANTHROPIC_BASE_URL,
				maxTokens: o.maxTokens,
				effort: o.effort,
				cache: o.cache,
			}),
		);
	}
	const baseUrl = io.env.OPENAI_COMPAT_URL;
	if (!baseUrl) return "OPENAI_COMPAT_URL is not set (the server's base URL, including /v1)";
	return o.models.map((model) =>
		openaiCompatProvider({
			...http,
			baseUrl,
			apiKey: io.env.OPENAI_COMPAT_KEY,
			model,
			maxTokens: o.maxTokens,
			temperature: o.temperature,
			extraBody: o.extraBody,
		}),
	);
}

export async function main(argv: string[], io: CliIo): Promise<number> {
	const parsed = parseCli(argv);
	if ("help" in parsed) {
		io.log(USAGE);
		return 0;
	}
	if ("error" in parsed) {
		io.error(`${parsed.error}\n\n${USAGE}`);
		return 2;
	}
	const o = parsed;
	let file: ReturnType<typeof loadTaskFile>;
	try {
		file = loadTaskFile(o.tasksFile);
	} catch (err) {
		io.error(`cannot read ${o.tasksFile}: ${(err as Error).message}`);
		return 2;
	}
	const problems = validateTaskFile(file);
	if (problems.length) {
		io.error(`${o.tasksFile} has problems:\n  ${problems.join("\n  ")}`);
		return 2;
	}
	let tasks = file.tasks;
	if (o.tasks) {
		const unknown = o.tasks.filter((id) => !tasks.some((t) => t.id === id));
		if (unknown.length) {
			io.error(`unknown task id(s): ${unknown.join(", ")}`);
			return 2;
		}
		tasks = tasks.filter((t) => o.tasks?.includes(t.id));
	}

	// Fail before the first request when a catalog is over the provider's tool cap.
	const catalogs = new Set<EvalCatalog>(
		tasks.filter((t) => taskRunnableIn(t, o.catalog ?? t.catalog)).map((t) => o.catalog ?? t.catalog),
	);
	for (const c of catalogs) {
		const why = toolCapError(o.provider, toolSurface(c).count, o.allowOverCap);
		if (why) {
			io.error(`${c} catalog: ${why}`);
			return 2;
		}
	}

	const providers = buildProviders(o, io);
	if (typeof providers === "string") {
		io.error(providers);
		return 2;
	}

	const startedAt = new Date().toISOString();
	const jobs: SuiteJob[] = [];
	for (const provider of providers)
		for (const task of tasks)
			for (let repeat = 0; repeat < o.repeat; repeat++) jobs.push({ task, provider, repeat });
	const results = await runSuite(jobs, {
		concurrency: o.concurrency,
		catalog: o.catalog,
		maxTurns: o.maxTurns,
		sharedFixtures: file.sharedFixtures,
		keepTranscript: !!o.out,
		...(o.verbose ? { log: io.log } : {}),
	});
	const summary = summarize(results, o.catalog);
	const report: EvalReport = {
		version: 1,
		startedAt,
		finishedAt: new Date().toISOString(),
		provider: o.provider,
		models: providers.map((p) => p.model),
		catalog: o.catalog ?? "per-task",
		surfaces: Object.fromEntries(
			[...new Set<EvalCatalog>([...catalogs, ...(o.catalog ? [o.catalog] : [])])].map((c) => {
				const s = toolSurface(c);
				return [c, { count: s.count, bytes: s.bytes, systemBytes: s.systemBytes, sha: s.sha }];
			}),
		),
		options: {
			tasks: tasks.map((t) => t.id),
			repeat: o.repeat,
			concurrency: o.concurrency,
			maxTurns: o.maxTurns ?? "per-task",
			maxTokens: o.maxTokens ?? "default",
			effort: o.effort ?? "default",
			cache: o.cache,
			...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
			...(o.extraBody ? { extraBody: o.extraBody } : {}),
			...(o.scriptedWrong ? { scriptedWrong: true } : {}),
		},
		git: { sha: gitSha() },
		results,
		summary,
	};

	io.log(formatResults(results));
	io.log("");
	io.log(formatSummary(summary));
	for (const [c, s] of Object.entries(report.surfaces))
		io.log(`${c} catalog: ${s.count} tools, ${s.bytes} bytes, instructions ${s.systemBytes} bytes, sha ${s.sha}`);
	if (o.baseline) {
		try {
			const baseline = JSON.parse(readFileSync(o.baseline, "utf8")) as EvalReport;
			io.log("");
			io.log(compareReports(baseline, report));
		} catch (err) {
			io.error(`cannot read baseline ${o.baseline}: ${(err as Error).message}`);
		}
	}
	if (o.out) {
		writeFileSync(o.out, `${JSON.stringify(report, null, 2)}\n`);
		io.log(`report: ${o.out}`);
	}
	return results.every((r) => r.success || r.skipped) ? 0 : 1;
}

const invokedDirectly = /(^|[\\/])run\.[cm]?[jt]s$/.test(process.argv[1] ?? "");
if (invokedDirectly) {
	main(process.argv.slice(2), {
		log: (s) => console.log(s),
		error: (s) => console.error(s),
		env: process.env,
	}).then(
		(code) => process.exit(code),
		(err) => {
			console.error(err);
			process.exit(2);
		},
	);
}
