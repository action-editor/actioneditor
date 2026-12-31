/**
 * An idle machine asks the site for work every few minutes instead of every few seconds, and the write
 * that ends a job reaches the site (workers/ai-image-video/src/wake-cadence.mjs).
 *
 * Every kind of machine runs here against a site that notes what it is asked, on a clock the test moves:
 * the thin servers' loop as it is imported; the box controller and the AWS panel, which start a box when
 * they are imported, from the text of their own functions; the desktop app's file, bundled as the app
 * bundles it, with Electron and ComfyUI left out.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { build } from "esbuild";
import { MACHINE_SILENCE_MS } from "../lib/mcp/job-staleness";
import { withLeaseEpoch } from "../workers/ai-image-video/src/claim-v2-client.mjs";
import { boxIdle, boxReport, handsOverWork, nextPollMs } from "../workers/ai-image-video/src/drain-policy.mjs";
import { drainTimingParams, startTick, summarizeTick } from "../workers/ai-image-video/src/drain-timing.mjs";
import { cancelJob, jobSignal, runWithJobCancel } from "../workers/ai-image-video/src/job-cancel.mjs";
import { idleExitDue } from "../workers/ai-image-video/src/own-cloud.mjs";
import { createSaladJobLoop } from "../workers/ai-image-video/src/salad-job-loop.mjs";
import {
	answerWithinMs,
	createQuiet,
	createQuietLoop,
	isLastWrite,
	isUnansweredPatch,
	patchUntilAnswered,
	QUIET_AFTER_WORK_MS,
	START_ANSWER_MS,
	START_RETRY_WAITS_MS,
} from "../workers/ai-image-video/src/wake-cadence.mjs";

// biome-ignore lint/suspicious/noExplicitAny: requests, replies and stand-ins are loose objects
type Json = Record<string, any>;

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** The site takes this long to answer. */
const LATENCY_MS = 200;
/** A machine asks 15 s after the last answer. */
const USUAL_GAP_MS = 15 * SEC + LATENCY_MS;
/** The site keeps a claim it has no work for this long, as the machine asks it to. One it answers with a quiet time comes back at once. */
const CLAIM_WAIT_MS = 10 * SEC;
/** How long a job that a test hands out runs. */
const JOB_MS = 30 * SEC;

// ─── The clock, the site and the machines ───────────────────────────────────

/** Let everything that waits for no timer happen. */
async function settle() {
	for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * `advance` lets time pass: timers fire and the uptime runs. `jump` moves only what the clock says: it was
 * set, or the computer slept, when neither a timer nor the uptime runs.
 */
function fakeClock() {
	let passed = 0;
	let shift = 1_800_000_000_000;
	let seq = 0;
	const timers = new Map<number, { at: number; fn: () => void; every?: number; limit?: true }>();
	const add = (fn: () => void, ms: unknown, every?: number, limit?: true) => {
		seq += 1;
		timers.set(seq, { at: passed + Math.max(0, Number(ms) || 0), fn, ...(every ? { every } : {}), limit });
		return seq;
	};
	const drop = (id: number) => void timers.delete(id);
	const now = () => passed + shift;
	return {
		now,
		passed: () => passed,
		upSec: () => passed / 1_000,
		/** How many timers are set, the time limits of requests left out: they keep no program running. */
		waiting: () => [...timers.values()].filter((timer) => !timer.limit).length,
		Date: class extends Date {
			static now() {
				return now();
			}
		},
		setTimeout: ((fn: () => void, ms: number) => add(fn, ms)) as unknown as typeof setTimeout,
		clearTimeout: drop as unknown as typeof clearTimeout,
		setInterval: ((fn: () => void, ms: number) => add(fn, ms, ms)) as unknown as typeof setInterval,
		clearInterval: drop as unknown as typeof clearInterval,
		sleep: (ms: number) => new Promise<void>((resolve) => add(resolve, ms)),
		AbortSignal: {
			timeout: (ms: number) => {
				const limit = new AbortController();
				add(() => limit.abort(new Error("no answer in time")), ms, undefined, true);
				return limit.signal;
			},
		},
		jump(ms: number) {
			shift += ms;
		},
		async advance(ms: number) {
			const end = passed + ms;
			await settle();
			for (;;) {
				const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
				if (!due) break;
				const [id, timer] = due;
				passed = timer.at;
				if (timer.every) timer.at += timer.every;
				else timers.delete(id);
				timer.fn();
				await settle();
			}
			passed = end;
			await settle();
		},
	};
}
type Clock = ReturnType<typeof fakeClock>;

type Route = "pending" | "claim" | "heartbeat" | "jobs";
/** `silent`: the site got the request, and its answer never comes. `ms`: it takes that much longer to answer. */
type Reply = { status?: number; body?: unknown; throws?: Error; silent?: boolean; ms?: number };
interface Call {
	at: number;
	route: Route;
	url: string;
	query: Json;
	body: Json;
	/** The ask says that the machine has nothing to do. */
	quiet: boolean;
}

/** A site that notes every request and answers it. `quietMs`: what it grants an ask that wishes for quiet, also beside a job, where a machine is not to take it. */
function fakeSite(clock: Clock, quietMs?: unknown) {
	const calls: Call[] = [];
	const site = {
		calls,
		quietMs,
		/** The work the next ask brings. */
		jobs: [] as Json[],
		/** Answers that come before the usual ones. */
		next: { pending: [], claim: [], heartbeat: [], jobs: [] } as Record<Route, Reply[]>,
		/** What a pending reply says about claim v2. */
		claimV2: null as Json | null,
		/** When the last job, or other work, ended. */
		workEnded: 0,
		of: (route: Route) => calls.filter((call) => call.route === route),
		asks: () => calls.filter((call) => call.route === "pending" || call.route === "claim"),
		fetch: (async (url: string, init?: RequestInit) => {
			const address = new URL(url);
			// A file a job works on.
			if (address.host === "files.example") return new Response("png");
			const route = address.pathname.split("/").at(-1) as Route;
			const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
			const quiet = address.searchParams.get("quiet") === "1" || body.quiet === true;
			calls.push({ at: clock.passed(), route, url, query: Object.fromEntries(address.searchParams), body, quiet });
			const reply: Reply = site.next[route].shift() ?? { body: usual(route, quiet) };
			const givenUp = new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
			const { jobs, quietMs: granted } = (reply.body ?? {}) as Json;
			const ms = LATENCY_MS + (reply.ms ?? 0) + (route === "claim" && jobs?.length === 0 && granted === undefined ? body.waitMs : 0);
			await (reply.silent ? givenUp : Promise.race([clock.sleep(ms), givenUp]));
			if (reply.throws) throw reply.throws;
			const status = reply.status ?? 200;
			return { ok: status >= 200 && status < 300, status, json: async () => reply.body ?? {} } as unknown as Response;
		}) as unknown as typeof fetch,
	};
	function usual(route: Route, quiet: boolean): Json {
		if (route !== "pending" && route !== "claim") return { ok: true };
		const jobs = route === "pending" && site.claimV2 ? [] : site.jobs.splice(0);
		const grant = quiet && site.quietMs !== undefined ? { quietMs: site.quietMs } : {};
		if (route === "claim") return { v2: true, runnerKind: site.claimV2?.runnerKind, lanes: site.claimV2?.lanes, jobs, ...grant };
		return { users: [], comfyJobs: jobs, ...(site.claimV2 ? { claimV2: site.claimV2 } : {}), ...grant };
	}
	return site;
}
type Site = ReturnType<typeof fakeSite>;

interface Machine {
	start(): unknown;
	/** What makes it ask at once: the site's call, or a new link where the site has no address for it. */
	wake(): unknown;
	/** Something it reports changes: the field and its new value. */
	change(): [string, string];
}

const silentConsole = { log() {}, warn() {}, error() {} };

/** Run the text of a file's own functions, with every name it takes from elsewhere handed in. */
function runText(text: string, scope: Json): Json {
	return new Function(...Object.keys(scope), text)(...Object.values(scope)) as Json;
}

/** The text of a file from one mark up to the next. The first is there once. */
function between(src: string, from: string, to: string): string {
	const start = src.indexOf(from);
	assert.ok(start >= 0 && !src.includes(from, start + 1), `once in the file: ${from}`);
	const end = src.indexOf(to, start);
	assert.ok(end > start, `after it in the file: ${to}`);
	return src.slice(start, end);
}

/** A top-level function of a file. */
function functionText(src: string, name: string): string {
	const head = src.includes(`\nasync function ${name}(`) ? `\nasync function ${name}(` : `\nfunction ${name}(`;
	return `${between(src, head, "\n}\n")}\n}\n`;
}

const CONTROLLER = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");

/** The box controller: its asks, its heartbeats, the loop of main() and the first half of the drain tick. */
function controller(clock: Clock, site: Site, over: Json = {}) {
	const box = {
		contexts: 0,
		sessionPages: [] as string[],
		activeJobs: 0,
		held: new Map<string, Json>(),
		writing: null as string | null,
		comfyBusy: false,
		livestream: "off",
		installing: false,
		prefetching: false,
		loadingFiles: false,
		/** Its pages do not answer. */
		deaf: false,
		report: {} as Json,
	};
	const exits: number[] = [];
	/** What its open pages were told: to rest or to go on, and for whom there is work. */
	const told: Array<{ rest: boolean; users: string[] }> = [];
	let looks = 0;
	let wake = () => {};
	const text = [
		between(CONTROLLER, "const quiet = createQuiet();", "\n"),
		between(CONTROLLER, "const idleExitState = {", "\n"),
		...[
			"lookAtBox",
			"askForWork",
			"fetchWorkerPending",
			"fetchWorkerHeartbeat",
			"reportThroughPending",
			"busyDrainIntervalMs",
			"maybeIdleExit",
			"globalDrainTick",
			"patchOnce",
			"untilAnswered",
			"patchJob",
			"startJob",
		].map((name) => functionText(CONTROLLER, name)),
		// The drain tick up to where it hands the jobs out.
		`${between(CONTROLLER, "async function drainTickSteps(", '\tif (getLivestreamMode() === "live") {')}\tawait handOut(pending);\n}`,
		`function startLoops(pool) {\n\tlet drainLoop, heartbeatLoop;\n${between(CONTROLLER, "\t\t\tconst bgUsers = new Set();", "\t\t}\n\t}\n")}${between(CONTROLLER, "\tconst shutdown = async (signal) => {", "\n\t};\n")}\n\t};\n\treturn shutdown;\n}`,
		"return { startLoops, patchJob, startJob };",
	].join("\n");
	const parts = runText(text, {
		config: {
			appBaseUrl: "https://app.example",
			instanceId: "clore-1",
			controlToken: "tok",
			pendingTimeoutMs: 8 * SEC,
			globalDrainIntervalMs: 15 * SEC,
			heartbeatMs: 15 * SEC,
			busyDrainIntervalMs: MIN,
			maxContexts: 2,
		},
		createQuiet: () => createQuiet(clock),
		createQuietLoop: (opts: Parameters<typeof createQuietLoop>[0]) =>
			createQuietLoop({ ...opts, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }),
		patchUntilAnswered: (send: (body: Json) => Promise<Json>, body: Json, deps: Json) => patchUntilAnswered(send, body, { ...deps, sleep: clock.sleep }),
		boxIdle,
		boxReport,
		handsOverWork,
		nextPollMs,
		idleExitDue,
		isLastWrite,
		answerWithinMs,
		START_ANSWER_MS,
		START_RETRY_WAITS_MS,
		AbortSignal: clock.AbortSignal,
		jobSignal,
		cancelJob,
		withLeaseEpoch,
		startTick,
		// The timing of the last tick differs in every query, as in the box's own.
		pendingQueryParams: async () => {
			looks += 1;
			return new URLSearchParams({
				instanceId: "clore-1",
				contexts: String(box.contexts),
				...box.report,
				...(drainTimingParams(summarizeTick([{ name: "pending", ms: looks }]), null) as Record<string, string>),
			});
		},
		ensureFaceModels: async () => {},
		claimV2: box,
		writingLine: {
			get jobId() {
				return box.writing;
			},
		},
		comfyBusy: () => box.comfyBusy,
		getLivestreamMode: () => box.livestream,
		getComfyInstallStatus: () => ({ running: box.installing, error: null }),
		getComfyPrefetchStatus: () => ({ running: box.prefetching }),
		getImagePayloadStatus: () => ({ running: box.loadingFiles }),
		idleExitMs: () => 0,
		runIdleExitCmd: () => {},
		stopComfy: async () => {},
		poolEvent: () => {},
		claimPlanFor: () => ({}),
		requestPrefetch: () => {},
		maybeApplyRuntimePack: async () => {},
		packComfyJobCount: () => 0,
		// A job runs inside the tick that brought it.
		handOut: async (pending: Json) => {
			if (!pending.comfyJobs?.length) return;
			box.comfyBusy = true;
			await clock.sleep(JOB_MS);
			box.comfyBusy = false;
			site.workEnded = clock.passed();
		},
		onControlWake: (fn: () => void) => {
			wake = fn;
		},
		process: { exit: () => exits.push(clock.passed()), env: {} },
		console: silentConsole,
		fetch: site.fetch,
		setInterval: clock.setInterval,
		clearInterval: clock.clearInterval,
		sweep: null,
		watchdog: null,
		comfyHeal: null,
		stopComfyPrefetch: () => {},
		server: { close: () => {} },
		stopStream: async () => {},
		stopLlm: async () => {},
		Date: clock.Date,
		...over,
	});
	const pool = {
		size: () => box.contexts,
		heldSessionIds: () => box.sessionPages,
		totalActiveJobs: async () => {
			if (box.deaf) throw new Error("the page is gone");
			return box.activeJobs;
		},
		shutdown: async () => {},
		rest: async (rest: boolean, users: Json[]) => {
			told.push({ rest, users: users.map((u) => u.userId) });
		},
	};
	let stop: (signal: string) => Promise<void> = async () => {};
	return {
		box,
		exits,
		told,
		start: () => {
			stop = parts.startLoops(pool);
		},
		stop: () => stop("SIGTERM"),
		wake: () => wake(),
		change: (): [string, string] => {
			box.report.faceCompare = "1";
			return ["faceCompare", "1"];
		},
		patchJob: parts.patchJob as (body: Json) => Promise<Json>,
		startJob: parts.startJob as (body: Json) => Promise<Json>,
	};
}

/** The loop of the vision and the transcription server. */
function thin(clock: Clock, site: Site, { v2 = false, ...over }: Json = {}) {
	if (v2) site.claimV2 = { enabled: true, runnerKind: "salad_vision", lanes: ["vision_index"] };
	const state = { ready: true, readyChecks: 0, idleTurns: 0, report: { family: "vision", gpuMode: "llm" } as Json };
	const exits: number[] = [];
	const loop = createSaladJobLoop({
		name: "thin",
		instanceId: "salad-vision-1",
		appBaseUrl: "https://app.example",
		controlToken: "tok",
		heartbeatParams: () => ({ ...state.report }),
		pendingKeys: ["comfyJobs"],
		...(v2 ? { runnerKind: "salad_vision" } : {}),
		ready: async () => {
			state.readyChecks += 1;
			return state.ready ? { ok: true } : { ok: false, reason: "the model is loading" };
		},
		run: async () => {
			await clock.sleep(JOB_MS);
			site.workEnded = clock.passed();
		},
		onIdle: async () => {
			state.idleTurns += 1;
		},
		fetch: site.fetch,
		now: clock.now,
		upSec: clock.upSec,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		setInterval: clock.setInterval,
		clearInterval: clock.clearInterval,
		exit: () => exits.push(clock.passed()),
		log: () => {},
		warn: () => {},
		...over,
	});
	return {
		loop,
		state,
		exits,
		start: () => {
			loop.start();
			process.removeAllListeners("SIGTERM");
			process.removeAllListeners("SIGINT");
		},
		wake: () => loop.wake(),
		change: (): [string, string] => {
			state.report.vision = "1";
			return ["vision", "1"];
		},
	};
}

const PANEL = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");

/** The AWS panel: its account link, its polls and its queue. */
function panel(clock: Clock, site: Site) {
	const state = { link: { app: "https://app.example", token: "tok", instanceId: "gpu-aws-1" } as Json | null, origin: "https://panel.example" };
	const text = [
		between(PANEL, "let running = false;", "let comfyChild"),
		between(PANEL, "let releaseDownloadHold = null;", "\n"),
		between(PANEL, "const ACCOUNT_POLL_MS = ", "\nfunction wakeAccountJobs("),
		between(PANEL, "let accountJobsStarted = false;", "\n"),
		...["pump", "patchFleet", "accountQuery", "lookAtPanel", "pollAccountJobs", "wakeAccountJobs", "startAccountJobs"].map((name) => functionText(PANEL, name)),
		"let jobs = [];",
		"function queue(id) {\n\tjobs.push({ id, status: 'queued' });\n\tvoid pump();\n}",
		"const acceptAccountJob = async (link, payload) => queue(payload.jobId);",
		"return { startAccountJobs, patchFleet, queue };",
	].join("\n");
	const parts = runText(text, {
		createQuiet: () => createQuiet(clock),
		createQuietLoop: (opts: Parameters<typeof createQuietLoop>[0]) =>
			createQuietLoop({ ...opts, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }),
		patchUntilAnswered: (send: (body: Json) => Promise<Json>, body: Json, deps: Json) => patchUntilAnswered(send, body, { ...deps, sleep: clock.sleep }),
		isLastWrite,
		answerWithinMs,
		HOST: { id: "aws", accountLink: true },
		readWorkerEnv: () => state.link,
		studioPanelOrigin: () => state.origin,
		fleetKindForAccountJob: () => "still",
		execute: () => clock.sleep(JOB_MS),
		reportFleetJob: async () => {},
		releaseAfterJob: async () => {
			site.workEnded = clock.passed();
		},
		saveJobs: () => {},
		formatJobError: String,
		fetch: site.fetch,
		AbortSignal: clock.AbortSignal,
		setTimeout: clock.setTimeout,
		console: silentConsole,
	});
	return {
		state,
		start: () => parts.startAccountJobs(),
		// The person links the account again.
		wake: () => parts.startAccountJobs(),
		change: (): [string, string] => {
			state.origin = "https://panel-2.example";
			return ["panelUrl", state.origin];
		},
		/** A job the person starts on the panel's own page. */
		ownJob: () => parts.queue("own"),
		patchJob: (body: Json) => parts.patchFleet(state.link, body) as Promise<void>,
	};
}

/** What comfy-fleet.ts takes from the rest of the app. */
const REST_OF_THE_APP = ["electron", "./comfy", "./comfy-jobs-host", "./native/realesrgan", "./log", "./origins", "./secrets", "../../workers/ai-image-video/src/artifact-upload.mjs"];
let desktopText: Promise<string> | null = null;
function desktopBundle(): Promise<string> {
	desktopText ??= build({
		entryPoints: ["desktop/src/comfy-fleet.ts"],
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		logLevel: "silent",
		plugins: [
			{
				name: "without-the-rest-of-the-app",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (args) => (REST_OF_THE_APP.includes(args.path) ? { path: args.path, external: true } : undefined));
				},
			},
		],
	}).then((out) => out.outputFiles[0].text);
	return desktopText;
}

const folders: string[] = [];
after(() => {
	for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** The desktop app's account jobs, driven through what its page calls. */
async function desktop(clock: Clock, site: Site) {
	const folder = mkdtempSync(join(tmpdir(), "quiet-worker-"));
	folders.push(folder);
	const picture = join(folder, "picture.png");
	writeFileSync(picture, "png");
	const state = { kinds: ["txt2img", "image_edit"], host: false };
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<Json>>();
	const app: Json = {
		electron: {
			app: { getPath: () => folder, getVersion: () => "1.0.0" },
			ipcMain: { handle: (name: string, fn: (event: unknown, ...args: unknown[]) => Promise<Json>) => handlers.set(name, fn) },
			safeStorage: { encryptString: (text: string) => Buffer.from(text), decryptString: (bytes: Buffer) => bytes.toString() },
		},
		"./comfy": {
			localReadyKinds: async () => [...state.kinds],
			runFleetStill: async () => {
				await clock.sleep(JOB_MS);
				return { ok: true, files: [{ path: picture, type: "image/png" }] };
			},
			runFleetProductMesh: async () => ({ ok: true, file: picture }),
			inLocalQueue: (run: (origin: string) => unknown) => run("http://127.0.0.1:8188"),
		},
		"./comfy-jobs-host": {
			hostReady: () => state.host,
			visionInstalled: () => false,
			interviewToolsInstalled: () => false,
			ensureFaceVenv: async () => {},
			runHostedStill: async () => ({ kept: [{ bytes: Buffer.from("png"), png: true, nsfw: false, face: null, body: null }], mode: "still", backgroundRemoved: true, discarded: 0, generationRecipe: null }),
			runHostedScene: async () => ({ ok: true }),
		},
		"./native/realesrgan": {},
		"./log": {
			log: (_area: string, line: string) => {
				if (/^account job \S+ done/.test(line)) site.workEnded = clock.passed();
			},
		},
		"./origins": { liveOrigin: () => "https://app.example" },
		"./secrets": { secretsUnavailableReason: () => null },
		"../../workers/ai-image-video/src/artifact-upload.mjs": { uploadJobArtifact: async () => "https://files.example/1.png" },
	};
	const real = createRequire(import.meta.url);
	const module = { exports: {} as Json };
	runText(await desktopBundle(), {
		module,
		exports: module.exports,
		require: (name: string) => app[name] ?? real(name),
		process: Object.assign(Object.create(process), { uptime: clock.upSec }),
		Date: clock.Date,
		fetch: site.fetch,
		AbortSignal: clock.AbortSignal,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		setInterval: () => ({}),
	});
	module.exports.registerAccountJobsIpc(() => true);
	const call = (name: string, ...args: unknown[]) => handlers.get(`desktop:local-ai-account-${name}`)?.({}, ...args);
	const link = async () => {
		const reply = await call("link", { instanceId: "gpu-desktop-1", controlToken: "0123456789abcdef", appBaseUrl: "https://app.example" });
		assert.deepEqual(reply, { ok: true });
	};
	return {
		state,
		call,
		start: link,
		wake: link,
		change: (): [string, string] => {
			state.kinds = ["txt2img"];
			return ["localKinds", "txt2img"];
		},
		/** The app was closed and opened again. */
		reopen: () => module.exports.startAccountJobs(),
	};
}

const JOB = { jobId: "job-1", tool: "editor_generate_image", args: { prompt: "a red cube", count: 1 }, uploadUrl: "https://app.example/up?t=1" };

const KINDS: Record<string, (clock: Clock, site: Site) => Machine | Promise<Machine>> = {
	"the box controller": (clock, site) => controller(clock, site),
	"a thin server on /pending": (clock, site) => thin(clock, site),
	"a thin server on claim v2": (clock, site) => thin(clock, site, { v2: true }),
	"the AWS panel": (clock, site) => panel(clock, site),
	"the desktop app": (clock, site) => desktop(clock, site),
};
const usualGap = (name: string) => USUAL_GAP_MS + (name.includes("claim v2") ? CLAIM_WAIT_MS : 0);
/** How often each sends a heartbeat of its own. The other two send none. */
const HEARTBEAT_MS: Record<string, number> = { "the box controller": 15 * SEC, "a thin server on /pending": 10 * SEC, "a thin server on claim v2": 10 * SEC };

/** A machine that has started and whose first ask was answered. */
async function started(make: (clock: Clock, site: Site) => Machine | Promise<Machine>, quietMs?: unknown) {
	const clock = fakeClock();
	const site = fakeSite(clock, quietMs);
	const machine = await make(clock, site);
	await machine.start();
	await clock.advance(20 * SEC);
	assert.ok(site.asks().length > 0, "it asked");
	return { clock, site, machine };
}

const gaps = (calls: Call[]) => calls.slice(1).map((call, i) => call.at - calls[i].at);

// ─── The state (createQuiet) ────────────────────────────────────────────────

const IDLE = { idle: true, report: "a" };

test("only a plain number of 15 s or more is a quiet time, and none is longer than 10 minutes", () => {
	const cases: [unknown, number][] = [
		[300_000, 300_000],
		[60_000, 60_000],
		[15_000, 15_000],
		[365 * 24 * HOUR, 10 * MIN],
		[14_999, 0],
		[0, 0],
		[-300_000, 0],
		[Number.NaN, 0],
		["300000", 0],
		[true, 0],
		[null, 0],
		[undefined, 0],
		[[300_000], 0],
		[{ ms: 300_000 }, 0],
	];
	for (const [quietMs, left] of cases) {
		const quiet = createQuiet(fakeClock());
		assert.deepEqual(quiet.ask(IDLE), { quiet: 1, up: 0 });
		quiet.answer({ quietMs }, false);
		assert.equal(quiet.left(), left, JSON.stringify(quietMs) ?? "undefined");
		assert.equal(quiet.silent, left > 0);
	}
	for (const body of [null, undefined, "quietMs", {}]) {
		const quiet = createQuiet(fakeClock());
		quiet.ask(IDLE);
		quiet.answer(body, false);
		assert.equal(quiet.left(), 0);
	}
});

test("an ask brings a quiet time only when it wished for one, found no work, and no call came meanwhile", async () => {
	const clock = fakeClock();
	const quiet = createQuiet(clock);
	assert.equal(quiet.ask({ idle: false, report: "a" }), null, "at work: no wish");
	quiet.answer({ quietMs: 5 * MIN }, false);
	assert.equal(quiet.left(), 0, "and a grant nobody asked for is not taken");

	const called = createQuiet(clock);
	called.ask(IDLE);
	called.end();
	called.answer({ quietMs: 5 * MIN }, false);
	assert.equal(called.left(), 0, "a call during the ask");

	const working = createQuiet(clock);
	working.ask(IDLE);
	working.answer({ quietMs: 5 * MIN }, true);
	assert.equal(working.left(), 0, "the answer brings work");

	const granted = createQuiet(clock);
	granted.ask(IDLE);
	granted.answer({ quietMs: 5 * MIN }, false);
	assert.equal(granted.holds(IDLE), true);
	assert.equal(granted.holds({ idle: false, report: "a" }), false, "work began");
	assert.equal(granted.holds({ idle: true, report: "b" }), false, "the report changed");
	granted.end();
	assert.equal(granted.holds(IDLE), false, "the site called");
	assert.equal(granted.silent, true, "no heartbeat goes before the ask that tells the site");
	granted.ask(IDLE);
	assert.equal(granted.silent, false);
});

test("the wish waits for a minute after the last work, and a machine that has not worked may ask at once", async () => {
	const clock = fakeClock();
	const quiet = createQuiet(clock);
	assert.ok(quiet.ask(IDLE), "nothing done since the start");
	quiet.see(true);
	await clock.advance(10 * MIN);
	quiet.see(false);
	assert.equal(quiet.ask(IDLE), null);
	await clock.advance(QUIET_AFTER_WORK_MS - 1);
	assert.equal(quiet.ask(IDLE), null);
	await clock.advance(1);
	assert.deepEqual(quiet.ask(IDLE), { quiet: 1, up: 660 }, "and says how long the process has been running");
});

test("a quiet time ends on time whatever the clock does: set back, set forward, or a computer that slept", async () => {
	const granted = async (ms: number) => {
		const clock = fakeClock();
		await clock.advance(MIN);
		const quiet = createQuiet(clock);
		quiet.ask(IDLE);
		quiet.answer({ quietMs: ms }, false);
		return { clock, quiet };
	};
	const back = await granted(5 * MIN);
	back.clock.jump(-24 * HOUR);
	assert.equal(back.quiet.left(), 5 * MIN);
	await back.clock.advance(5 * MIN);
	assert.equal(back.quiet.left(), 0, "the clock says it is yesterday, the uptime does not");

	const slept = await granted(5 * MIN);
	await slept.clock.advance(MIN);
	slept.clock.jump(8 * HOUR);
	assert.equal(slept.quiet.left(), 0, "the time went by while it slept");

	// Nor does a clock that was set back make the minute after a job longer.
	const worked = await granted(MIN);
	worked.quiet.see(true);
	worked.quiet.see(false);
	worked.clock.jump(-24 * HOUR);
	await worked.clock.advance(MIN);
	assert.ok(worked.quiet.ask(IDLE));
});

// ─── Every kind of machine ──────────────────────────────────────────────────

for (const [name, make] of Object.entries(KINDS)) {
	test(`${name}: an idle hour is at most 13 requests when it is left alone for 5 minutes each time, about 60 for 1 minute, and as many as ever from a site that grants nothing`, async () => {
		// The last one ends between two looks. A heartbeat that falls due while an ask is under way still goes.
		for (const [quietMs, most] of [
			[5 * MIN, 13],
			[MIN, 62],
			[50 * SEC, 75],
		]) {
			const { clock, site } = await started(make, quietMs);
			site.calls.length = 0;
			await clock.advance(HOUR);
			assert.ok(site.calls.length <= most, `${site.calls.length} requests for ${quietMs} ms`);
			assert.deepEqual([...new Set(gaps(site.asks()))], [quietMs + LATENCY_MS], "it asks again when the time is over");
			assert.ok(
				site.asks().every((ask) => ask.quiet),
				"each says that there is nothing to do",
			);
			const asked = site.asks()[0];
			assert.equal(Number(asked.query.up ?? asked.body.up), Math.floor(asked.at / SEC), "with the seconds since the start");
		}
		const { clock, site } = await started(make);
		site.calls.length = 0;
		await clock.advance(HOUR);
		assert.deepEqual([...new Set(gaps(site.asks()))], [usualGap(name)]);
		const every = HEARTBEAT_MS[name];
		assert.equal(site.of("heartbeat").length, every ? HOUR / every : 0);
		for (const beat of site.of("heartbeat")) assert.ok(!("quiet" in beat.query) && !("up" in beat.query), beat.url);
	});

	test(`${name}: called while it is quiet it asks within a second, also when its clock was set back, and is then left alone again`, async () => {
		for (const setBack of [0, HOUR]) {
			const { clock, site, machine } = await started(make, 5 * MIN);
			await clock.advance(100 * SEC);
			clock.jump(-setBack);
			site.calls.length = 0;
			await machine.wake();
			await clock.advance(SEC);
			assert.equal(site.asks().length, 1);
			assert.equal(site.asks()[0].quiet, true, "it still has nothing to do");
			await clock.advance(4 * MIN);
			assert.equal(site.calls.length, 1, "the new ask brought a new quiet time");
		}
	});

	test(`${name}: a call while its ask is under way cancels the quiet time that ask brings back`, async () => {
		const { clock, site, machine } = await started(make, 5 * MIN);
		// Up to the next ask, and half way through it.
		const before = site.asks().length;
		while (site.asks().length === before) await clock.advance(LATENCY_MS / 2);
		const asked = site.asks()[before].at;
		await machine.wake();
		await clock.advance(1.5 * SEC);
		assert.equal(site.asks().length, before + 2, "it asked again at once: a job may have come after the site looked");
		assert.ok(site.asks()[before + 1].at - asked <= 1.2 * SEC);
		await clock.advance(4 * MIN);
		assert.equal(site.asks().length, before + 2);
	});

	test(`${name}: when what it reports changes it asks at the next look, the site gets the new report, and it is left alone again`, async () => {
		const { clock, site, machine } = await started(make, 5 * MIN);
		await clock.advance(MIN);
		site.calls.length = 0;
		const [field, value] = machine.change();
		await clock.advance(26 * SEC);
		const claimed = site.calls[0].route === "claim";
		assert.ok(claimed || site.calls[0].route === "pending", "the ask ends the quiet time, no heartbeat goes before it");
		// A claim carries no report: it does not wish for quiet, and the next heartbeat brings the report.
		assert.equal(site.calls[0].quiet, !claimed);
		if (claimed) await clock.advance(10 * SEC);
		assert.equal(site.calls.find((call) => call.route !== "claim")?.query[field], value);
		await clock.advance(3 * MIN);
		site.calls.length = 0;
		await clock.advance(MIN);
		assert.equal(site.calls.length, 0);
	});

	test(`${name}: after a job it asks as before for a minute, then says again that there is nothing to do`, async () => {
		const { clock, site, machine } = await started(make, 5 * MIN);
		site.jobs.push({ ...JOB });
		await machine.wake();
		await clock.advance(SEC);
		assert.equal(site.jobs.length, 0, "the job was handed out");
		const handed = site.asks().length;
		await clock.advance(3 * MIN);
		assert.ok(site.workEnded > 0, "and has run");
		const after = site.asks().slice(handed);
		assert.ok(after[0].at >= site.workEnded, "no ask while it ran");
		const wished = after.findIndex((ask) => ask.quiet);
		assert.ok(wished >= 3, `${wished} usual asks first`);
		assert.ok(after[wished].at - site.workEnded >= QUIET_AFTER_WORK_MS, `${after[wished].at - site.workEnded} ms after the job`);
		assert.ok(after[wished].at - site.workEnded <= QUIET_AFTER_WORK_MS + 2 * usualGap(name));
		assert.ok(
			gaps(after.slice(0, wished + 1)).every((gap) => gap <= usualGap(name)),
			JSON.stringify(gaps(after)),
		);
		assert.equal(after.length, wished + 1, "then it is left alone");
	});

	test(`${name}: an ask that fails brings no quiet time, whatever it says`, async () => {
		const refused: Reply[] = [{ throws: new Error("socket hang up") }, { status: 503, body: { quietMs: 5 * MIN } }, { status: 500 }, { body: null }];
		for (const reply of refused) {
			const { clock, site, machine } = await started(make, 5 * MIN);
			// The route this machine gets its work from. A claim that fails sends the thin loop back to /pending for a while.
			const { route } = site.asks()[site.asks().length - 1];
			site.next[route].push(reply);
			site.calls.length = 0;
			await machine.wake();
			await clock.advance(2 * SEC + USUAL_GAP_MS);
			assert.deepEqual(
				site.asks().map((ask) => [ask.route, ask.quiet]),
				[
					[route, true],
					["pending", true],
				],
				JSON.stringify(reply),
			);
			assert.deepEqual(gaps(site.asks()), [USUAL_GAP_MS]);
			await clock.advance(4 * MIN);
			assert.equal(site.asks().length, 2, "the second was answered");
		}
	});
}

test("a site from before is asked what it was asked before, plus the two new fields", async () => {
	const first = async (name: string) => (await started(KINDS[name])).site.asks()[0];
	const pending = "https://app.example/api/worker/pending";
	assert.equal((await first("a thin server on /pending")).url, `${pending}?instanceId=salad-vision-1&contexts=0&family=vision&gpuMode=llm&quiet=1&up=0`);
	assert.equal((await first("the AWS panel")).url, `${pending}?instanceId=gpu-aws-1&gpuMode=comfy&maxContexts=1&contexts=0&imageTag=own-gpu&panelUrl=https%3A%2F%2Fpanel.example&quiet=1&up=0`);
	assert.equal(
		(await first("the desktop app")).url,
		`${pending}?instanceId=gpu-desktop-1&gpuMode=comfy&maxContexts=1&contexts=0&imageTag=own-gpu&appVersion=1.0.0&localKinds=txt2img%2Cimage_edit&quiet=1&up=0`,
	);
	const { site } = await started(KINDS["a thin server on claim v2"]);
	assert.deepEqual(site.of("claim")[0].body, { instanceId: "salad-vision-1", runnerKind: "salad_vision", limit: 1, waitMs: 10_000, quiet: true, up: 0 });
});

// ─── The box controller ─────────────────────────────────────────────────────

test("a box that has something open or running never says that it has nothing to do", async () => {
	type Box = ReturnType<typeof controller>["box"];
	const busy: Record<string, (box: Box) => void> = {
		"an editor session": (box) => {
			box.sessionPages = ["s1"];
		},
		"a job in Chrome": (box) => {
			box.activeJobs = 1;
		},
		"a page that does not say what it runs": (box) => {
			box.deaf = true;
		},
		"a job on a lease": (box) => {
			box.held.set("j", { epoch: 1 });
		},
		"a page that writes": (box) => {
			box.writing = "j";
		},
		"a ComfyUI prompt": (box) => {
			box.comfyBusy = true;
		},
		"a stream": (box) => {
			box.livestream = "live";
		},
		"a playlist": (box) => {
			box.livestream = "playlist";
		},
		"ComfyUI's install": (box) => {
			box.installing = true;
		},
		"a model download": (box) => {
			box.prefetching = true;
		},
		"the image's own files loading": (box) => {
			box.loadingFiles = true;
		},
	};
	for (const [what, begin] of Object.entries(busy)) {
		const clock = fakeClock();
		const site = fakeSite(clock, 5 * MIN);
		const machine = controller(clock, site);
		begin(machine.box);
		machine.start();
		await clock.advance(3 * MIN);
		assert.ok(site.asks().length >= 2 && site.asks().every((ask) => !ask.quiet && !("up" in ask.query)), what);
		assert.equal(site.of("heartbeat").length, 12, `${what}: heartbeats every 15 s`);

		// The same beginning while the box is quiet: a control call opened the page, started the stream.
		const later = await started((c, s) => controller(c, s), 5 * MIN);
		await later.clock.advance(MIN);
		later.site.calls.length = 0;
		begin((later.machine as ReturnType<typeof controller>).box);
		await later.clock.advance(MIN);
		const [ask, ...rest] = later.site.calls;
		assert.equal(ask.route, "pending", `${what}: the ask comes before any heartbeat`);
		assert.equal(ask.quiet, false, what);
		assert.ok(ask.at - 80 * SEC <= 15 * SEC, `${what}: at the next look`);
		assert.ok(rest.filter((call) => call.route === "heartbeat").length >= 3, `${what}: heartbeats go on`);
	}
});

test("a box that is told to stop asks and reports no more", async () => {
	for (const quietMs of [undefined, 5 * MIN]) {
		const { clock, site, machine } = await started((c, s) => controller(c, s), quietMs);
		await clock.advance(MIN);
		await (machine as ReturnType<typeof controller>).stop();
		site.calls.length = 0;
		await machine.wake();
		await clock.advance(HOUR);
		assert.equal(site.calls.length, 0);
	}
});

test("a call has every kind of machine ask at once, and is answered with the machine's own id", () => {
	/** One route, run from the text of the file it is in. */
	const answer = (text: string, scope: Json) => {
		const asked: string[] = [];
		const sent: Json[] = [];
		const loop = { wake: () => asked.push("asks"), activeCount: () => 0 };
		const res = { writeHead: () => {}, end: (body: string) => sent.push(JSON.parse(body)), json: (body: Json) => sent.push(body) };
		runText(text, {
			req: { method: "POST", headers: { authorization: "Bearer tok" } },
			res,
			path: "/control/wake",
			loop,
			send: (_res: unknown, _status: number, body: Json) => sent.push(body),
			safeTokenEqual: (a: string, b: string) => a === b,
			...scope,
		});
		scope.after?.(loop);
		return [asked, sent];
	};
	// The site calls whatever is at a machine's address; an answer with another id, or none, is not that machine (lib/fleet/job-offer.ts).
	const itself = (more: Json) => [["asks"], [{ received: true, instanceId: "machine-1", ...more }]];
	const REST = readFileSync("workers/ai-image-video/src/rest.mjs", "utf8");
	const box = `${between(REST, "let controlWake = null;", "/** The controller hands")}${functionText(REST.replace("export function onControlWake(", "function onControlWake("), "onControlWake")}
		const app = { post: (_path, _guard, handler) => { onControlWake(() => loop.wake()); handler(req, res); } };
		const requireControl = null;
		${between(REST, '\tapp.post("/control/wake"', "\n\t});\n")}\n\t});`;
	assert.deepEqual(answer(box, { config: { instanceId: "machine-1" }, getGpuMode: () => "idle" }), itself({ gpuMode: "idle" }));
	const block = (file: string) => `(() => {\n${between(readFileSync(file, "utf8"), file.includes("vision") ? '\t\t\tif (req.method === "POST" && path === "/control/wake") {' : '\tif (req.method === "POST" && path === "/control/wake") {', file.includes("vision") ? "\n\t\t\t}\n" : "\n\t}\n")}\n}\n})();`;
	assert.deepEqual(answer(block("workers/vision/src/server.mjs"), { config: { instanceId: "machine-1" } }), itself({ jobs: 0 }));
	assert.deepEqual(answer(block("workers/transcribe/src/server.mjs"), { INSTANCE_ID: "machine-1", TOKEN: "tok" }), itself({ jobs: 0 }));
});

test("an open page with no job rests with its box, and goes on with the first ask after it", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock, 5 * MIN);
	const machine = controller(clock, site);
	machine.box.contexts = 1;
	machine.start();
	await clock.advance(20 * SEC);
	assert.deepEqual(machine.told, [{ rest: true, users: [] }]);
	await clock.advance(4 * MIN);
	assert.equal(site.asks().length, 1);
	assert.equal(machine.told.length, 1, "nothing is said to a page while the box is quiet");

	// The site calls the box: there is work for one person, and for another's page in the background.
	site.next.pending.push({ body: { users: [{ userId: "ana" }], backgroundUsers: [{ userId: "bob" }], quietMs: 5 * MIN } });
	machine.wake();
	await clock.advance(SEC);
	assert.deepEqual(machine.told.slice(1), [{ rest: false, users: ["ana", "bob"] }]);

	// An ask nobody answers ends the rest as well, whoever has work.
	const other = await started((c, s) => controller(c, s), 5 * MIN);
	const pages = (other.machine as ReturnType<typeof controller>).told;
	assert.equal(pages.at(-1)?.rest, true);
	other.site.next.pending.push({ status: 503, body: {} });
	await other.machine.wake();
	await other.clock.advance(SEC);
	assert.deepEqual(pages.at(-1), { rest: false, users: [] });
});

test("an answer that gives the box anything to do brings no quiet time", async () => {
	for (const handed of [{ users: [{ userId: "u" }] }, { backgroundUsers: [{ userId: "u" }] }, { editorSessions: [{ id: "s" }] }, { prefetchRequests: ["nsfw-384"] }, { yield: true }]) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		site.next.pending.push({ body: { ...handed, quietMs: 5 * MIN } });
		const machine = controller(clock, site);
		machine.start();
		await clock.advance(MIN);
		assert.deepEqual(gaps(site.asks()), [USUAL_GAP_MS, USUAL_GAP_MS], JSON.stringify(handed));
	}
	assert.equal(handsOverWork({ comfyJobs: [{ jobId: "j" }] }), true);
	assert.equal(handsOverWork({ users: [], backgroundUsers: [], comfyJobs: [], editorSessions: [], prefetchRequests: [], yield: false, runtimeRev: "r" }), false);
	assert.equal(handsOverWork(null), false);
});

test("the timing of the last tick, which every query carries, is not a change of the report", () => {
	const timing = drainTimingParams(summarizeTick([{ name: "pending", ms: 400 }]), null) as Record<string, string>;
	assert.deepEqual(Object.keys(timing), ["drainMs", "drainStep", "drainStepMs"]);
	const report = { instanceId: "clore-1", contexts: "1", prefetchDone: "trellis", faceCompare: "1" };
	assert.equal(boxReport(new URLSearchParams({ ...timing, ...report })), "instanceId=clore-1&contexts=1&prefetchDone=trellis&faceCompare=1");
});

test("a report that has to go by way of /pending wishes for no quiet, takes none, and cancels the one an ask under way brings", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock, 5 * MIN);
	// The first heartbeat and the first ask go out together. The site has no heartbeat route.
	site.next.heartbeat.push({ status: 404 });
	const machine = controller(clock, site);
	machine.start();
	await clock.advance(16 * SEC);
	assert.deepEqual(
		site.calls.map((call) => [call.route, call.quiet]),
		[
			["heartbeat", false],
			["pending", true],
			["pending", false],
		],
	);
	await clock.advance(15 * SEC);
	assert.equal(site.asks().length, 3, "the site heard last that the box is not quiet: it asks at its usual pace");
	assert.equal(site.asks()[2].quiet, true);

	// The answer to such a report offers quiet unasked.
	const other = fakeClock();
	const plain = fakeSite(other);
	plain.next.heartbeat.push({ throws: new Error("reset") });
	plain.next.pending.push({}, { body: { quietMs: 5 * MIN } });
	controller(other, plain).start();
	await other.advance(MIN);
	assert.equal(plain.of("heartbeat").length, 4);

	// The heartbeat fails when the answer to the ask is already in: nothing more goes out.
	const third = fakeClock();
	const granted = fakeSite(third, 5 * MIN);
	const slow = controller(third, granted, {
		fetch: (async (url: string, init?: RequestInit) => {
			if (!url.includes("/heartbeat")) return granted.fetch(url, init);
			await third.sleep(5 * SEC);
			throw new Error("timed out");
		}) as unknown as typeof fetch,
	});
	slow.start();
	await third.advance(2 * MIN);
	assert.equal(granted.calls.length, 1);
});

test("the idle exit comes when it would without a quiet time", async () => {
	const exitAt = async (quietMs?: number, busy = false) => {
		const clock = fakeClock();
		const site = fakeSite(clock, quietMs);
		const machine = controller(clock, site, { idleExitMs: () => 10 * MIN });
		machine.start();
		if (busy) {
			// Somebody's page opens six minutes in and works for two minutes. It stays open, which keeps no machine on.
			await clock.advance(6 * MIN);
			machine.box.contexts = 1;
			machine.box.activeJobs = 1;
			await clock.advance(2 * MIN);
			machine.box.activeJobs = 0;
		}
		while (!machine.exits.length && clock.passed() < HOUR) await clock.advance(SEC);
		return machine.exits[0];
	};
	const usual = await exitAt();
	assert.ok(usual >= 10 * MIN && usual <= 10 * MIN + 2 * USUAL_GAP_MS, `${usual} ms`);
	assert.ok(Math.abs((await exitAt(5 * MIN)) - usual) <= USUAL_GAP_MS);
	const afterJob = await exitAt(undefined, true);
	assert.ok(afterJob >= 17.5 * MIN && afterJob <= 18.5 * MIN + USUAL_GAP_MS, `${afterJob} ms`);
	assert.ok(Math.abs((await exitAt(5 * MIN, true)) - afterJob) <= USUAL_GAP_MS);

	// Clip ideas and social copy run inside the turn that brought them, so nothing runs any more when the box
	// looks next: the time counts from their end, and a queue handed out one by one is worked off.
	const afterWork = async (jobs: number, jobMs: number, idleMs: number, { quietMs, called = true, out = 0 }: { quietMs?: number; called?: boolean; out?: number } = {}) => {
		const clock = fakeClock();
		const site = fakeSite(clock, quietMs);
		const queue = Array.from({ length: jobs }, (_, i) => ({ jobId: `job-${i}`, tool: "generate_social_meta" }));
		const ends: number[] = [];
		const machine: ReturnType<typeof controller> = controller(clock, site, {
			idleExitMs: () => 10 * MIN,
			handOut: async (pending: Json) => {
				if (!pending.comfyJobs?.length || machine.exits.length) return;
				await clock.sleep(jobMs);
				ends.push(clock.passed());
				site.jobs.push(...queue.splice(0, 1));
				site.next.pending.push(...Array(out).fill({ status: 503 }));
			},
		});
		machine.start();
		await clock.advance(idleMs);
		site.jobs.push(...queue.splice(0, 1));
		if (called) machine.wake();
		while (!machine.exits.length && clock.passed() < 3 * HOUR) await clock.advance(SEC);
		return [ends.length, machine.exits[0] - (ends.at(-1) ?? 0)];
	};
	const stopsAfter = async (...given: Parameters<typeof afterWork>) => {
		const [ran, later] = await afterWork(...given);
		assert.equal(ran, given[0], JSON.stringify(given));
		assert.ok(later >= 10 * MIN && later <= 10 * MIN + 2 * USUAL_GAP_MS, `${JSON.stringify(given)}: ${later} ms`);
	};
	for (const [jobs, jobMs, idleMs] of [[1, 12 * MIN, 20 * SEC], [1, 90 * SEC, 9 * MIN], [12, 2 * MIN, 0]]) {
		for (const quietMs of [undefined, 5 * MIN]) await stopsAfter(jobs, jobMs, idleMs, { quietMs });
	}
	// The very ask at which its time is up brings work: it does that first.
	await stopsAfter(1, MIN, usual - SEC, { called: false });
	// Five minutes in which the site did not answer are no work.
	await stopsAfter(1, MIN, 0, { out: 20 });

	// An edit somebody has open keeps it on, at work or not, and so does whatever else it does.
	const on: Json[] = [{ sessionPages: ["s1"] }, { comfyBusy: true }, { livestream: "live" }, { writing: "j" }, { activeJobs: 1 }, { deaf: true }];
	for (const doing of on) {
		const clock = fakeClock();
		const machine = controller(clock, fakeSite(clock, 5 * MIN), { idleExitMs: () => 10 * MIN });
		Object.assign(machine.box, doing);
		machine.start();
		await clock.advance(HOUR);
		assert.deepEqual(machine.exits, [], JSON.stringify(doing));
	}
});

test("a ComfyUI box whose models are all on disk starts no more download passes, and one that lacks a model does", () => {
	const text = between(CONTROLLER, "const comfyHeal = setInterval(", '\n\tserver.on("error"');
	const passes = (done: string[], onDisk: string[], over: Json = {}) => {
		let count = 0;
		let turn = () => {};
		runText(text, {
			setInterval: (fn: () => void) => {
				turn = fn;
			},
			llmOnlyBox: () => false,
			comfyCodeReady: () => true,
			getComfyPrefetchStatus: () => ({ order: ["a", "b"], done }),
			bundleReady: (id: string) => onDisk.includes(id),
			startComfyPrefetch: () => {
				count += 1;
			},
			...over,
		});
		turn();
		return count;
	};
	assert.equal(passes(["a", "b"], ["a", "b"]), 0);
	assert.equal(passes([], ["a", "b"]), 1, "the first pass, which reports what is there");
	assert.equal(passes(["a"], ["a"]), 1, "one that failed is tried again");
	assert.equal(passes(["a", "b"], ["a"]), 1, "one that is gone from the disk");
	assert.equal(passes([], [], { comfyCodeReady: () => false }), 0);
});

// ─── The thin servers ───────────────────────────────────────────────────────

test("a thin server checks itself no more often than before while it is quiet, and its idle turns go on", async () => {
	for (const v2 of [false, true]) {
		const make = (clock: Clock, site: Site) => thin(clock, site, { v2 });
		const usual = await started(make);
		const quiet = await started(make, 5 * MIN);
		const checks = async (run: typeof usual) => {
			const { state } = run.machine as ReturnType<typeof thin>;
			state.readyChecks = 0;
			state.idleTurns = 0;
			await run.clock.advance(10 * MIN);
			return state;
		};
		const before = await checks(usual);
		const now = await checks(quiet);
		assert.ok(now.readyChecks <= before.readyChecks + 1, `${now.readyChecks} checks, ${before.readyChecks} before`);
		assert.ok(now.readyChecks >= 20, "it goes on looking");
		assert.equal(now.idleTurns, now.readyChecks);
	}
});

test("a thin server that runs a job and has room for another asks and reports as ever", async () => {
	for (const v2 of [false, true]) {
		const clock = fakeClock();
		const site = fakeSite(clock, 5 * MIN);
		const server = thin(clock, site, { v2, concurrency: 2, run: () => clock.sleep(5 * MIN) });
		site.jobs.push({ ...JOB });
		server.start();
		await clock.advance(SEC);
		assert.equal(server.loop.activeCount(), 1);
		site.calls.length = 0;
		await clock.advance(4 * MIN);
		// Every 45 s with one of two slots taken (drain-policy.mjs nextPollMs), and on claim v2 the wait at the site.
		assert.equal(site.asks().length, v2 ? 4 : 5);
		assert.ok(site.asks().every((ask) => !ask.quiet));
		assert.equal(site.of("heartbeat").length, 24);
	}
});

test("a thin server that can no longer take work says so with one ask, takes none, and its heartbeats go on", async () => {
	for (const v2 of [false, true]) {
		const { clock, site, machine } = await started((c, s) => thin(c, s, { v2 }), 5 * MIN);
		const { state, loop } = machine as ReturnType<typeof thin>;
		await clock.advance(MIN);
		site.calls.length = 0;
		site.next.pending.push({ body: { comfyJobs: [{ ...JOB }], quietMs: 5 * MIN } });
		state.ready = false;
		await clock.advance(MIN);
		assert.deepEqual(
			site.asks().map((ask) => [ask.route, ask.quiet]),
			[["pending", false]],
		);
		assert.equal(loop.activeCount(), 0, "the job it was offered is left for another");
		assert.equal(site.calls[0].route, "pending", "before any heartbeat");
		assert.ok(site.of("heartbeat").length >= 3);
		// Ready again: at work until now, so a minute of usual asks comes first.
		site.calls.length = 0;
		state.ready = true;
		await clock.advance(50 * SEC);
		assert.ok(site.asks().length >= 2 && site.asks().every((ask) => !ask.quiet));
		await clock.advance(50 * SEC);
		assert.equal(site.asks().at(-1)?.quiet, true);
	}
});

test("on claim v2 a new report the site did not take keeps the heartbeats going until it does", async () => {
	const { clock, site, machine } = await started(KINDS["a thin server on claim v2"], 5 * MIN);
	await clock.advance(MIN);
	site.next.heartbeat.push(...Array(12).fill({ status: 503 }), ...Array(12).fill({ throws: new Error("socket hang up") }));
	machine.change();
	await clock.advance(4 * MIN);
	assert.ok(site.asks().slice(-3).every((ask) => !ask.quiet));
	assert.ok(site.of("heartbeat").length >= 20);
	await clock.advance(3 * MIN);
	site.calls.length = 0;
	await clock.advance(MIN);
	assert.equal(site.calls.length, 0);
});

// ─── The AWS panel and the desktop app ──────────────────────────────────────

test("the panel at work on a job of its own ends its quiet time with one ask, takes no job, and is left a minute of usual asks after it", async () => {
	const { clock, site, machine } = await started((c, s) => panel(c, s), 5 * MIN);
	const aws = machine as ReturnType<typeof panel>;
	await clock.advance(MIN);
	site.calls.length = 0;
	aws.ownJob();
	site.jobs.push({ ...JOB });
	await clock.advance(JOB_MS - SEC);
	assert.deepEqual(site.calls.map((call) => call.quiet), [false], "one ask, none more while the job runs");
	const ended = 80 * SEC + JOB_MS;
	await clock.advance(MIN);
	assert.ok(site.calls[1].at - ended <= SEC, "and one at the job's end");
	assert.ok(site.calls.slice(1).every((call) => !call.quiet));
	await clock.advance(20 * SEC);
	assert.equal(site.calls.at(-1)?.quiet, true);
	// Both places that begin a job say so.
	const begins = [...PANEL.matchAll(/^\trunning = true;\n(.*)$/gm)];
	assert.equal(begins.length, 2);
	for (const begin of begins) assert.equal(begin[1], "\taccountQuiet.see(true);");
});

test("the desktop app with nothing ready tells the site once and then asks no more, until something is", async () => {
	const { clock, site, machine } = await started(desktop, 5 * MIN);
	const mac = machine as Awaited<ReturnType<typeof desktop>>;
	await clock.advance(MIN);
	site.calls.length = 0;
	mac.state.kinds = [];
	site.jobs.push({ ...JOB });
	await clock.advance(5 * MIN);
	assert.deepEqual(
		site.calls.map((call) => [call.route, call.query.localKinds, call.quiet]),
		[["pending", "", false]],
		"one ask, and no job taken from it",
	);
	mac.state.kinds = ["txt2img"];
	await clock.advance(16 * SEC);
	assert.equal(site.calls.length, 2);
	assert.equal(site.calls[1].query.localKinds, "txt2img");
});

test("the desktop app asks at once when it is linked, a while after it is opened, and never while the person is Busy", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock, MIN);
	const mac = await desktop(clock, site);
	await clock.advance(HOUR);
	assert.equal(site.calls.length, 0, "not linked");
	await mac.start();
	await clock.advance(0);
	assert.equal(site.asks().length, 1);
	await clock.advance(10 * SEC);
	assert.deepEqual(await mac.call("busy"), { ok: true, instanceId: "gpu-desktop-1" });
	assert.equal(clock.waiting(), 0, "nothing runs on");
	await clock.advance(HOUR);
	assert.equal(site.asks().length, 1);
	await mac.wake();
	await clock.advance(SEC);
	assert.equal(site.asks().length, 2);
	const at = clock.passed();
	mac.reopen();
	await clock.advance(MIN / 2);
	assert.deepEqual(site.asks().slice(2).map((ask) => ask.at - at), [15 * SEC]);
	await mac.call("forget");
	assert.equal(clock.waiting(), 0);
	await clock.advance(HOUR);
	assert.equal(site.asks().length, 3);
});

test("a computer that slept through its quiet time asks at the first look after it wakes", async () => {
	const { clock, site } = await started(desktop, 5 * MIN);
	site.calls.length = 0;
	await clock.advance(20 * SEC);
	assert.equal(site.calls.length, 0);
	clock.jump(8 * HOUR);
	await clock.advance(15 * SEC);
	assert.equal(site.calls.length, 1);
});

// ─── The write that ends a job ──────────────────────────────────────────────

test("which writes end a job or give it back", () => {
	for (const body of [{ status: "done" }, { status: "error" }, { questionYield: true }, { release: true }]) assert.equal(isLastWrite({ jobId: "j", ...body }), true, JSON.stringify(body));
	for (const body of [{ status: "running" }, { progress: 5 }, { momentChunk: {} }, { questionYield: false }, { release: { epoch: 1 } }, {}, null]) assert.equal(isLastWrite(body), false, JSON.stringify(body));
});

const DOWN: Reply[] = [{ status: 503, body: { error: "restarting" } }, { throws: new Error("socket hang up") }];

test("a box's last write is sent again until the site answers, and no other write is", async () => {
	const send = async (body: Json, replies: Reply[], ms = 3 * MIN) => {
		const clock = fakeClock();
		const site = fakeSite(clock);
		site.next.jobs.push(...replies);
		let reply: Json | null = null;
		void controller(clock, site)
			.patchJob({ jobId: "job-1", ...body })
			.then((answer) => {
				reply = answer;
			});
		await clock.advance(ms);
		return { sent: site.of("jobs"), reply: reply as Json | null };
	};
	for (const body of [{ status: "done", result: { ok: true } }, { status: "error", error: "x" }, { questionYield: true, completions: [] }, { release: true, visionJobId: "v" }]) {
		const { sent, reply } = await send(body, DOWN);
		assert.deepEqual(gaps(sent), [2 * SEC + LATENCY_MS, 5 * SEC + LATENCY_MS], JSON.stringify(body));
		assert.equal(new Set(sent.map((call) => JSON.stringify(call.body))).size, 1, "the same write each time");
		assert.deepEqual(reply, { ok: true });
	}
	// An answer ends it, whatever it says: the job is over already, or the site refuses the write.
	const over = await send({ status: "done" }, [{ body: { ok: true, skipped: true, cancelled: true } }]);
	assert.equal(over.sent.length, 1);
	assert.deepEqual(over.reply, { ok: true, skipped: true, cancelled: true });
	const refused = await send({ status: "done" }, [{ status: 409, body: { error: "not yours" } }]);
	assert.equal(refused.sent.length, 1);
	assert.deepEqual(refused.reply, { ok: false, status: 409, error: "not yours" });
	// Progress and a check-in go out once, and say what came of it.
	const progress = await send({ status: "running", progress: { progress: 50 } }, DOWN);
	assert.equal(progress.sent.length, 1);
	assert.deepEqual(progress.reply, { ok: false, status: 503, error: "restarting" });
	const lost = await send({ status: "running" }, [{ throws: new Error("socket hang up") }]);
	assert.deepEqual(lost.reply, { ok: false, status: 0, error: "socket hang up" });
	// The tries end: five more, the last two minutes after the first.
	const gone = await send({ status: "done" }, Array(20).fill({ status: 502 }), 10 * MIN);
	assert.equal(gone.sent.length, 6);
	assert.ok(gone.sent[5].at < 2 * MIN);
	assert.equal(gone.reply?.status, 502);
});

test("a cancelled job's last write is not tried again", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock);
	site.next.jobs.push({ status: 503 });
	const box = controller(clock, site);
	let reply: Json | null = null;
	void runWithJobCancel("job-1", () => box.patchJob({ jobId: "job-1", status: "done" })).then((answer: Json) => {
		reply = answer;
	});
	await clock.advance(SEC);
	cancelJob("job-1");
	await clock.advance(5 * MIN);
	assert.equal(site.of("jobs").length, 1);
	assert.deepEqual(reply, { ok: false, status: 503, error: "http 503" });
});

test("nor is that of a thin server's", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock);
	let reply: Json | null = null;
	const server = thin(clock, site, {
		beatMs: HOUR,
		run: async (job: Json, ctx: { patchJob: (body: Json) => Promise<Json> }) => {
			site.next.jobs.push(...Array(20).fill({ status: 503 }));
			reply = await ctx.patchJob({ jobId: job.jobId, status: "done" });
		},
	});
	site.jobs.push({ ...JOB });
	server.start();
	await clock.advance(SEC);
	cancelJob(JOB.jobId);
	await clock.advance(5 * MIN);
	assert.equal(site.of("jobs").filter((call) => call.body.status === "done").length, 1);
	assert.equal(reply!.status, 503);
});

test("a thin server's finish and its error write are sent again until the site answers; its progress, and a runner's own saves, are not", async () => {
	for (const v2 of [false, true]) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		let answered: Json | null = null;
		const server = thin(clock, site, {
			v2,
			beatMs: HOUR,
			renewMs: HOUR,
			run: async (job: Json, ctx: { patchJob: (body: Json) => Promise<Json>; patchOnce: (body: Json) => Promise<Json> }) => {
				site.next.jobs.push(...DOWN.slice(0, 1));
				await ctx.patchJob({ jobId: job.jobId, status: "running", progress: { progress: 50 } });
				if (job.fails) {
					site.next.jobs.push(...DOWN);
					throw new Error("boom");
				}
				site.next.jobs.push(...DOWN.slice(0, 1));
				await ctx.patchOnce({ jobId: job.jobId, status: "done", mine: true });
				site.next.jobs.push(...DOWN);
				answered = await ctx.patchJob({ jobId: job.jobId, status: "done", result: {} });
			},
		});
		const lease = v2 ? { lane: "vision_index", epoch: 7, leaseMs: 120_000 } : {};
		site.jobs.push({ ...JOB, ...lease });
		server.start();
		await clock.advance(MIN);
		const writes = () => site.of("jobs").map((call) => call.body).filter((body) => body.progress?.phase !== "claimed");
		assert.deepEqual(
			writes().map((body) => [body.status, body.mine ?? false, body.leaseEpoch]),
			[
				["running", false, undefined],
				["done", true, v2 ? 7 : undefined],
				["done", false, v2 ? 7 : undefined],
				["done", false, v2 ? 7 : undefined],
				["done", false, v2 ? 7 : undefined],
			],
		);
		assert.deepEqual(answered, { ok: true });
		assert.equal(server.loop.activeCount(), 0);
		site.calls.length = 0;
		site.jobs.push({ ...JOB, jobId: "job-2", fails: true, ...lease });
		await clock.advance(MIN);
		assert.deepEqual(
			writes().map((body) => [body.status, body.error]),
			[["running", undefined], ...Array(3).fill(["error", "boom"])],
		);
	}
});

test("a thin server that is told to stop does not wait for a finish the site has not answered", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock);
	site.next.jobs.push({ body: { ok: true } }, ...Array(20).fill({ status: 503 }));
	const server = thin(clock, site, {
		beatMs: HOUR,
		run: async (job: Json, ctx: { patchJob: (body: Json) => Promise<Json> }) => {
			await ctx.patchJob({ jobId: job.jobId, status: "done" });
		},
	});
	site.jobs.push({ ...JOB });
	server.start();
	await clock.advance(5 * SEC);
	const finishes = () => site.of("jobs").filter((call) => call.body.status === "done").length;
	assert.equal(finishes(), 2);
	const at = clock.passed();
	void server.loop.stop("SIGTERM");
	await clock.advance(0);
	assert.deepEqual(server.exits, [at]);
	await clock.advance(5 * MIN);
	assert.equal(finishes(), 2, "and sends it no more: the next server finishes the job from what was saved");
});

test("a job a thin server gives back is given back again until the site answers", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock);
	const server = thin(clock, site, { v2: true, accept: () => false });
	site.jobs.push({ ...JOB, lane: "vision_index", epoch: 7, leaseMs: 120_000 });
	site.next.jobs.push(...DOWN, { body: { released: true } });
	server.start();
	await clock.advance(MIN);
	const releases = site.of("jobs").map((call) => call.body.release);
	assert.equal(releases.length, 3);
	for (const release of releases) assert.equal(release.epoch, 7);
});

test("the panel's and the desktop app's finish is sent again until the site answers, and their progress is not", async () => {
	const clock = fakeClock();
	const site = fakeSite(clock);
	const aws = panel(clock, site);
	const send = async (body: Json, replies: Reply[]) => {
		site.calls.length = 0;
		site.next.jobs.push(...replies);
		const outcome = aws.patchJob({ jobId: "job-1", ...body }).then(
			() => "sent",
			(err: Error) => err.message,
		);
		await clock.advance(5 * MIN);
		site.next.jobs.length = 0;
		return [site.of("jobs").length, await outcome];
	};
	assert.deepEqual(await send({ status: "done", result: {} }, DOWN), [3, "sent"]);
	assert.deepEqual(await send({ status: "error", error: "x" }, DOWN), [3, "sent"]);
	assert.deepEqual(await send({ status: "done", result: {} }, [{ status: 409 }]), [1, "Account job update 409"]);
	assert.deepEqual(await send({ status: "running", progress: 6 }, DOWN), [1, "Account job update 503"]);
	assert.deepEqual(await send({ status: "running", progress: 6 }, DOWN.slice(1)), [1, "Account job update socket hang up"]);

	const other = fakeClock();
	const home = fakeSite(other);
	const mac = await desktop(other, home);
	home.jobs.push({ ...JOB });
	home.next.jobs.push({}, ...DOWN);
	await mac.start();
	await other.advance(MIN);
	assert.deepEqual(
		home.of("jobs").map((call) => call.body.status),
		["running", "done", "done", "done"],
	);
	assert.equal((await mac.call("state"))?.lastError, null);
});

/** What the site says to each status a machine writes, whatever number of the write it is. */
function answers(site: Site, by: Record<string, Reply>) {
	const send = site.fetch;
	site.fetch = (async (url: string, init?: RequestInit) => {
		const reply = by[(init?.body ? JSON.parse(String(init.body)) : {}).status];
		if (reply && new URL(url).pathname.endsWith("/jobs")) site.next.jobs = [reply];
		return send(url, init);
	}) as unknown as typeof fetch;
}

test("a finish the site never answers is not followed by an error, which would end the job for good", async () => {
	const statuses = (site: Site) => site.of("jobs").map((call) => call.body.status);
	const never: Reply = { status: 503 };

	const finish = functionText(readFileSync("workers/transcribe/src/server.mjs", "utf8"), "finishSession");
	const { finishSession } = runText(`${finish}\nreturn { finishSession };`, { mergeParts: () => ({ words: ["Hi"] }), transcriptDocument: () => ({}), previewResult: () => ({}), isUnansweredPatch, Date });
	for (const [reply, sent] of [
		[never, ["running", ...Array(6).fill("done")]],
		// An answer that refuses it is the job's end: then the reason belongs on it.
		[{ status: 409, body: { error: "too large" } }, ["running", "done", "error"]],
	] as const) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		answers(site, { done: reply });
		const server = thin(clock, site, {
			beatMs: HOUR,
			fetch: ((...args: Parameters<typeof fetch>) => site.fetch(...args)) as typeof fetch,
			run: (job: Json, ctx: Json) => finishSession({ job, pieces: [], started: 0 }, ctx.patchJob),
		});
		site.jobs.push({ ...JOB });
		server.start();
		await clock.advance(5 * MIN);
		assert.deepEqual(statuses(site), sent);
	}

	for (const job of [{}, { args: { prompt: "a red cube", removeBackground: true } }]) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		answers(site, { done: never });
		const mac = await desktop(clock, site);
		mac.state.host = true;
		site.jobs.push({ ...JOB, ...job });
		await mac.start();
		await clock.advance(5 * MIN);
		assert.deepEqual(statuses(site).filter((status) => status !== "running"), Array(6).fill("done"));
		assert.equal((await mac.call("state"))?.lastError, "The job update was refused (503).", "its own page says why");
	}

	// The box runs a job in one of these two, and each asks the same rule before it writes an error.
	for (const name of ["runComfyJob", "runSidecarJob"]) {
		const text = functionText(CONTROLLER, name);
		const at = text.lastIndexOf('status: "error"');
		assert.match(text.slice(text.lastIndexOf("} catch (e) {", at), at), /shouldReportError\(\{ error: e \}\)/, name);
	}
});

test("the start of a job is sent until the site answers, and nothing runs when another machine has the job", async () => {
	const image = "https://files.example/0.png";
	const jobs = [
		{ tool: "editor_generate_image", args: { prompt: "a red cube", count: 1 } },
		{ tool: "editor_generate_image", args: { prompt: "a red cube", removeBackground: true } },
		{ tool: "editor_animate_image", args: { prompt: "it turns", image } },
		{ tool: "editor_generate_product_mesh", args: { image } },
	];
	for (const job of jobs) {
		// The site may have written a start whose answer is lost, and it gives a running job to nobody else.
		for (const [replies, sent] of [[DOWN, 3], [[{ silent: true }], 2], [[{ body: { ok: true, skipped: true } }], 1], [Array(6).fill({ status: 502 }), 6]] as Array<[Reply[], number]>) {
			const clock = fakeClock();
			const site = fakeSite(clock);
			const mac = await desktop(clock, site);
			mac.state.kinds = ["txt2img", "image_edit", "i2v", "product_mesh"];
			mac.state.host = true;
			site.jobs.push({ ...JOB, ...job });
			site.next.jobs.push(...replies);
			await mac.start();
			await clock.advance(5 * MIN);
			const writes = site.of("jobs").map((call) => call.body);
			assert.deepEqual(writes.slice(0, sent), Array(sent).fill(writes[0]), JSON.stringify(job));
			assert.equal(writes[0].status, "running");
			const after = writes.slice(sent).filter((body) => body.status !== "running" || body.progress === undefined);
			assert.deepEqual(after.map((body) => body.status).filter((status) => status !== "running"), sent === 3 || sent === 2 ? ["done"] : [], JSON.stringify(job));
			if (sent === 1 || sent === 6) assert.equal(writes.length, sent, "nothing ran");
			assert.equal((await mac.call("state"))?.current, null);
		}
	}

	// The AWS panel puts the job into its own queue only then.
	const text = `${functionText(PANEL, "patchFleet")}${functionText(PANEL, "acceptAccountJob")}\nreturn { acceptAccountJob };`;
	for (const [replies, sent, queued] of [[DOWN, 3, 1], [[{ silent: true }], 2, 1], [[{ body: { ok: true, skipped: true } }], 1, 0]] as Array<[Reply[], number, number]>) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		const queue: Json[] = [];
		const { acceptAccountJob } = runText(text, {
			fleetKindForAccountJob: () => "fleet_still",
			jobs: queue,
			sceneStillUrls: () => ({}),
			roomPhotosFromList: () => [],
			join,
			token: () => "t",
			DATA: tmpdir(),
			mkdirSync: () => {},
			enqueue: (kind: string, inputs: Json) => {
				queue.push({ kind, inputs });
				return queue.at(-1);
			},
			saveJobs: () => {},
			HOST: { machine: "GPU machine" },
			isLastWrite,
			answerWithinMs,
			patchUntilAnswered: (send: (body: Json) => Promise<Json>, body: Json, deps: Json) => patchUntilAnswered(send, body, { ...deps, sleep: clock.sleep }),
			fetch: site.fetch,
			AbortSignal: clock.AbortSignal,
			console: silentConsole,
		});
		site.next.jobs.push(...replies);
		const accepted = acceptAccountJob({ app: "https://app.example", token: "tok", instanceId: "gpu-aws-1" }, JOB);
		await clock.advance(MIN);
		await accepted;
		assert.deepEqual(site.of("jobs").map((call) => call.body.status), Array(sent).fill("running"));
		assert.deepEqual(queue.map((job) => job.fleet.jobId), Array(queued).fill("job-1"));
	}
});

test("an answer that is lost on its way holds a person's own machine for half a minute", async () => {
	for (const machine of [panel, desktop]) {
		const clock = fakeClock();
		const site = fakeSite(clock);
		const own = await machine(clock, site);
		site.next.pending.push({ silent: true });
		site.jobs.push({ ...JOB });
		await own.start();
		await clock.advance(50 * SEC);
		assert.equal(site.of("pending").length, 2, machine.name);
		assert.ok(site.of("pending")[1].at >= 30 * SEC, machine.name);
	}
});

test("a rented machine's start whose answer is lost goes out again before the site calls the job stalled, and one that is never answered is not run", async (t) => {
	const began = (site: Site, jobId = "job-1") => site.of("jobs").filter((call) => call.body.jobId === jobId && call.body.status === "running");
	const cases: Array<[string, Reply[], number, boolean]> = [
		["the answer is lost", [{ silent: true }], 2, true],
		["the site restarts", DOWN, 3, true],
		["another machine has it", [{ body: { ok: true, skipped: true } }], 1, false],
		["it is never answered", Array(3).fill({ silent: true }), 3, false],
	];
	for (const [why, replies, sent, runs] of cases) {
		// The box: what it makes of the answer is in runComfyJob.
		const clock = fakeClock();
		const site = fakeSite(clock);
		site.next.jobs.push(...replies);
		let answer: Json | null = null;
		void controller(clock, site)
			.startJob({ jobId: "job-1", status: "running" })
			.then((reply) => {
				answer = reply;
			});
		await clock.advance(MIN);
		assert.equal(began(site).length, sent, why);
		if (runs) assert.ok(began(site)[1].at < MACHINE_SILENCE_MS, why);
		assert.deepEqual([(answer as Json | null)?.skipped === true, isUnansweredPatch(answer)], [why === "another machine has it", why === "it is never answered"], why);

		// A thin server goes on to the next job of the answer.
		const other = fakeClock();
		const home = fakeSite(other);
		t.mock.method(AbortSignal, "timeout", other.AbortSignal.timeout as never);
		const ran: string[] = [];
		const server = thin(other, home, { beatMs: HOUR, run: async (job: Json) => void ran.push(job.jobId) });
		home.jobs.push({ ...JOB }, { ...JOB, jobId: "job-2" });
		home.next.jobs.push(...replies);
		server.start();
		await other.advance(MIN);
		assert.equal(began(home).length, sent, why);
		assert.deepEqual(ran, [runs ? "job-1" : "job-2"], why);
		t.mock.restoreAll();
	}
	// The box runs a job once the site has said that it is this box's.
	const run = functionText(CONTROLLER, "runComfyJob");
	for (const [answer, does] of [
		[{ ok: true }, ["start", "draw", "done"]],
		[{ ok: true, skipped: true }, ["start"]],
		[{ ok: false, status: 0 }, ["start"]],
	] as Array<[Json, string[]]>) {
		const did: string[] = [];
		const { runComfyJob } = runText(`${run}\nreturn { runComfyJob };`, {
			config: { instanceId: "clore-1" },
			makeProgressReporter: () => () => {},
			wrapLockedWorkflow: () => () => {},
			runLockedWorkflow: () => {},
			fetchBytes: () => {},
			writeComfyInput: () => {},
			freeComfy: async () => {},
			switchToIdle: async () => {},
			startJob: async () => (did.push("start"), answer),
			patchJob: async (body: Json) => (did.push(body.status), { ok: true }),
			runStillJob: async () => (did.push("draw"), {}),
			uploadStillKeepers: async () => [],
			uploadJobArtifact: async () => null,
			isUnansweredPatch,
			setInterval: () => 0,
			clearInterval: () => {},
			console: silentConsole,
		});
		const outcome = await runComfyJob({ ...JOB, tool: "editor_generate_image" }, null);
		assert.deepEqual([did, outcome?.skipped === true], [does, does.length === 1], JSON.stringify(answer));
	}
	assert.match(run, /claimJob: async \(childId, message\) => \{\s*const reply = await startJob\(\{/, "a line of an interview it runs itself");
	// Its beat has begun, and says it again.
	assert.match(functionText(CONTROLLER, "runSidecarJob"), /await patchOnce\(\{[^}]*status: "running"[^}]*\}, START_ANSWER_MS\);/);
});

test("a finish waits while the site copies the file, and not for ever", async (t) => {
	const finish = { jobId: "job-1", status: "done", result: {} };
	const machines: Record<string, (clock: Clock, site: Site) => Promise<(() => Promise<unknown>) | null>> = {
		"a rented box": async (clock, site) => {
			const box = controller(clock, site);
			return () => box.patchJob(finish);
		},
		"the AWS panel": async (clock, site) => {
			const own = panel(clock, site);
			return () => own.patchJob(finish);
		},
		"a thin server": async (clock, site) => {
			const server = thin(clock, site);
			return () => server.loop.patchJob(finish);
		},
		// It sends its own.
		"the desktop app": async (clock, site) => {
			const mac = await desktop(clock, site);
			site.jobs.push({ ...JOB });
			site.next.jobs.unshift({});
			await mac.start();
			return null;
		},
	};
	for (const [name, machine] of Object.entries(machines)) {
		for (const [reply, sent, over] of [
			[{ ms: 100 * SEC, body: { ok: true } }, 1, 101 * SEC],
			[{ silent: true }, 2, 123 * SEC],
		] as Array<[Reply, number, number]>) {
			const clock = fakeClock();
			const site = fakeSite(clock);
			t.mock.method(AbortSignal, "timeout", clock.AbortSignal.timeout as never);
			site.next.jobs.push(reply);
			const send = await machine(clock, site);
			let endedAt: number | null = null;
			void send?.().then(() => {
				endedAt = clock.passed();
			});
			await clock.advance(5 * MIN);
			assert.equal(site.of("jobs").filter((call) => call.body.status === "done").length, sent, name);
			if (send) assert.ok(endedAt !== null && endedAt < over, `${name}: ${endedAt}`);
			t.mock.restoreAll();
		}
	}
});

test("a job the panel finds still running after its own restart is reported before the next begins", async () => {
	for (const lost of [false, true]) {
		const clock = fakeClock();
		const done: string[] = [];
		const job: Json = { kind: "still", status: "running", comfyPromptId: "p1", fleet: { jobId: "job-1" } };
		const step = (name: string) => async () => {
			await clock.sleep(SEC);
			done.push(`${name}: ${job.status}`);
		};
		const { resume } = runText(`let running = false;\n${functionText(PANEL, "resumeRunningComfy")}\nreturn { resume: () => resumeRunningComfy() };`, {
			jobs: [job],
			JOBS: { still: { workflow: "still.json" } },
			accountQuiet: { see: () => {} },
			waitForComfy: async () => ({}),
			firstOutputFile: () => (lost ? null : { filename: "a.png" }),
			copyComfyOutput: () => "a.png",
			formatJobError: String,
			saveJobs: () => {},
			reportFleetJob: step("reported"),
			releaseAfterJob: step("let go"),
			pump: () => {},
			wakeAccountJobs: () => done.push("asks again"),
			setTimeout: clock.setTimeout,
			sleep: clock.sleep,
			fetch: async () => ({ ok: false }),
		});
		resume();
		await clock.advance(MIN);
		const status = lost ? "error" : "done";
		assert.deepEqual(done, [`reported: ${status}`, `let go: ${status}`, "asks again"]);
	}
});
