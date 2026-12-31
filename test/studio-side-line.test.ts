/**
 * A person's own cloud machine runs its jobs one after another, except the ones its page only sends
 * on to their Hugging Face studio: those run beside the line, one at a time (lib/fleet/
 * own-machine-studio.ts studioJobRunsBeside; packages/actioneditor-editor/services/
 * mcp-relay-client.ts startBeside). These tests drive the page's real poll against a stand-in for
 * the jobs route.
 */
import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isOwnCloudInstanceId, ownCloudInstanceId } from "../lib/fleet/own-cloud-hosts";
import { OWN_MACHINE_STUDIO_TOOLS, studioJobRunsBeside } from "../lib/fleet/own-machine-studio";
import { unclaimedNote } from "../lib/mcp/page-runner";
// Loaded before the stand-in page below, which is no real DOM for the editor's code to load into.
import "../packages/actioneditor-editor/editor/timeline/remote-edits";
import { activeJobSession } from "../packages/actioneditor-editor/services/editor-session-realm";
import { NothingToRenderError } from "../lib/bulk-generate/empty-run";
import {
	_pollForTests,
	canRunToolHere,
	ensureDefaultMcpRelayHandlers,
	getMcpCurrentJob,
	getMcpRelayActiveCount,
	getMcpRelayHandler,
	getMcpRelayPipelineId,
	registerMcpRelayHandlers,
	runWaitingJobs,
	setMcpPipelineSwitchHandler,
	setMcpRelayPipelineId,
	unregisterMcpRelayHandler,
} from "../packages/actioneditor-editor/services/mcp-relay-client";
import { finishAgainMs } from "../packages/actioneditor-editor/services/mcp-relay-lease";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const SPACE = ownCloudInstanceId("hf_space", "user-1");
const STUDIO = { __ownMachineStudio: true, __runOn: "hf", __workerOnly: true, __instanceId: SPACE };

type Row = { id: string; tool: string; args: Record<string, unknown>; created_at: string; status: string; result?: unknown; error?: unknown };

/** The jobs route: lists what is pending, grants a claim once, and keeps each end. */
function jobsRoute() {
	const rows: Row[] = [];
	let lists = 0;
	const fetchImpl = async (input: unknown, init?: { method?: string; body?: string }) => {
		const url = String(input);
		const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
		if (!url.startsWith("/api/mcp/jobs")) return new Response("{}", { status: 404 });
		const method = init?.method ?? "GET";
		if (method === "GET") {
			lists += 1;
			return reply({ jobs: rows.filter((r) => r.status === "pending").map(({ id, tool, args, created_at }) => ({ id, tool, args, created_at })) });
		}
		const body = JSON.parse(init?.body ?? "{}") as { jobId?: string; status?: string; result?: unknown; error?: unknown };
		const row = rows.find((r) => r.id === body.jobId);
		if (method === "POST") {
			const claimed = row?.status === "pending";
			if (row && claimed) row.status = "running";
			return reply({ claimed });
		}
		if (row && body.status) Object.assign(row, { status: body.status, result: body.result, error: body.error });
		return reply({ ok: true });
	};
	let n = 0;
	return {
		fetchImpl,
		lists: () => lists,
		add(tool: string, args: Record<string, unknown>): Row {
			n += 1;
			const row: Row = { id: `job-${n}`, tool, args, created_at: new Date(1_766_600_000_000 + n * 1000).toISOString(), status: "pending" };
			rows.push(row);
			return row;
		},
	};
}

/** A handler that runs until the test lets it end, and says when it started. */
function heldTool() {
	const started: string[] = [];
	const ends = new Map<string, () => void>();
	return {
		started,
		handler: (args: Record<string, unknown>) =>
			new Promise<unknown>((resolve) => {
				const name = String(args.name);
				started.push(name);
				ends.set(name, () => resolve({ ok: true, name }));
			}),
		end: (name: string) => ends.get(name)?.(),
	};
}

async function until(what: string, ready: () => boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error(`Never happened: ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

const settle = () => new Promise((r) => setTimeout(r, 60));

/** Runs `fn` as the page of the machine named, with its own jobs route. */
async function asMachinePage(instanceId: string, fn: (route: ReturnType<typeof jobsRoute>) => Promise<void>): Promise<void> {
	const g = globalThis as unknown as { window?: unknown; document?: unknown; fetch: unknown };
	const before = { window: g.window, document: g.document, fetch: g.fetch };
	const route = jobsRoute();
	g.window = { __isSaladWorker: true, __workerInstanceId: instanceId, addEventListener: () => {}, removeEventListener: () => {}, location: { origin: "https://example.test" } };
	// Asked by the wake lock a running job holds, and by the summary of a job's edits.
	g.document = { visibilityState: "hidden", addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null };
	g.fetch = route.fetchImpl;
	try {
		await fn(route);
	} finally {
		g.fetch = before.fetch;
		if (before.document === undefined) delete g.document;
		else g.document = before.document;
		if (before.window === undefined) delete g.window;
		else g.window = before.window;
	}
}

test("the handler a panel registered stays when the page's default ones load after it", async () => {
	const own = async () => "its own";
	registerMcpRelayHandlers({ clip_generate_ideas: own });
	await ensureDefaultMcpRelayHandlers();
	assert.equal(getMcpRelayHandler("clip_generate_ideas"), own);
	assert.equal(typeof getMcpRelayHandler("editor_state"), "function", "a tool without one gets the default");
	unregisterMcpRelayHandler("clip_generate_ideas");
});

test("a studio job that names no editor session is the one that runs beside the line", () => {
	for (const tool of OWN_MACHINE_STUDIO_TOOLS) {
		assert.equal(studioJobRunsBeside(tool, STUDIO), true, tool);
		assert.equal(studioJobRunsBeside(tool, { ...STUDIO, __sessionId: "s1" }), false, `${tool} in a session keeps its turn there`);
		assert.equal(studioJobRunsBeside(tool, { __runOn: "hf" }), false, `${tool} in a person's own tab keeps its turn`);
	}
	assert.equal(studioJobRunsBeside("media_understand", STUDIO), false);
	assert.equal(studioJobRunsBeside("editor_generate_image", null), false);

	assert.equal(isOwnCloudInstanceId(SPACE), true);
	assert.equal(isOwnCloudInstanceId(ownCloudInstanceId("runpod", "u")), true);
	assert.equal(isOwnCloudInstanceId(ownCloudInstanceId("modal", "u")), true);
	assert.equal(isOwnCloudInstanceId("clore-8f0f90ca2c14"), false);
	assert.equal(isOwnCloudInstanceId(null), false);
});

test("a picture is made while the page still describes another, and one studio job runs at a time", async () => {
	const describe = heldTool();
	const picture = heldTool();
	registerMcpRelayHandlers({ media_understand: describe.handler, editor_generate_image: picture.handler });
	await asMachinePage(SPACE, async (route) => {
		const slow = route.add("media_understand", { name: "slow", __editorVision: SPACE, __workerOnly: true });
		const line = _pollForTests();
		await until("the describe started", () => describe.started.includes("slow"));

		const first = route.add("editor_generate_image", { ...STUDIO, name: "first" });
		const second = route.add("editor_generate_image", { ...STUDIO, name: "second" });
		await _pollForTests();
		await until("the first picture started", () => picture.started.includes("first"));
		await _pollForTests();
		await settle();
		assert.deepEqual(picture.started, ["first"], "the second waits for the first");
		assert.equal(second.status, "pending");
		assert.equal(getMcpRelayActiveCount(), 2);
		// The job shown, and the session an edit is checked against, are still the line's.
		assert.equal(getMcpCurrentJob()?.tool, "media_understand");
		assert.equal(activeJobSession()?.tool, "media_understand");

		picture.end("first");
		await until("the first picture ended", () => first.status === "done" && getMcpRelayActiveCount() === 1);
		assert.equal(activeJobSession()?.tool, "media_understand", "a job beside the line ends without ending the line's");
		await _pollForTests();
		await until("the second picture started", () => picture.started.includes("second"));
		picture.end("second");
		await until("the second picture ended", () => second.status === "done");
		assert.equal(slow.status, "running", "the describe never stopped");

		describe.end("slow");
		await line;
		assert.equal(slow.status, "done");
		assert.equal(getMcpRelayActiveCount(), 0);
		assert.equal(activeJobSession(), null);
	});
});

test("a render does not wait for a clip the studio is making", async () => {
	const clip = heldTool();
	const render = heldTool();
	registerMcpRelayHandlers({ editor_animate_image: clip.handler, template_render_video: render.handler });
	await asMachinePage(SPACE, async (route) => {
		const long = route.add("editor_animate_image", { ...STUDIO, name: "clip" });
		await _pollForTests();
		await until("the clip started", () => clip.started.includes("clip"));
		const video = route.add("template_render_video", { name: "video", templateId: "t1", __workerOnly: true });
		const line = _pollForTests();
		await until("the render started", () => render.started.includes("video"));
		assert.equal(long.status, "running");
		render.end("video");
		await line;
		assert.equal(video.status, "done");
		assert.equal(long.status, "running");
		clip.end("clip");
		await until("the clip ended", () => long.status === "done" && getMcpRelayActiveCount() === 0);
	});
});

test("a search is answered while the page transcribes, beside a studio job, and one search at a time", async () => {
	const talk = heldTool();
	const search = heldTool();
	const picture = heldTool();
	registerMcpRelayHandlers({ source_transcribe: talk.handler, source_search_vision: search.handler, editor_generate_image: picture.handler });
	await asMachinePage(SPACE, async (route) => {
		const long = route.add("source_transcribe", { name: "talk", __workerOnly: true });
		const line = _pollForTests();
		await until("the transcription started", () => talk.started.includes("talk"));
		route.add("editor_generate_image", { ...STUDIO, name: "beside" });
		const one = route.add("source_search_vision", { name: "one", __editorVision: SPACE, __workerOnly: true });
		const two = route.add("source_search_vision", { name: "two", __editorVision: SPACE, __workerOnly: true });
		await _pollForTests();
		await until("the picture and the first search started", () => picture.started.includes("beside") && search.started.includes("one"));
		await _pollForTests();
		await settle();
		assert.deepEqual(search.started, ["one"], "one search at a time");
		search.end("one");
		await until("the first search was answered", () => one.status === "done");
		await _pollForTests();
		await until("the second search started", () => search.started.includes("two"));
		search.end("two");
		picture.end("beside");
		await until("the second search was answered", () => two.status === "done" && getMcpRelayActiveCount() === 1);
		assert.equal(long.status, "running", "the transcription never stopped");
		assert.equal(getMcpCurrentJob()?.tool, "source_transcribe");
		talk.end("talk");
		await line;
		assert.equal(long.status, "done");
	});
});

test("only a person's own machine asks for work while its line is busy, and no more than every five seconds", async () => {
	const describe = heldTool();
	registerMcpRelayHandlers({ media_understand: describe.handler });
	for (const [instanceId, asks] of [["clore-8f0f90ca2c14", 1], [ownCloudInstanceId("runpod", "u9"), 2]] as const) {
		await asMachinePage(instanceId, async (route) => {
			const name = `slow-${instanceId}`;
			route.add("media_understand", { name, __editorVision: instanceId, __workerOnly: true });
			const line = _pollForTests();
			await until("the describe started", () => describe.started.includes(name));
			for (let i = 0; i < 4; i++) await _pollForTests();
			assert.equal(route.lists(), asks, instanceId);
			describe.end(name);
			await line;
		});
	}
});

test("a run refused before any video was tried does not count against the browser it was asked in", async () => {
	let fail: () => Error = () => new Error("not set");
	registerMcpRelayHandlers({ template_render_video: async () => Promise.reject(fail()) });
	const twice = (route: ReturnType<typeof jobsRoute>, why: () => Error) => async () => {
		fail = why;
		for (let i = 0; i < 2; i++) {
			const row = route.add("template_render_video", { templateId: "t1", __workerOnly: true });
			await _pollForTests();
			await until("the render was refused", () => row.status === "error");
		}
		return canRunToolHere("template_render_video");
	};
	await asMachinePage(ownCloudInstanceId("modal", "u7"), async (route) => {
		assert.equal(await twice(route, () => new NothingToRenderError("No video was made: like a clip idea first."))(), true);
		// Two renders that broke on this device: it takes no more of them for half an hour.
		assert.equal(await twice(route, () => new Error("The encoder stopped"))(), false);
	});
});

/**
 * The page's hidden planner, as worker-planner-host.tsx is: it opens the pipeline asked for unless it holds it, and
 * runs that one's videos. One that does not open is the page's all the same, with the last one's handler still there.
 */
function planner(gone: readonly string[] = []) {
	/** The pipelines it read, in order. */
	const asked: string[] = [];
	const made: string[] = [];
	/** Jobs the page said it had while a pipeline opened. */
	const busy: number[] = [];
	const w = globalThis as unknown as { window: { __workerPipelineId?: string | null } };
	let open = "";
	setMcpPipelineSwitchHandler((id) => {
		if (open === id) return true;
		asked.push(id);
		busy.push(getMcpRelayActiveCount());
		if (open && getMcpRelayPipelineId() === open) setMcpRelayPipelineId(null);
		open = "";
		w.window.__workerPipelineId = id;
		if (gone.includes(id)) return false;
		open = id;
		setMcpRelayPipelineId(id);
		registerMcpRelayHandlers({
			generate_videos_from_clips: async (args) => {
				if (args.pipelineId !== id) throw new Error("A different pipeline's Generate tab is targeted.");
				made.push(String(args.name));
				return { ok: true };
			},
		});
		return true;
	});
	return {
		asked,
		made,
		busy,
		close() {
			setMcpPipelineSwitchHandler(null);
			setMcpRelayPipelineId(null);
			unregisterMcpRelayHandler("generate_videos_from_clips");
		},
	};
}

/** A long job in stretches: `next()` lets the page look for waiting work, as a transcription does between two, and hears the next. */
function inStretches() {
	const now = Date.now;
	let ahead = 0;
	Date.now = () => now() + ahead;
	let go: (() => void) | null = null;
	let ended = false;
	let turns = 0;
	return {
		handler: async () => {
			while (!ended) {
				await new Promise<void>((resolve) => {
					go = resolve;
				});
				if (ended) break;
				await runWaitingJobs();
				turns += 1;
			}
			return { ok: true };
		},
		async next() {
			await until("the stretch ended", () => go !== null);
			// A page looks for waiting work every five seconds at most.
			ahead += 6_000;
			const want = turns + 1;
			const step = go;
			go = null;
			step?.();
			await until("the waiting work had its turn", () => turns === want);
		},
		async end() {
			await until("the stretch ended", () => go !== null);
			ended = true;
			go?.();
		},
		restore: () => {
			Date.now = now;
		},
	};
}

test("the write that ends a job is sent again while the site does not answer, and what it refused is not", async () => {
	const timeout = globalThis.setTimeout;
	const waits: number[] = [];
	registerMcpRelayHandlers({
		source_transcribe: async (args) => {
			if (args.name === "missing") throw new Error("no such file");
			return { ok: true };
		},
	});
	try {
		await asMachinePage(SPACE, async (route) => {
			const g = globalThis as unknown as { fetch: typeof route.fetchImpl };
			const site = g.fetch;
			/** What becomes of each write that ends a job, first to last; any after them lands. */
			let ends: Array<number | "cut off" | "answer lost"> = [];
			const sent: unknown[] = [];
			g.fetch = async (input, init) => {
				const body = JSON.parse(init?.body ?? "{}") as { status?: string; result?: unknown; error?: unknown };
				if (init?.method !== "PATCH" || !body.status) return site(input, init);
				sent.push(body.result ?? body.error);
				const end = ends.shift();
				if (end === "cut off") throw new TypeError("fetch failed");
				if (typeof end === "number") return new Response("{}", { status: end });
				const answer = await site(input, init);
				if (end === "answer lost") throw new TypeError("fetch failed");
				return answer;
			};
			globalThis.setTimeout = ((run: () => void, ms = 0) => {
				if (ms === 2_000 || ms === 5_000) waits.push(ms);
				return timeout(run, ms === 2_000 || ms === 5_000 ? 1 : ms);
			}) as typeof setTimeout;
			const run = async (name: string, happens: typeof ends) => {
				ends = [...happens];
				sent.length = 0;
				waits.length = 0;
				const row = route.add("source_transcribe", { name, __workerOnly: true });
				await _pollForTests();
				return [row.status, sent.length, waits.length];
			};
			for (const lost of [500, 503, 429, "cut off", "answer lost"] as const) assert.deepEqual(await run("talk", [lost]), ["done", 2, 1], String(lost));
			assert.deepEqual(await run("missing", [502]), ["error", 2, 1], "a failure too");
			assert.deepEqual(sent, ["no such file", "no such file"]);
			for (const said of [400, 401, 413]) assert.deepEqual(await run("talk", [said]), ["running", 1, 0], `${said} is an answer`);
			// This work took no time, so it is not worth a longer wait: the line goes on.
			assert.deepEqual(await run("talk", [500, 500, 500]), ["running", 2, 1]);
			assert.deepEqual(await run("talk", []), ["done", 1, 0]);
			assert.equal(getMcpRelayActiveCount(), 0);
		});
	} finally {
		globalThis.setTimeout = timeout;
	}
	assert.deepEqual(
		[0, 5_000, 40_000, 600_000].map((took) => finishAgainMs(took)),
		[[2_000], [2_000, 5_000], [2_000, 5_000, 15_000, 30_000], [2_000, 5_000, 15_000, 30_000, 60_000]],
	);
});

test("a video run has its turn between two stretches of a transcription, though the page was opened for no pipeline", async () => {
	const talk = inStretches();
	const render = heldTool();
	const plan = planner(["gone"]);
	registerMcpRelayHandlers({ source_transcribe: talk.handler, template_render_video: render.handler });
	try {
		await asMachinePage(SPACE, async (route) => {
			const long = route.add("source_transcribe", { name: "talk", __workerOnly: true });
			const line = _pollForTests();
			await until("the transcription started", () => long.status === "running");
			const run = (pipelineId: string, name: string) => route.add("generate_videos_from_clips", { pipelineId, name, __workerOnly: true });
			const lost = run("gone", "lost");
			const [one, two] = [run("p1", "one"), run("p2", "two")];
			const video = route.add("template_render_video", { name: "video", templateId: "t1", __workerOnly: true });

			// A pipeline that does not open leaves its own run waiting and nothing else.
			await talk.next();
			assert.deepEqual(plan.made, ["one"], "one run a turn: the transcription goes on in between");
			assert.deepEqual([one.status, two.status, video.status, lost.status], ["done", "pending", "pending", "pending"]);
			await talk.next();
			assert.deepEqual(plan.made, ["one", "two"]);
			assert.equal(getMcpRelayPipelineId(), "p2");
			const third = talk.next();
			await until("the saved template's render started", () => render.started.includes("video"));
			assert.equal(long.status, "running");
			render.end("video");
			await third;
			assert.equal(video.status, "done");
			assert.deepEqual(plan.asked, ["gone", "p1", "p2"], "the one that did not open is not asked for again at every turn");
			assert.equal(lost.status, "pending");
			await talk.end();
			await line;
			assert.equal(long.status, "done");
		});
	} finally {
		talk.restore();
		plan.close();
	}
});

test("an idle machine page opens the pipeline of a run itself, and one with no planner leaves the run", async () => {
	const plan = planner();
	try {
		await asMachinePage(SPACE, async (route) => {
			const run = route.add("generate_videos_from_clips", { pipelineId: "p9", name: "nine", __workerOnly: true });
			await _pollForTests();
			await until("the run ended", () => run.status === "done");
			assert.deepEqual([plan.asked, plan.made], [["p9"], ["nine"]]);
			// The machine loads no page again that says it is at work (context-pool.mjs).
			assert.deepEqual([plan.busy, getMcpRelayActiveCount()], [[1], 0]);
			// The page holds p9 now: the next run of it asks for nothing.
			const again = route.add("generate_videos_from_clips", { pipelineId: "p9", name: "again", __workerOnly: true });
			await _pollForTests();
			await until("the second run ended", () => again.status === "done");
			assert.deepEqual(plan.asked, ["p9"]);
		});
	} finally {
		plan.close();
	}
	await asMachinePage(SPACE, async (route) => {
		const run = route.add("generate_videos_from_clips", { pipelineId: "p9", name: "nine", __workerOnly: true });
		await _pollForTests();
		assert.equal(run.status, "pending", "the machine opens a page for it");
	});
});

test("a machine page runs videos only in a pipeline it has open, not in one a job named", async () => {
	const plan = planner(["gone"]);
	try {
		await asMachinePage(SPACE, async (route) => {
			const run = (pipelineId: string, name: string) => route.add("generate_videos_from_clips", { pipelineId, name, __workerOnly: true });
			const poll = async () => {
				await _pollForTests();
				await settle();
			};
			// As template_author leaves the page: the pipeline it wrote a template for, opened by nobody.
			setMcpRelayPipelineId("p1");
			const one = run("p1", "one");
			await poll();
			assert.deepEqual([one.status, plan.asked], ["done", ["p1"]]);
			setMcpRelayPipelineId("p2");
			const [back, two] = [run("p1", "back"), run("p2", "two")];
			await poll();
			assert.deepEqual([back.status, two.status, plan.asked, getMcpRelayPipelineId()], ["done", "done", ["p1", "p2"], "p2"]);

			// Two runs of a pipeline that does not open wait, at this look and at the next; another's goes on.
			const lost = [run("gone", "lost"), run("gone", "lost too")];
			await poll();
			await poll();
			assert.deepEqual(lost.map((r) => [r.status, r.error]), [["pending", undefined], ["pending", undefined]]);
			const last = run("p2", "last");
			await poll();
			assert.deepEqual([last.status, plan.made], ["done", ["one", "back", "two", "last"]]);
		});
	} finally {
		plan.close();
	}
});

test("a render of a saved template waits out a transcription on a shared box", async () => {
	const talk = inStretches();
	const render = heldTool();
	registerMcpRelayHandlers({ source_transcribe: talk.handler, template_render_video: render.handler });
	try {
		await asMachinePage("clore-8f0f90ca2c14", async (route) => {
			const long = route.add("source_transcribe", { name: "talk", __workerOnly: true });
			const line = _pollForTests();
			await until("the transcription started", () => long.status === "running");
			const video = route.add("template_render_video", { name: "shared", templateId: "t1", __workerOnly: true });
			await talk.next();
			assert.equal(video.status, "pending", "another box can take it");
			await talk.end();
			await line;
		});
	} finally {
		talk.restore();
	}
});

test("a job beside the line leaves the page's project alone and names its file by address", () => {
	const ownMachine = read("packages/actioneditor-editor/services/mcp-editor-ops/own-machine.ts");
	assert.match(ownMachine, /const store = studioJobRunsBeside\(tool, rawArgs\) \? null : await getStoreForMutation\(\);/);
	assert.match(ownMachine, /if \(!store\) \{\n\t\t\tstills\.push\(\{ url \}\);/);
	const shared = read("packages/actioneditor-editor/services/mcp-editor-ops/image-generation.ts");
	assert.match(shared, /if \(!store\) \{\n\t\treport\(\{ phase: "done", message: "Clip generated", progress: 100 \}\);\n\t\treturn \{\n\t\t\turl,\n\t\t\tadded: false,\n\t\t\tdurationSec,/);
	assert.match(read("packages/actioneditor-editor/services/hf-studio-3d-tools.ts"), /photoBytes: opts\.beside \? undefined : projectPhoto/);
});

test("the caller is told a studio job goes beside the machine's other work", () => {
	const beside = unclaimedNote({ workerOnly: true, hasPage: false, ownMachine: true, besideOthers: true });
	assert.match(beside, /waiting for your own cloud machine/);
	assert.match(beside, /sends this to your Hugging Face studio beside its other jobs/);
	assert.doesNotMatch(beside, /one after another/);
	assert.match(unclaimedNote({ workerOnly: true, hasPage: false, ownMachine: true }), /one after another/);
	assert.match(read("lib/mcp/relay.ts"), /besideOthers: studioJobRunsBeside\(tool, args\)/);
});
