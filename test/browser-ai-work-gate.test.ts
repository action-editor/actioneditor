/**
 * The work gate: one heavy job at a time, interactive first, idle work that
 * asks politely and never starts under pressure, light work that overlaps.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { type LockRequest, toolWorkClass, WorkGate, WorkGateBusy } from "../lib/browser-ai/work-gate";
// Static, so the list's useTranslations and this provider share one use-intl instance.
import { IntlProvider } from "use-intl";
import englishMessages from "../lib/i18n/messages/en";

function deferred<T = void>() {
	let resolve!: (v: T) => void;
	let reject!: (e: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("heavy classes serialize; interactive jumps the queue; FIFO within a priority", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const order: string[] = [];
	const first = deferred();
	const running = gate.run("stt", { label: "transcribe", priority: "background" }, async () => {
		order.push("stt:start");
		await first.promise;
		order.push("stt:end");
	});
	await tick();
	assert.equal(gate.current()?.cls, "stt");

	const idleA = gate.run("llm-generate", { label: "idle A", priority: "idle" }, async () => {
		order.push("idleA");
	});
	const idleB = gate.run("llm-generate", { label: "idle B", priority: "idle" }, async () => {
		order.push("idleB");
	});
	const director = gate.run("llm-generate", { label: "director", priority: "interactive" }, async () => {
		order.push("director");
	});
	await tick();
	assert.equal(gate.queued(), 3);
	assert.deepEqual(order, ["stt:start"], "nothing else started while stt runs");

	first.resolve();
	await Promise.all([running, idleA, idleB, director]);
	assert.deepEqual(order, ["stt:start", "stt:end", "director", "idleA", "idleB"]);
	assert.equal(gate.isBusy(), false);
});

test("ifAvailable: idle work is refused while anything heavy runs or waits, and never starts under critical pressure", async () => {
	let pressure: "ok" | "elevated" | "critical" = "ok";
	const gate = new WorkGate({ lockRequest: null, pressure: () => pressure });
	const hold = deferred();
	const running = gate.run("render", { label: "export" }, async () => {
		await hold.promise;
	});
	await tick();
	await assert.rejects(
		gate.run("stt", { label: "idle transcription", priority: "idle", ifAvailable: true }, async () => "ran"),
		(err: unknown) => err instanceof WorkGateBusy && err.busyWith === "export",
	);
	hold.resolve();
	await running;
	assert.equal(
		await gate.run("stt", { label: "idle transcription", priority: "idle", ifAvailable: true }, async () => "ran"),
		"ran",
	);
	pressure = "critical";
	await assert.rejects(
		gate.run("stt", { label: "idle transcription", priority: "idle", ifAvailable: true }, async () => "ran"),
		(err: unknown) => err instanceof WorkGateBusy && err.busyWith === "memory pressure",
	);
	// The user's own work is not paused by pressure; the budget handles that.
	assert.equal(await gate.run("stt", { label: "dictation" }, async () => "ran"), "ran");
});

test("light work: Kokoro overlaps a generation; a model download waits for a render", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const hold = deferred();
	const gen = gate.run("llm-generate", { label: "director" }, async () => {
		await hold.promise;
	});
	await tick();
	assert.equal(await gate.run("tts", { label: "spoken reply" }, async () => "spoke"), "spoke");
	assert.equal(await gate.run("load", { label: "download" }, async () => "loaded"), "loaded", "a load overlaps a generation");
	hold.resolve();
	await gen;

	const renderHold = deferred();
	const order: string[] = [];
	const render = gate.run("render", { label: "export" }, async () => {
		order.push("render:start");
		await renderHold.promise;
		order.push("render:end");
	});
	await tick();
	const load = gate.run("load", { label: "download" }, async () => {
		order.push("load");
	});
	await tick();
	assert.deepEqual(order, ["render:start"], "the download waits");
	renderHold.resolve();
	await Promise.all([render, load]);
	assert.deepEqual(order, ["render:start", "render:end", "load"]);
});

test("an aborted waiter leaves the queue; the cross-realm lock wraps the work", async () => {
	const lockCalls: Array<{ name: string; ifAvailable?: boolean }> = [];
	let heldElsewhere = false;
	const lockRequest: LockRequest = async (name, options, callback) => {
		lockCalls.push({ name, ifAvailable: options.ifAvailable });
		if (options.ifAvailable && heldElsewhere) return callback(null);
		return callback({});
	};
	const gate = new WorkGate({ lockRequest });
	const hold = deferred();
	const running = gate.run("stt", { label: "a" }, async () => {
		await hold.promise;
	});
	await tick();
	const ctl = new AbortController();
	const waiting = gate.run("stt", { label: "b", signal: ctl.signal }, async () => "b");
	await tick();
	assert.equal(gate.queued(), 1);
	ctl.abort();
	await assert.rejects(waiting, /Stopped/);
	assert.equal(gate.queued(), 0);
	hold.resolve();
	await running;
	assert.deepEqual(lockCalls, [{ name: "ec-browser-ai-work", ifAvailable: undefined }]);

	heldElsewhere = true;
	await assert.rejects(
		gate.run("stt", { label: "idle", priority: "idle", ifAvailable: true }, async () => "ran"),
		(err: unknown) => err instanceof WorkGateBusy && err.busyWith === "another tab",
	);
	assert.equal(gate.isBusy(), false, "the slot is released when the lock is held elsewhere");
});

test("tool → work class", () => {
	assert.equal(toolWorkClass("source_transcribe"), "stt");
	assert.equal(toolWorkClass("generate_social_meta"), "llm-generate");
	assert.equal(toolWorkClass("clip_generate_ideas"), "llm-generate");
	assert.equal(toolWorkClass("editor_generate_image"), "diffusion");
	assert.equal(toolWorkClass("editor_export_video"), "render");
	assert.equal(toolWorkClass("template_render_video"), "render");
	// The generate tools take the render slot themselves at the export step; the
	// gate is not re-entrant, so holding "render" around the whole call deadlocked.
	assert.equal(toolWorkClass("generate_run"), null);
	assert.equal(toolWorkClass("generate_videos_from_clips"), null);
	assert.equal(toolWorkClass("generate_videos_from_csv"), null);
	assert.equal(toolWorkClass("source_index_vision"), "index");
	assert.equal(toolWorkClass("ai_load_model"), "load");
	assert.equal(toolWorkClass("editor_set_text"), null);
	assert.equal(toolWorkClass("pipeline_list"), null);
});

test("lend: a holder paused between its steps lets heavy work run under its slot", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const order: string[] = [];
	await gate.run("index", { label: "index", priority: "background" }, async () => {
		order.push("still 1");
		const ran = await gate.lend(() =>
			gate.run("llm-generate", { label: "9B ask", priority: "interactive" }, async () => {
				order.push("ask");
				return "answer";
			}),
		);
		assert.equal(ran, "answer");
		assert.equal(gate.current()?.label, "index", "the holder keeps the slot while lending");
		order.push("still 2");
	});
	assert.deepEqual(order, ["still 1", "ask", "still 2"]);
	assert.equal(gate.current(), null);

	// Outside a lend the same nested call would wait for the holder; it must not slip past.
	let nestedStarted = false;
	const hold = deferred();
	const outer = gate.run("index", { label: "index" }, () => hold.promise);
	const inner = gate.run("llm-generate", { label: "ask" }, async () => {
		nestedStarted = true;
	});
	await tick();
	assert.equal(nestedStarted, false);
	hold.resolve();
	await outer;
	await inner;
	assert.equal(nestedStarted, true);
});

test("a tool's class goes by what the call does, not by its name alone", () => {
	// Reading a scene's recipe, or changing it, waited for a whole transcription (2026-12-26).
	for (const op of ["get", "create", "set", "add_hop", "remove_hop", "reorder_hops", "import", "delete"]) {
		assert.equal(toolWorkClass("editor_ai_scene", { op }), null, `editor_ai_scene ${op}`);
	}
	for (const op of ["composeStill", "generate", "regenerate"]) {
		assert.equal(toolWorkClass("editor_ai_scene", { op }), "diffusion", `editor_ai_scene ${op}`);
	}
	for (const op of ["get", "create", "set", "delete"]) assert.equal(toolWorkClass("editor_ai_image", { op }), null, `editor_ai_image ${op}`);
	assert.equal(toolWorkClass("editor_ai_image", { op: "generate" }), "diffusion");
	// With no operation named nothing is known of the call, so it keeps its class.
	assert.equal(toolWorkClass("editor_ai_scene"), "diffusion");
	assert.equal(toolWorkClass("editor_ai_scene", {}), "diffusion");
	// It places markup it is handed; no model writes it.
	assert.equal(toolWorkClass("editor_add_svg", { svg: "<svg/>" }), null);
	// Another tool's `op` changes nothing.
	assert.equal(toolWorkClass("source_transcribe", { op: "get" }), "stt");
});

test("every operation of the AI scene and AI picture tools is on one side or the other", async () => {
	const { ALL_TOOLS } = await import("../lib/mcp/registry");
	const heavy = { editor_ai_scene: ["composeStill", "generate", "regenerate"], editor_ai_image: ["generate"] };
	for (const [name, ops] of Object.entries(heavy)) {
		const schema = ALL_TOOLS.find((t) => t.name === name)?.inputSchema as { properties?: { op?: { enum?: string[] } } } | undefined;
		const all = schema?.properties?.op?.enum ?? [];
		assert.ok(all.length > ops.length, `${name} lists its operations`);
		assert.deepEqual(all.filter((op) => toolWorkClass(name, { op }) !== null), ops, name);
	}
});

/** A browser's Web Lock: whoever asked first is served first, and a waiting ask can be taken back. */
function sharedLock(): LockRequest {
	const waiting: Array<() => void> = [];
	let held = false;
	const next = () => {
		held = false;
		waiting.shift()?.();
	};
	return async (_name, options, callback) => {
		if (held && options.ifAvailable) return callback(null);
		if (held) {
			await new Promise<void>((resolve, reject) => {
				waiting.push(resolve);
				options.signal?.addEventListener("abort", () => {
					waiting.splice(waiting.indexOf(resolve), 1);
					reject(new DOMException("aborted", "AbortError"));
				}, { once: true });
			});
		}
		held = true;
		try {
			return await callback({});
		} finally {
			next();
		}
	};
}

test("giveWay: heavy work of another page has its turn between two steps of a long job", async () => {
	const lockRequest = sharedLock();
	const machine = new WorkGate({ lockRequest });
	const edit = new WorkGate({ lockRequest });
	const order: string[] = [];
	const first = deferred();
	const transcription = machine.run("stt", { label: "source_transcribe", priority: "background" }, async () => {
		order.push("stretch 1");
		await first.promise;
		await machine.giveWay();
		order.push("stretch 2");
		// Nobody waits now: straight on.
		await machine.giveWay();
		order.push("stretch 3");
	});
	await tick();
	const preview = edit.run("render", { label: "editor_render_preview" }, async () => {
		order.push("preview");
		assert.equal(machine.current()?.label, "source_transcribe", "the paused job keeps its place in its own page");
	});
	await tick();
	assert.deepEqual(order, ["stretch 1"], "one heavy job at a time");
	first.resolve();
	await Promise.all([transcription, preview]);
	assert.deepEqual(order, ["stretch 1", "preview", "stretch 2", "stretch 3"]);
	// The lock is free again for the next one.
	assert.equal(await edit.run("render", { label: "export", ifAvailable: true }, async () => "ran"), "ran");
	assert.equal(await machine.run("stt", { label: "next", ifAvailable: true }, async () => "ran"), "ran");
});

test("giveWay: a job cancelled while the other page has its turn stops there, and nothing stays held", async () => {
	const lockRequest = sharedLock();
	const machine = new WorkGate({ lockRequest });
	const edit = new WorkGate({ lockRequest });
	const first = deferred();
	const exporting = deferred();
	const cancel = new AbortController();
	let went = false;
	const transcription = machine.run("stt", { label: "source_transcribe", signal: cancel.signal }, async () => {
		await first.promise;
		await machine.giveWay();
		went = true;
	});
	await tick();
	const render = edit.run("render", { label: "editor_export_video" }, () => exporting.promise);
	await tick();
	first.resolve();
	await tick();
	await tick();
	cancel.abort();
	await assert.rejects(transcription);
	assert.equal(went, false);
	assert.equal(machine.isBusy(), false);
	exporting.resolve();
	await render;
	assert.equal(await machine.run("stt", { label: "next", ifAvailable: true }, async () => "ran"), "ran");
	// Outside a job, and in a browser with no locks, there is nothing to give.
	await machine.giveWay();
	const plain = new WorkGate({ lockRequest: null });
	assert.equal(await plain.run("stt", { label: "a" }, async () => { await plain.giveWay(); return "on"; }), "on");
});

test("the work list: the running job first, then the queue in run order, each droppable; a running job stops through its onCancel", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const lists: number[] = [];
	const off = gate.subscribeList((items) => lists.push(items.length));
	const hold = deferred();
	let stopped = 0;
	const running = gate.run(
		"stt",
		{
			label: "idle transcription",
			detail: "talk.mp4",
			priority: "idle",
			onCancel: () => {
				stopped += 1;
			},
		},
		async () => {
			await hold.promise;
		},
	);
	await tick();
	const idle = gate.run("llm-generate", { label: "idle clip analysis", priority: "idle" }, async () => "idle");
	const director = gate.run("llm-generate", { label: "media_understand", priority: "interactive" }, async () => "look");
	const exportJob = gate.run("render", { label: "video export", priority: "interactive" }, async () => "mp4");
	await tick();
	const list = gate.list();
	assert.deepEqual(
		list.map((i) => [i.label, i.status, i.cancellable]),
		[
			["idle transcription", "running", true],
			["media_understand", "queued", true],
			["video export", "queued", true],
			["idle clip analysis", "queued", true],
		],
		"interactive work is listed ahead of idle work, in arrival order within a priority",
	);
	assert.equal(list[0].detail, "talk.mp4");
	// Drop a queued job: its caller gets "Stopped" and the list loses it.
	assert.equal(gate.cancel(list[2].id), true);
	await assert.rejects(exportJob, /Stopped/);
	assert.deepEqual(gate.list().map((i) => i.label), ["idle transcription", "media_understand", "idle clip analysis"]);
	assert.equal(gate.cancel(999), false, "an unknown id is not a cancel");
	// Stop the running job: the gate calls the caller's onCancel and the caller ends the work.
	assert.equal(gate.cancel(list[0].id), true);
	assert.equal(stopped, 1);
	hold.resolve();
	await running;
	assert.deepEqual(await Promise.all([director, idle]), ["look", "idle"]);
	assert.equal(gate.list().length, 0);
	assert.ok(lists.length >= 5, "the list listener fired on every change");
	off();
	// A running job without onCancel is listed as not stoppable.
	const hold2 = deferred();
	const plain = gate.run("render", { label: "video export" }, async () => {
		await hold2.promise;
	});
	await tick();
	assert.equal(gate.list()[0].cancellable, false);
	assert.equal(gate.cancel(gate.list()[0].id), false);
	hold2.resolve();
	await plain;
});

test("the tab's picture model and face compare take the gate", () => {
	assert.equal(toolWorkClass("media_understand"), "llm-generate");
	assert.equal(toolWorkClass("editor_compare_media"), "index");
});

test("a running job whose fn takes the gate's signal is stoppable: cancel aborts the signal and the caller's abort reaches it too", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const hold = deferred();
	let seen: AbortSignal | null = null;
	const job = gate.run("llm-generate", { label: "media_understand" }, async (signal) => {
		seen = signal;
		await hold.promise;
		if (signal.aborted) throw new Error("Stopped");
		return "done";
	});
	await tick();
	const [item] = gate.list();
	assert.equal(item.cancellable, true);
	assert.equal(gate.cancel(item.id), true);
	assert.equal((seen as AbortSignal | null)?.aborted, true);
	hold.resolve();
	await assert.rejects(job, /Stopped/);
	// The caller's own signal aborts the gate's one as well.
	const caller = new AbortController();
	const hold2 = deferred();
	let seen2: AbortSignal | null = null;
	const job2 = gate.run("llm-generate", { label: "AI Director", signal: caller.signal }, async (signal) => {
		seen2 = signal;
		await hold2.promise;
		return signal.aborted ? "stopped" : "done";
	});
	await tick();
	caller.abort();
	hold2.resolve();
	assert.equal(await job2, "stopped");
	assert.equal((seen2 as AbortSignal | null)?.aborted, true);
});

test("tracked work: listed while it runs without taking the slot, counts as busy, and a step joins the row it runs inside", async () => {
	const gate = new WorkGate({ lockRequest: null });
	let lists = 0;
	const off = gate.subscribeList(() => {
		lists += 1;
	});
	// Captions made in a panel: a row of their own from the start.
	const captions = gate.track("stt", { label: "Making captions", detail: "talk.mp4" });
	assert.equal(gate.isBusy(), true, "tracked heavy work is busy");
	assert.deepEqual(
		gate.list().map((i) => [i.label, i.status, i.detail, i.cancellable]),
		[["Making captions", "running", "talk.mp4", false]],
	);
	// Idle work does not start beside it.
	await assert.rejects(
		gate.run("llm-generate", { label: "idle clip analysis", priority: "idle", ifAvailable: true }, async () => "x"),
		(err: Error) => err instanceof WorkGateBusy && /Making captions/.test(err.message),
	);
	// The transcription inside joins that row and says what it is doing, with its own percent when the row has none.
	await new Promise((r) => setTimeout(r, 2));
	const stt = gate.track("stt", { label: "Transcribing", joins: true });
	stt.update({ detail: "Loading Whisper… 12 of 240 MB" });
	let list = gate.list();
	assert.equal(list.length, 1, "one row, not two");
	assert.equal(list[0].label, "Making captions");
	assert.equal(list[0].detail, "talk.mp4 · Loading Whisper… 12 of 240 MB");
	captions.update({ pct: 40 });
	stt.update({ detail: null, pct: 90 });
	list = gate.list();
	assert.equal(list[0].detail, "talk.mp4", "the step's note goes once the model is loaded");
	assert.equal(list[0].pct, 40, "the row's own percent wins");
	// Done however it ends: the row clears, and a second done is harmless.
	stt.done();
	captions.done();
	captions.done();
	assert.deepEqual(gate.list(), []);
	assert.equal(gate.isBusy(), false);
	assert.ok(lists >= 5, "every change reached the list listeners");
	off();
});

test("tracked work: a step with nothing to join is its own row; work that does not join never folds into other work", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const button = gate.track("stt", { label: "Transcribing", detail: "a.mp4" });
	await new Promise((r) => setTimeout(r, 2));
	// Captions started later in another panel are their own work, not a step of the button's.
	const captions = gate.track("stt", { label: "Making captions" });
	assert.deepEqual(gate.list().map((i) => i.label), ["Transcribing", "Making captions"]);
	// A step joins the latest row of its class that began before it.
	await new Promise((r) => setTimeout(r, 2));
	const step = gate.track("stt", { label: "Transcribing", joins: true, detail: "Listening…" });
	assert.deepEqual(gate.list().map((i) => [i.label, i.detail]), [
		["Transcribing", "a.mp4"],
		["Making captions", "Listening…"],
	]);
	step.done();
	captions.done();
	button.done();
	// Nothing running: a step is a row of its own, with its percent.
	const alone = gate.track("stt", { label: "Transcribing", joins: true });
	alone.update({ pct: 250 });
	assert.deepEqual(gate.list().map((i) => [i.label, i.status, i.pct]), [["Transcribing", "running", 100]]);
	alone.done();
	alone.update({ detail: "late" });
	assert.deepEqual(gate.list(), [], "an update after done changes nothing");
});

test("tracked work: inside a job holding the slot (dictation, a relayed tool) it shows on that job's row; a running step stops through its onCancel", async () => {
	const gate = new WorkGate({ lockRequest: null });
	const hold = deferred();
	const dictation = gate.run("stt", { label: "voice dictation" }, async () => {
		const step = gate.track("stt", { label: "Transcribing", joins: true });
		step.update({ detail: "Loading Whisper… 3 of 240 MB" });
		await hold.promise;
		step.done();
		return "words";
	});
	await tick();
	const list = gate.list();
	assert.deepEqual(list.map((i) => [i.label, i.detail]), [["voice dictation", "Loading Whisper… 3 of 240 MB"]]);
	hold.resolve();
	assert.equal(await dictation, "words");
	assert.deepEqual(gate.list(), []);
	// A transcription a panel can stop is stoppable from the list too.
	let stopped = 0;
	const own = gate.track("stt", {
		label: "Transcribing",
		onCancel: () => {
			stopped += 1;
		},
	});
	const [row] = gate.list();
	assert.equal(row.cancellable, true);
	assert.equal(gate.cancel(row.id), true);
	assert.equal(stopped, 1);
	own.done();
	const plain = gate.track("stt", { label: "Transcribing" });
	assert.equal(gate.cancel(gate.list()[0].id), false, "no way to stop it: not a cancel");
	plain.done();
	// Light tracked work is listed but never busy.
	const light = gate.track("tts", { label: "Speaking" });
	assert.equal(gate.isBusy(), false);
	light.done();
});

test("every transcription path is in the work list from start to end", async () => {
	const { readFileSync } = await import("node:fs");
	const src = (p: string) => readFileSync(p, "utf8");
	const { transcribeWorkStatus } = await import("../lib/transcript/browser");
	assert.deepEqual(transcribeWorkStatus("talk.mp4", { phase: "loading-model", cached: false, loadedBytes: 12 * 1048576, totalBytes: 240 * 1048576 }), {
		detail: "talk.mp4 · Downloading Whisper (first use in this browser; it is kept for next time)… 12 of 240 MB",
		pct: null,
	});
	assert.deepEqual(transcribeWorkStatus(undefined, { phase: "fetching", loadedBytes: 5 * 1048576, totalBytes: 80 * 1048576 }), {
		detail: "Reading the file… 5 of 80 MB",
		pct: null,
	});
	assert.deepEqual(transcribeWorkStatus(undefined, { phase: "transcribing", chunksDone: 2, chunksTotal: 8 }, { index: 1, total: 3 }), {
		detail: "Part 2 of 3 · Chunk 3 of 8",
		pct: 25,
	});
	assert.deepEqual(transcribeWorkStatus(undefined, { phase: "transcribing", chunksDone: 8, chunksTotal: 8 }), { detail: "Chunk 8 of 8", pct: 100 });
	// generateSTT (timeline captions, the auto-captions panel, script captions,
	// dictation, the MCP caption op): tracked before the desktop hand-off, done in a finally.
	const bridge = src("lib/editor/service-bridge.ts");
	const body = bridge.slice(bridge.indexOf("export async function generateSTT("), bridge.indexOf("async function noteWhisperLoad("));
	assert.ok(body.indexOf('trackWork("stt", { label: "Transcribing", joins: true })') < body.indexOf("transcribeBlobWithDesktop(audioBlob"));
	assert.match(body, /\} finally \{\s*work\.done\(\);\s*\}\s*\}/);
	// A source file, one part or many: one row, Whisper's load included.
	const core = src("lib/transcript/browser.ts");
	assert.match(core, /export async function transcribeMediaUrl\([\s\S]{0,80}\): Promise<TranscriptResult> \{\s*return withTranscribeRow\(params,/);
	assert.match(core, /return withTranscribeRow\(opts, async \(report\) =>/);
	assert.match(core, /\} finally \{\s*work\.done\(\);\s*\}/);
	assert.match(src("components/transcribe-button.tsx"), /onCancel: handleCancel,[\s\S]*onCancel: handleCancel,/);
	// The captions panel.
	assert.match(src("packages/actioneditor-editor/services/caption-generation.ts"), /const work = trackWork\("stt", \{ label: "Making captions" \}\);\s*try \{\s*return await generateCaptionsNow\(/);
	// The bar shows a tracked row's percent.
	assert.match(src("packages/actioneditor-editor/services/local-work.ts"), /pct: item\.pct \?\? null,/);
});

// ─── One work list per browser (lib/browser-ai/work-share.ts) ─────────────────

/** One clock for every fake tab of the browser; timers fire in order as it advances. */
class ManualClock {
	t = 1_700_000_000_000;
	private seq = 0;
	private readonly timers = new Map<number, { at: number; fn: () => void; every: number | null }>();
	constructor(private readonly afterEach: () => void = () => {}) {}
	now(): number {
		return this.t;
	}
	setTimeout(fn: () => void, ms: number): unknown {
		return this.add(fn, ms, null);
	}
	setInterval(fn: () => void, ms: number): unknown {
		return this.add(fn, ms, ms);
	}
	clearTimeout(h: unknown): void {
		this.timers.delete(h as number);
	}
	clearInterval(h: unknown): void {
		this.timers.delete(h as number);
	}
	advance(ms: number): void {
		const end = this.t + ms;
		for (;;) {
			let next: [number, { at: number; fn: () => void; every: number | null }] | null = null;
			for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
			if (!next) break;
			const [id, timer] = next;
			this.t = Math.max(this.t, timer.at);
			if (timer.every !== null) timer.at += timer.every;
			else this.timers.delete(id);
			timer.fn();
			this.afterEach();
		}
		this.t = end;
	}
	private add(fn: () => void, ms: number, every: number | null): number {
		const id = ++this.seq;
		this.timers.set(id, { at: this.t + Math.max(0, ms), fn, every });
		return id;
	}
}

/** BroadcastChannel between fake tabs: copies, delivered on flush, never to the sender; a deaf tab hears nothing. */
class TestBus {
	readonly log: Array<{ t: string; from: string }> = [];
	private readonly queue: Array<{ from: TestChannel; data: unknown }> = [];
	private readonly chans = new Set<TestChannel>();
	open(): TestChannel {
		const ch = new TestChannel(this);
		this.chans.add(ch);
		return ch;
	}
	post(from: TestChannel, msg: unknown): void {
		const data = structuredClone(msg) as { t: string; from: string };
		this.log.push({ t: data.t, from: data.from });
		this.queue.push({ from, data });
	}
	flush(): void {
		for (let n = 0; this.queue.length > 0; n++) {
			assert.ok(n < 10_000, "messages keep causing messages: a storm");
			const { from, data } = this.queue.shift() as { from: TestChannel; data: unknown };
			for (const ch of this.chans) if (ch !== from && !ch.closed && !ch.deaf) ch.onmessage?.({ data });
		}
	}
	count(filter: (m: { t: string; from: string }) => boolean = () => true, since = 0): number {
		return this.log.slice(since).filter(filter).length;
	}
}

class TestChannel {
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	closed = false;
	deaf = false;
	constructor(private readonly bus: TestBus) {}
	postMessage(message: unknown): void {
		if (this.closed) throw new Error("closed");
		this.bus.post(this, message);
	}
	close(): void {
		this.closed = true;
	}
}

type OwnRow = import("../lib/browser-ai/work-share").OwnWorkRow;

function workRow(key: string, extra: Partial<OwnRow> = {}): OwnRow {
	return { key, label: key, detail: null, status: "running", jobId: null, pct: null, cancellable: true, cancel: () => {}, since: 0, ...extra };
}

async function browserOf() {
	const ws = await import("../lib/browser-ai/work-share");
	const { tabLockName } = await import("../lib/browser-ai/shared-models/protocol");
	const bus = new TestBus();
	const clock = new ManualClock(() => bus.flush());
	/** Tabs holding their presence lock, as navigator.locks.query() reports them. */
	const presence = new Set<string>();
	const locks = {
		request: async () => undefined,
		query: async () => ({ held: [...presence].map((id) => ({ name: tabLockName(id), mode: "exclusive", clientId: `${id}-client` })), pending: [] }),
	};
	function tab(id: string, opts: { lock?: boolean } = {}) {
		let rows: OwnRow[] = [];
		let shown = true;
		const stopped: string[] = [];
		const channel = bus.open();
		if (opts.lock) presence.add(id);
		const share = new ws.WorkShare({
			tabId: id,
			channel,
			clock,
			rows: () => rows.map(ws.toSharedRow),
			cancelOwn: (key) => {
				const r = rows.find((x) => x.key === key);
				if (!r?.cancellable) return false;
				stopped.push(key);
				r.cancel();
				return true;
			},
			title: () => `Project ${id}`,
			holdsPresence: () => opts.lock === true && presence.has(id),
			locks,
			visible: () => shown,
		});
		share.start();
		share.setViewing(true);
		bus.flush();
		return {
			id,
			share,
			channel,
			stopped,
			set(next: OwnRow[]) {
				rows = next;
				share.localChanged();
				bus.flush();
			},
			/** The page's visibilitychange, as services/browser-work.ts passes it on. */
			setVisible(on: boolean) {
				shown = on;
				if (on) share.check();
				bus.flush();
			},
			list() {
				return ws.mergeBrowserWork({
					self: id,
					own: rows,
					peers: share.livePeers(),
					titleOf: (t) => share.titleOf(t),
					cancel: (t, k) => {
						share.cancel(t, k);
						bus.flush();
					},
				});
			},
		};
	}
	const settle = async () => {
		for (let i = 0; i < 5; i++) await Promise.resolve();
		bus.flush();
	};
	return { ws, bus, clock, presence, tab, settle };
}

test("the browser's work list: this tab first, other tabs' rows marked with their tab, a job id listed once", async () => {
	const { mergeBrowserWork, countedWork } = await import("../lib/browser-ai/work-share");
	const sent: Array<[string, string]> = [];
	const list = mergeBrowserWork({
		self: "me",
		own: [workRow("gate:1", { label: "Exporting video", jobId: "job-1", since: 10 }), workRow("gate:2", { status: "queued", since: 11 })],
		peers: [
			{
				id: "other",
				title: "Holiday ad",
				rows: [
					{ key: "gate:7", label: "Transcribing", detail: "talk.mp4", status: "running", jobId: null, pct: 40, cancellable: true, since: 5 },
					{ key: "gate:8", label: "Relayed", detail: null, status: "running", jobId: "job-1", pct: null, cancellable: true, since: 6 },
					{ key: "gate:9", label: "AI Director", detail: null, status: "running", jobId: null, pct: null, cancellable: false, since: 7 },
				],
			},
		],
		titleOf: () => "Holiday ad",
		cancel: (tab, key) => sent.push([tab, key]),
	});
	assert.deepEqual(
		list.map((i) => [i.key, i.tab.self, i.tab.title]),
		[
			["gate:1", true, null],
			["gate:2", true, null],
			["tab:other:gate:7", false, "Holiday ad"],
			["tab:other:gate:9", false, "Holiday ad"],
		],
		"this tab first, then the other tab's; job-1 once (this tab names it first)",
	);
	assert.equal(list[2].pct, 40);
	list[2].cancel();
	list[3].cancel();
	assert.deepEqual(sent, [["other", "gate:7"]], "the X goes to the tab that owns the row; a row it cannot stop sends nothing");
	assert.equal(countedWork(list).length, 4);

	// The account bar drops a relayed job its mcp_jobs rows show, whichever tab runs it.
	const { localWorkNotListed } = await import("../app/(workspace)/workspace/job-queue-panel");
	const peerOnly = mergeBrowserWork({
		self: "me",
		own: [],
		peers: [{ id: "other", title: null, rows: [{ key: "gate:8", label: "Relayed", detail: null, status: "running", jobId: "job-9", pct: null, cancellable: true, since: 1 }] }],
	});
	assert.deepEqual(localWorkNotListed(peerOnly, [{ jobId: "job-9" }]), []);
});

test("a task one tab runs for another is one job: the asking tab's row stands for it, the working tab lists its own uncounted", async () => {
	const { mergeBrowserWork, countedWork } = await import("../lib/browser-ai/work-share");
	const { guestWorkSubtitle } = await import("../components/guest-editor/guest-work-bar");
	const { localWorkSubtitle } = await import("../app/(workspace)/workspace/automation-status-bar");
	// B asked A's copy of the picture model; C only watches.
	const asking = { key: "gate:1", label: "Generating image", detail: "a red fox", status: "running" as const, jobId: null, pct: 20, cancellable: true, since: 100 };
	const forB = { key: "for:B|txt2img", label: "Running image generation for another tab", detail: null, status: "running" as const, jobId: null, pct: null, cancellable: true, since: 120, forTab: "B", forLabel: "image generation" };
	const peer = (id: string, rows: typeof asking[] | Array<typeof forB>) => ({ id, title: `Project ${id}`, rows });
	const titleOf = (id: string) => `Project ${id}`;

	const inB = mergeBrowserWork({ self: "B", own: [workRow("gate:1", { ...asking })], peers: [peer("A", [forB])], titleOf });
	assert.deepEqual(inB.map((i) => i.label), ["Generating image"], "the asking tab shows its own job");

	const inA = mergeBrowserWork({ self: "A", own: [workRow(forB.key, { ...forB })], peers: [peer("B", [asking])], titleOf });
	assert.deepEqual(
		inA.map((i) => [i.label, i.detail, i.counted]),
		[
			["Running image generation for another tab", "from Project B", false],
			["Generating image", "a red fox", true],
		],
		"the working tab says what it runs and for whom",
	);
	assert.equal(guestWorkSubtitle(inA), "1 running on this computer", "one job, not two");

	const inC = mergeBrowserWork({ self: "C", own: [], peers: [peer("A", [forB]), peer("B", [asking])], titleOf });
	assert.deepEqual(inC.map((i) => [i.label, i.tab.id]), [["Generating image", "B"]], "a third tab shows the job once, as the asking tab's");
	assert.equal(localWorkSubtitle(countedWork(inC), "phone"), "1 running on this phone");

	// The asking tab lists nothing of its own (light work, an older build): the working tab's row stands in.
	const inB2 = mergeBrowserWork({ self: "B", own: [], peers: [peer("A", [forB])], titleOf });
	assert.deepEqual(inB2.map((i) => [i.label, i.tab.id]), [["Running image generation for this tab", "A"]]);
	const inC2 = mergeBrowserWork({ self: "C", own: [], peers: [peer("A", [forB])], titleOf });
	assert.deepEqual(inC2.map((i) => [i.label, i.detail]), [["Running image generation for another tab", "from Project B"]]);
	const inA2 = mergeBrowserWork({ self: "A", own: [workRow(forB.key, { ...forB })], peers: [], titleOf });
	assert.equal(inA2[0].counted, true);
	assert.equal(guestWorkSubtitle(inA2), "1 running on this computer");
	// A job of B's that began after the task is another job: the task's row stays.
	const later = { ...asking, since: 130 };
	const inC3 = mergeBrowserWork({ self: "C", own: [], peers: [peer("A", [forB]), peer("B", [later])], titleOf });
	assert.equal(inC3.length, 2);
	assert.equal(guestWorkSubtitle([]), "Nothing running on this computer");
});

test("a message from another tab is checked: another version, an unknown type or a bad row is ignored, text is trimmed", async () => {
	const { parseWorkListMessage, WORK_LIST_CHANNEL } = await import("../lib/browser-ai/work-share");
	assert.equal(WORK_LIST_CHANNEL, "ec-browser-ai-work-list:v1", "a later protocol takes a new channel");
	assert.equal(parseWorkListMessage({ v: 2, t: "state", from: "x", rows: [] }), null);
	assert.equal(parseWorkListMessage({ v: 1, t: "report", from: "x" }), null, "a type this build does not know");
	assert.equal(parseWorkListMessage({ v: 1, t: "hello" }), null, "no sender");
	assert.equal(parseWorkListMessage("hello"), null);
	assert.equal(parseWorkListMessage({ v: 1, t: "ping", from: "x" }), null, "a ping names its tab");
	const m = parseWorkListMessage({
		v: 1,
		t: "state",
		from: "x",
		locks: true,
		title: "T",
		extra: "ignored",
		rows: [
			{ key: "a", label: "L".repeat(500), detail: 7, status: "weird", jobId: null, pct: 140.4, cancellable: "yes", since: 5 },
			{ key: "", label: "no key" },
			null,
			...Array.from({ length: 60 }, (_, i) => ({ key: `k${i}`, label: "x", status: "queued", pct: 2.6, cancellable: true, since: i })),
		],
	});
	assert.ok(m && m.t === "state");
	assert.equal(m.rows.length, 38, "at most 40 rows read, the bad ones dropped");
	assert.equal(m.rows[0].label.length, 300);
	assert.equal(m.rows[0].detail, null);
	assert.equal(m.rows[0].status, "running");
	assert.equal(m.rows[0].pct, 100);
	assert.equal(m.rows[0].cancellable, false, "only true is true");
	assert.equal(m.rows[1].pct, 3);
	assert.equal(m.locks, true);
});

test("a tab says its list when it changes: a new row at once, progress at most once a second, nothing when unchanged or idle", async () => {
	const { bus, clock, tab } = await browserOf();
	const a = tab("A");
	const b = tab("B");
	assert.equal(bus.count((m) => m.t === "state"), 0, "an idle tab answers a hello with nothing");
	const idleFrom = bus.log.length;
	clock.advance(30_000);
	assert.equal(bus.count(undefined, idleFrom), 0, "an idle browser sends nothing");

	const from = bus.log.length;
	const since = clock.now();
	const exporting = (pct: number) => [workRow("gate:1", { label: "Exporting video", pct, since })];
	a.set(exporting(0));
	assert.equal(bus.count((m) => m.t === "state", from), 1, "a new row goes out at once");
	assert.deepEqual(b.list().map((i) => [i.label, i.tab.id, i.tab.title]), [["Exporting video", "A", "Project A"]]);
	for (let i = 1; i <= 300; i++) {
		clock.advance(100);
		a.set(exporting((i / 300) * 100));
	}
	clock.advance(1_000);
	const states = bus.count((m) => m.t === "state" && m.from === "A", from);
	assert.ok(states >= 25 && states <= 33, `progress at most once a second (${states} in 30 s)`);
	assert.equal(bus.count((m) => m.from === "B", from), 0, "the viewer never answers a state: no echo, no storm");
	assert.equal(b.list()[0].pct, 100, "the last progress arrives");
	const unchanged = bus.log.length;
	a.set(exporting(100));
	assert.equal(bus.count(undefined, unchanged), 0, "the same list again sends nothing");
	a.set([]);
	clock.advance(300);
	assert.equal(b.list().length, 0, "a finished job leaves the other tab's list");
});

test("another tab's X stops the row in its tab, and its rows leave when it closes, freezes or crashes", async () => {
	const { bus, clock, presence, tab, settle } = await browserOf();
	const a = tab("A", { lock: true });
	const b = tab("B");
	let stopped = 0;
	a.set([
		workRow("gate:1", { label: "Exporting video", cancel: () => stopped++ }),
		workRow("gate:2", { label: "AI Director", cancellable: false }),
		workRow("gate:3", { label: "Transcribing", status: "queued" }),
	]);
	const rows = b.list();
	assert.deepEqual(rows.map((i) => [i.label, i.cancellable]), [["Exporting video", true], ["AI Director", false], ["Transcribing", true]]);
	rows[0].cancel();
	assert.equal(stopped, 1, "B's X ran the row's own cancel in A");
	assert.deepEqual(a.stopped, ["gate:1"]);
	rows[1].cancel();
	assert.deepEqual(a.stopped, ["gate:1"], "a row its tab cannot stop is not stoppable from another tab");

	a.share.pageHidden();
	bus.flush();
	assert.equal(b.list().length, 0, "closed: gone at once");
	a.share.pageShown();
	bus.flush();
	assert.equal(b.list().length, 3, "back from the back/forward cache: listed again");

	a.share.setFrozen(true);
	bus.flush();
	assert.equal(b.list().length, 0, "frozen: gone at once");
	clock.advance(20_000);
	assert.equal(bus.count((m) => m.t === "ping"), 0, "nobody pings a frozen tab");
	a.share.setFrozen(false);
	bus.flush();
	assert.equal(b.list().length, 3, "resumed: it says its list again");

	// Crashed: no bye, no answer; its presence lock is gone.
	a.channel.deaf = true;
	a.channel.closed = true;
	presence.delete("A");
	clock.advance(1_000);
	await settle();
	assert.equal(b.list().length, 0, "gone within one check (a second) of its lock going");
});

test("a list nobody sees does no checks: a tab that crashes while it is hidden leaves it as soon as it is shown", async () => {
	const { bus, clock, presence, tab, settle } = await browserOf();
	const a = tab("A", { lock: true });
	const b = tab("B", { lock: true });
	a.set([workRow("gate:1", { label: "Exporting video", since: clock.now() })]);
	assert.equal(b.list().length, 1);
	b.setVisible(false);
	clock.advance(2_000);
	const before = bus.log.length;
	// A crashes while B's page is hidden: no bye, no answer, its lock goes.
	a.channel.deaf = true;
	a.channel.closed = true;
	presence.delete("A");
	clock.advance(20_000);
	await settle();
	assert.equal(b.list().length, 1, "hidden: no lock read and no ping, so the row stays until the list is seen");
	assert.equal(bus.count((m) => m.from === "B", before), 0, "a hidden list sends nothing");
	b.setVisible(true);
	await settle();
	assert.equal(b.list().length, 0, "shown: one check at once, and the crashed tab's row is gone");
});

test("a tab that answers no ping is hidden, asked again, listed again when it answers, and forgotten after a minute", async () => {
	const { ws, bus, clock, tab } = await browserOf();
	const a = tab("A");
	const b = tab("B");
	a.set([workRow("gate:1", { label: "Indexing video" })]);
	assert.equal(b.list().length, 1);
	a.channel.deaf = true;
	clock.advance(ws.QUIET_MS);
	assert.equal(bus.count((m) => m.t === "ping"), 1, "quiet for five seconds: asked once");
	clock.advance(ws.ANSWER_MS);
	assert.equal(b.list().length, 0, "no answer: hidden");
	clock.advance(ws.QUIET_MS - ws.ANSWER_MS);
	assert.equal(bus.count((m) => m.t === "ping"), 2, "asked again");
	a.channel.deaf = false;
	clock.advance(ws.QUIET_MS);
	assert.equal(b.list().length, 1, "it answered: listed again");
	a.channel.deaf = true;
	clock.advance(ws.FORGET_MS + ws.QUIET_MS);
	assert.equal(b.share.titleOf("A"), null, "forgotten");
	const pings = bus.count((m) => m.t === "ping");
	clock.advance(30_000);
	assert.equal(bus.count((m) => m.t === "ping"), pings, "a forgotten tab is not asked any more");
});

test("three tabs, no storm: nothing while idle, and with work only the working tab's list plus a ping and answer every five seconds", async () => {
	const { bus, clock, tab } = await browserOf();
	const a = tab("A");
	const b = tab("B");
	const c = tab("C");
	const idle = bus.log.length;
	clock.advance(30_000);
	assert.equal(bus.count(undefined, idle), 0, "30 idle seconds, no message");

	// A row with no progress for 30 s: B and C each check, A answers once per round.
	const steady = bus.log.length;
	a.set([workRow("gate:1", { label: "AI Director", since: clock.now() })]);
	clock.advance(30_000);
	const n = bus.count(undefined, steady);
	assert.ok(n <= 1 + 6 * 3, `a steady row: ${n} messages in 30 s`);
	assert.equal(bus.count((m) => m.t === "state" && m.from !== "A", steady), 0);
	assert.equal(b.list().length, 1);
	assert.equal(c.list().length, 1);

	// With progress every 100 ms the list itself keeps the others current: no pings.
	const busy = bus.log.length;
	for (let i = 1; i <= 300; i++) {
		clock.advance(100);
		a.set([workRow("gate:1", { label: "AI Director", pct: i / 3, since: 0 })]);
	}
	assert.equal(bus.count((m) => m.t === "ping", busy), 0);
	assert.ok(bus.count(undefined, busy) <= 32, `progress: ${bus.count(undefined, busy)} messages in 30 s`);
	assert.deepEqual(
		[b, c].map((t) => t.list().map((i) => i.tab.id)),
		[["A"], ["A"]],
		"one row each, in each viewer",
	);
});

test("tasks a tab runs for another are one steady row while they come and go, and its X stops the running ones", async () => {
	const { RemoteTaskRows, LINGER_MS } = await import("../lib/browser-ai/work-share");
	const { withRemoteTask, listRemoteTasks, subscribeRemoteTasks, _resetRemoteTasksForTests } = await import("../lib/browser-ai/shared-models/remote-tasks");
	_resetRemoteTasksForTests();
	const clock = new ManualClock();
	let changes = 0;
	const rows = new RemoteTaskRows({ list: listRemoteTasks, holder: () => "A", clock, onChange: () => changes++ });
	const off = subscribeRemoteTasks(() => rows.update());
	const cancelled: string[] = [];
	const frame = (id: string) => {
		const d = deferred();
		const done = withRemoteTask(
			{ id, family: "clip", task: "embed", reason: "Indexing talk.mp4" },
			{ holder: "A", from: "B", label: "CLIP vision", cancel: () => cancelled.push(id) },
			() => d.promise,
		);
		return { d, done };
	};
	const one = frame("r1");
	assert.deepEqual(
		rows.rows().map((r) => [r.label, r.detail, r.forTab, r.forLabel]),
		[["Running CLIP vision for another tab", "Indexing talk.mp4", "B", "CLIP vision"]],
	);
	assert.equal(changes, 1);
	one.d.resolve();
	await one.done;
	clock.advance(LINGER_MS / 2);
	const two = frame("r2");
	assert.equal(rows.rows().length, 1, "the next frame is the same row");
	assert.equal(changes, 1, "nothing changed for the list");
	rows.rows()[0].cancel();
	assert.deepEqual(cancelled, ["r2"], "the X stops the task running now");
	two.d.resolve();
	await two.done;
	clock.advance(LINGER_MS - 1);
	assert.equal(rows.rows().length, 1, "lingers");
	clock.advance(1);
	assert.equal(rows.rows().length, 0);
	assert.equal(changes, 2);
	// Another holder's tasks in this JS realm (a test's second host) are not this tab's.
	const other = deferred();
	const elsewhere = withRemoteTask({ id: "r3", family: "clip", task: "embed" }, { holder: "Z", from: "B", cancel: () => {} }, () => other.promise);
	assert.equal(rows.rows().length, 0);
	other.resolve();
	await elsewhere;
	off();
	rows.dispose();
});

test("the tab holding a model lists a task it runs for another tab while it runs, and stopping it there ends the asker's call", async () => {
	const { SharedModelsHost, registerSharedTask } = await import("../lib/browser-ai/shared-models/host");
	const { modelKey } = await import("../lib/browser-ai/shared-models/protocol");
	const { listRemoteTasks } = await import("../lib/browser-ai/shared-models/remote-tasks");
	// A small Web Locks: exclusive, FIFO, ifAvailable, abort, query.
	const held = new Map<string, string>();
	const waiting = new Map<string, Array<{ client: string; grant: () => void }>>();
	const grantNext = (name: string) => waiting.get(name)?.shift()?.grant();
	const locksFor = (client: string) => ({
		request: (name: string, o: { ifAvailable?: boolean; signal?: AbortSignal }, cb: (l: { name: string } | null) => unknown) =>
			new Promise<unknown>((resolve, reject) => {
				const run = () => {
					held.set(name, client);
					Promise.resolve(cb({ name })).then(
						(v) => {
							held.delete(name);
							grantNext(name);
							resolve(v);
						},
						(e) => {
							held.delete(name);
							grantNext(name);
							reject(e);
						},
					);
				};
				if (!held.has(name)) return run();
				if (o.ifAvailable) return void Promise.resolve(cb(null)).then(resolve, reject);
				const w = { client, grant: run };
				waiting.set(name, [...(waiting.get(name) ?? []), w]);
				o.signal?.addEventListener("abort", () => {
					waiting.set(name, (waiting.get(name) ?? []).filter((x) => x !== w));
					reject(new Error("aborted"));
				});
			}),
		query: async () => ({ held: [...held].map(([name, clientId]) => ({ name, clientId, mode: "exclusive" })), pending: [] }),
	});
	const channels = new Map<string, Set<{ onmessage: ((ev: { data: unknown }) => void) | null; closed: boolean }>>();
	const factory = () => (name: string) => {
		const ch = {
			onmessage: null as ((ev: { data: unknown }) => void) | null,
			closed: false,
			postMessage(msg: unknown) {
				const data = structuredClone(msg);
				for (const other of channels.get(name) ?? []) if (other !== ch && !other.closed) setTimeout(() => other.onmessage?.({ data }), 0);
			},
			close() {
				ch.closed = true;
				channels.get(name)?.delete(ch);
			},
		};
		channels.set(name, new Set([...(channels.get(name) ?? []), ch]));
		return ch;
	};
	let started = 0;
	registerSharedTask("translate", "wl-hang", (_p, ctx) => {
		started++;
		return new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("Stopped"))));
	});
	const a = new SharedModelsHost({ tabId: "WA", locks: locksFor("wa"), channels: factory() });
	const b = new SharedModelsHost({ tabId: "WB", locks: locksFor("wb"), channels: factory() });
	assert.equal(await a.start(), true);
	assert.equal(await b.start(), true);
	a.setHooks({ leaseForRemote: async () => ({ release: () => {} }), describe: () => "translation" });
	const key = modelKey({ family: "translate", variant: "opus-mt-en-es" });
	assert.ok(await a.claim(key, "translate", "opus-mt-en-es"));
	const call = b.call("WA", { key, family: "translate", variant: "opus-mt-en-es", task: "wl-hang", payload: null, priority: "interactive", reason: "Spanish captions" });
	for (let i = 0; i < 400 && started === 0; i++) await new Promise((r) => setTimeout(r, 5));
	const listed = listRemoteTasks().filter((t) => t.holder === "WA");
	assert.deepEqual(
		listed.map((t) => [t.from, t.family, t.label, t.reason]),
		[["WB", "translate", "translation", "Spanish captions"]],
	);
	listed[0].cancel();
	await assert.rejects(call, /Stopped/);
	assert.equal(listRemoteTasks().filter((t) => t.holder === "WA").length, 0, "listed only while it runs");
	a.stop();
	b.stop();
});

test("the list marks another tab's rows, numbers each tab's queue from 1, and the work list stays in this browser", async () => {
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const { LocalWorkList } = await import("../app/(workspace)/workspace/job-queue-panel");
	const { mergeBrowserWork } = await import("../lib/browser-ai/work-share");
	const items = mergeBrowserWork({
		self: "me",
		own: [workRow("gate:1", { label: "Exporting video" }), workRow("gate:2", { label: "Transcribing", status: "queued" })],
		peers: [
			{
				id: "B",
				title: "Holiday ad",
				rows: [
					{ key: "gate:5", label: "Generating image", detail: null, status: "running", jobId: null, pct: 30, cancellable: true, since: 1 },
					{ key: "gate:6", label: "Making captions", detail: null, status: "queued", jobId: null, pct: null, cancellable: true, since: 2 },
				],
			},
		],
	});
	const html = renderToStaticMarkup(
		createElement(
			IntlProvider,
			{ locale: "en", messages: englishMessages, timeZone: "UTC", children: createElement(LocalWorkList, { items }) },
		),
	);
	assert.equal((html.match(/data-work-tab="other"/g) ?? []).length, 2);
	assert.equal((html.match(/data-work-tab="this"/g) ?? []).length, 2);
	assert.equal((html.match(/In another tab · Holiday ad/g) ?? []).length, 2);
	assert.equal((html.match(/>#1</g) ?? []).length, 2, "each tab's queue starts at #1");
	assert.match(html, /title="Stop this \(in the other tab\)"/);
	assert.match(html, /30%/);

	const { readFileSync } = await import("node:fs");
	for (const p of ["lib/browser-ai/work-share.ts", "packages/actioneditor-editor/services/browser-work.ts", "lib/browser-ai/shared-models/remote-tasks.ts"]) {
		const code = readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		assert.doesNotMatch(code, /\bfetch\(|supabase|localStorage|sessionStorage|indexedDB/i, `${p}: tab to tab only, nothing kept`);
	}
	const host = readFileSync("lib/browser-ai/shared-models/host.ts", "utf8");
	assert.match(host, /around: \(req, from, fn\) =>\s*withRemoteTask\(/, "every task run for another tab is listed");
	const bar = readFileSync("packages/actioneditor-editor/services/browser-work.ts", "utf8");
	assert.match(bar, /new BroadcastChannel\(WORK_LIST_CHANNEL\)/);
	assert.match(bar, /__editorRealmRole === "session"/, "a hidden editor session shares nothing");
});
