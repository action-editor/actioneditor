/**
 * The AI accounts panel in the editor (packages/actioneditor-editor/editor/providers/): a model's
 * form state from its fields, the checks before submit, the request body, the wait between
 * status reads, the session's job rows, and the calls to the routes with a stand-in fetch.
 * Also that the panel is mounted where it is reached, is not offered to guests, and that every
 * message it asks for exists.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ProviderModelField } from "../lib/generators/types";
import {
	browseUrl,
	fetchBrowsePage,
	fetchEstimate,
	fetchJobStatus,
	fetchModels,
	fetchProviders,
	importProviderEntry,
	ProviderApiError,
	type ProviderJobStatus,
	startGeneration,
} from "../packages/actioneditor-editor/editor/providers/provider-api";
import {
	carryFormValues,
	fieldIssue,
	formatDuration,
	formInput,
	initialFormValues,
	isMediaField,
	JOB_POLL_BACKOFF,
	labelKey,
	listedModels,
	metaChips,
	pollDelayMs,
	previewIsVideo,
	providerGenerates,
	validateForm,
} from "../packages/actioneditor-editor/editor/providers/provider-form";
import {
	applyJobStatus,
	createJobPoller,
	MAX_KEPT_JOBS,
	type ProviderJob,
	parseStoredJobs,
	progressFraction,
	trimJobs,
	useProviderJobsStore,
} from "../packages/actioneditor-editor/editor/providers/provider-jobs";
import { useProviderPanelStore } from "../packages/actioneditor-editor/editor/providers/provider-panel-store";

const ROOT = path.join(import.meta.dirname, "..");
const PANEL_DIR = "packages/actioneditor-editor/editor/providers";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const FIELDS: ProviderModelField[] = [
	{ key: "prompt", label: "Prompt", type: "textarea", required: true, min: 3, max: 20 },
	{ key: "aspect_ratio", label: "Aspect ratio", type: "select", required: true, options: [{ value: "16:9", label: "Wide" }, { value: "9:16", label: "Tall" }] },
	{ key: "quality", label: "Quality", type: "select", options: [{ value: "hd", label: "HD" }], default: "hd" },
	{ key: "duration", label: "Seconds", type: "number", min: 1, max: 15, default: 5 },
	{ key: "seed", label: "Seed", type: "number" },
	{ key: "loop", label: "Loop", type: "boolean", default: true },
	{ key: "image_url", label: "Image", type: "image" },
	{ key: "avatar_id", label: "Avatar", type: "browse", browseKind: "avatars", required: true },
	{ key: "title", label: "Title", type: "text", default: "Untitled" },
];

// ── The form ─────────────────────────────────────────────────────────────────

test("a form opens on each field's default, and on nothing where a person must choose", () => {
	assert.deepEqual(initialFormValues(FIELDS), {
		prompt: "",
		// A required list with no default shows its first entry, as the select does.
		aspect_ratio: "16:9",
		quality: "hd",
		duration: 5,
		seed: null,
		loop: true,
		image_url: "",
		avatar_id: "",
		title: "Untitled",
	});
	// A default the list does not hold is not used.
	assert.equal(initialFormValues([{ key: "q", label: "Q", type: "select", options: [{ value: "a", label: "A" }], default: "zzz" }]).q, "");
	assert.equal(initialFormValues([{ key: "n", label: "N", type: "number", default: "7" }]).n, 7);
	assert.equal(initialFormValues([{ key: "b", label: "B", type: "boolean" }]).b, false);
});

test("the checks before submit: required, numbers and their range, list values, text lengths", () => {
	const values = initialFormValues(FIELDS);
	assert.deepEqual(validateForm(FIELDS, values), { prompt: { code: "required" }, avatar_id: { code: "required" } });

	const field = (key: string) => FIELDS.find((f) => f.key === key) as ProviderModelField;
	assert.deepEqual(fieldIssue(field("prompt"), "hi"), { code: "min", min: 3 });
	assert.deepEqual(fieldIssue(field("prompt"), "x".repeat(21)), { code: "max", max: 20 });
	assert.equal(fieldIssue(field("prompt"), "  a cat  "), null);
	assert.deepEqual(fieldIssue(field("prompt"), "   "), { code: "required" });
	assert.deepEqual(fieldIssue(field("duration"), 0), { code: "min", min: 1 });
	assert.deepEqual(fieldIssue(field("duration"), 16), { code: "max", max: 15 });
	assert.deepEqual(fieldIssue(field("duration"), "abc"), { code: "number" });
	assert.equal(fieldIssue(field("duration"), "7"), null);
	assert.equal(fieldIssue(field("seed"), null), null);
	assert.deepEqual(fieldIssue(field("aspect_ratio"), "4:3"), { code: "option" });
	assert.equal(fieldIssue(field("loop"), false), null);
	assert.equal(fieldIssue(field("image_url"), ""), null);

	assert.deepEqual(validateForm(FIELDS, { ...values, prompt: "a cat", avatar_id: "av_1" }), {});
});

test("the request body: text trimmed, numbers as numbers, empty optional fields left out, unknown keys dropped", () => {
	const input = formInput(FIELDS, {
		...initialFormValues(FIELDS),
		prompt: "  a cat  ",
		duration: "8",
		avatar_id: "av_1",
		image_url: "https://files.example/cat.png",
		stray: "never sent",
	});
	assert.deepEqual(input, {
		prompt: "a cat",
		aspect_ratio: "16:9",
		quality: "hd",
		duration: 8,
		loop: true,
		image_url: "https://files.example/cat.png",
		avatar_id: "av_1",
		title: "Untitled",
	});
	assert.ok(!("seed" in input), "an empty optional number is not sent");
});

test("changing the model keeps what was typed where the next model has the same field", () => {
	const next: ProviderModelField[] = [
		{ key: "prompt", label: "Prompt", type: "textarea", required: true },
		{ key: "aspect_ratio", label: "Aspect ratio", type: "select", options: [{ value: "1:1", label: "Square" }, { value: "9:16", label: "Tall" }], default: "1:1" },
		{ key: "duration", label: "Seconds", type: "select", options: [{ value: "5", label: "5" }] },
		{ key: "avatar_id", label: "Voice", type: "browse", browseKind: "voices" },
		{ key: "image_url", label: "Image", type: "image" },
	];
	const prev = { ...initialFormValues(FIELDS), prompt: "a cat", aspect_ratio: "9:16", duration: 8, avatar_id: "av_1", image_url: "https://files.example/cat.png" };
	assert.deepEqual(carryFormValues(FIELDS, prev, next), {
		prompt: "a cat",
		aspect_ratio: "9:16",
		// A number does not become a list value, and an avatar is not a voice.
		duration: "",
		avatar_id: "",
		image_url: "https://files.example/cat.png",
	});
	// A list value the next model does not offer falls back to its default.
	assert.equal(carryFormValues(FIELDS, { ...prev, aspect_ratio: "16:9" }, next).aspect_ratio, "1:1");
});

test("media fields are the ones filled from the library", () => {
	assert.deepEqual(
		(["text", "textarea", "select", "number", "boolean", "image", "audio", "video", "browse"] as const).filter((type) => isMediaField({ type })),
		["image", "audio", "video"],
	);
});

// ── Status reads ─────────────────────────────────────────────────────────────

test("the wait between status reads grows to a ceiling, and faster after reads that failed", () => {
	const waits = Array.from({ length: 12 }, (_, attempt) => pollDelayMs(attempt));
	assert.equal(waits[0], JOB_POLL_BACKOFF.baseMs);
	for (let i = 1; i < waits.length; i++) assert.ok(waits[i] >= waits[i - 1], `wait ${i} is not shorter than the one before`);
	assert.equal(waits.at(-1), JOB_POLL_BACKOFF.maxMs);
	assert.ok(waits[1] > waits[0]);
	assert.ok(pollDelayMs(1, 2) > pollDelayMs(1, 0));
	assert.equal(pollDelayMs(50, 50), JOB_POLL_BACKOFF.maxMs);
	// Nonsense in is the first wait out.
	assert.equal(pollDelayMs(-4, -1), JOB_POLL_BACKOFF.baseMs);
	assert.equal(pollDelayMs(0, 0, { baseMs: 100, maxMs: 400, factor: 2 }), 100);
	assert.equal(pollDelayMs(1, 0, { baseMs: 100, maxMs: 400, factor: 2 }), 200);
	assert.equal(pollDelayMs(5, 0, { baseMs: 100, maxMs: 400, factor: 2 }), 400);
});

const JOB: ProviderJob = {
	jobId: "job_1",
	provider: "acme",
	providerLabel: "Acme",
	model: "m1",
	modelLabel: "Model one",
	output: "video",
	trainingExcluded: true,
	startedAt: 1_000,
	status: "running",
};
const FILE = { mediaId: "lib_1", url: "https://files.example/out.mp4", name: "out.mp4", mediaType: "video" as const, mime: "video/mp4" };

test("a job row follows its status reads and never goes back to running", () => {
	assert.equal(progressFraction(0.4), 0.4);
	assert.equal(progressFraction(40), 0.4);
	assert.equal(progressFraction(250), 1);
	assert.equal(progressFraction(-1), undefined);
	assert.equal(progressFraction(undefined), undefined);

	const half = applyJobStatus(JOB, { status: "running", progress: 50 });
	assert.equal(half.progress, 0.5);
	// A read with no progress keeps the row as it is.
	assert.equal(applyJobStatus(half, { status: "running" }), half);

	const done = applyJobStatus(half, { status: "done", files: [FILE] });
	assert.equal(done.status, "done");
	assert.deepEqual(done.files, [FILE]);
	assert.ok(!("progress" in done));
	assert.equal(applyJobStatus(done, { status: "running", progress: 0.1 }), done);
	assert.equal(applyJobStatus(done, { status: "error", error: "late" }), done);

	const failed = applyJobStatus(JOB, { status: "error", error: "The vendor refused it." });
	assert.equal(failed.status, "error");
	assert.equal(failed.error, "The vendor refused it.");
});

test("rows read back from the session: malformed ones dropped, running ones always kept", () => {
	assert.deepEqual(parseStoredJobs(null), []);
	assert.deepEqual(parseStoredJobs("not json"), []);
	assert.deepEqual(parseStoredJobs('{"jobId":"x"}'), []);
	const stored = JSON.stringify([
		JOB,
		{ ...JOB },
		{ jobId: "", provider: "acme" },
		{ jobId: "job_2", provider: "acme", status: "done", startedAt: 2_000, files: [FILE, { url: 4 }], output: "nonsense" },
		"junk",
	]);
	const jobs = parseStoredJobs(stored);
	assert.deepEqual(jobs.map((j) => j.jobId), ["job_2", "job_1"]);
	assert.equal(jobs[0].output, "video");
	assert.deepEqual(jobs[0].files, [FILE]);
	assert.equal(jobs[0].trainingExcluded, true, "a row that does not say is treated as excluded");

	const many: ProviderJob[] = Array.from({ length: MAX_KEPT_JOBS + 10 }, (_, i) => ({ ...JOB, jobId: `done_${i}`, status: "done", startedAt: 10_000 + i }));
	const old: ProviderJob = { ...JOB, jobId: "old_running", startedAt: 1 };
	const kept = trimJobs([...many, old]);
	assert.equal(kept.length, MAX_KEPT_JOBS + 1);
	assert.ok(kept.some((j) => j.jobId === "old_running"), "a running job is never dropped for being old");
	assert.equal(kept[0].jobId, `done_${MAX_KEPT_JOBS + 9}`);
});

test("the session store adds a job once, applies reads and forgets a dismissed row", () => {
	const store = useProviderJobsStore;
	for (const job of store.getState().jobs) store.getState().dismiss(job.jobId);
	const { status: _s, startedAt: _a, ...fresh } = JOB;
	store.getState().add(fresh);
	store.getState().add(fresh);
	assert.equal(store.getState().jobs.length, 1);
	assert.equal(store.getState().jobs[0].status, "running");
	store.getState().apply("job_1", { status: "done", files: [FILE] });
	assert.equal(store.getState().jobs[0].status, "done");
	store.getState().apply("nobody", { status: "done" });
	store.getState().dismiss("job_1");
	assert.deepEqual(store.getState().jobs, []);
});

/** Timers the test fires by hand, in the order they were set. */
function fakeTimers() {
	const pending: { fn: () => void; ms: number; handle: number }[] = [];
	const waits: number[] = [];
	let next = 1;
	return {
		waits,
		pending,
		setTimer: (fn: () => void, ms: number) => {
			const handle = next++;
			pending.push({ fn, ms, handle });
			waits.push(ms);
			return handle;
		},
		clearTimer: (handle: unknown) => {
			const index = pending.findIndex((p) => p.handle === handle);
			if (index >= 0) pending.splice(index, 1);
		},
		async fire() {
			const due = pending.shift();
			if (!due) return false;
			due.fn();
			// Let the read's promise and what follows it run.
			for (let i = 0; i < 5; i++) await Promise.resolve();
			return true;
		},
	};
}

test("the poller reads each running job until it settles, waiting longer each time", async () => {
	const timers = fakeTimers();
	const answers: ProviderJobStatus[] = [{ status: "running", progress: 0.2 }, { status: "running", progress: 0.6 }, { status: "done", files: [FILE] }];
	const applied: ProviderJobStatus[] = [];
	const settled: string[] = [];
	let running = ["job_1"];
	const poller = createJobPoller({
		runningJobIds: () => running,
		read: async () => answers.shift() as ProviderJobStatus,
		apply: (_id, status) => {
			applied.push(status);
			if (status.status !== "running") running = [];
		},
		onSettled: (id) => settled.push(id),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
	});
	poller.sync();
	poller.sync();
	assert.equal(timers.pending.length, 1, "one timer per job however often it is synced");
	assert.ok(timers.waits[0] <= 1_000, "a reopened panel reads at once");
	while (await timers.fire()) {
		/* until nothing is waiting */
	}
	assert.deepEqual(applied.map((s) => s.status), ["running", "running", "done"]);
	assert.deepEqual(settled, ["job_1"]);
	assert.deepEqual(timers.waits.slice(1), [pollDelayMs(1), pollDelayMs(2)]);
	assert.equal(timers.pending.length, 0, "nothing is read after the job settled");
});

test("the poller keeps trying through a server that is down, gives up on a job the server refuses, and stops when told", async () => {
	// A network failure and a 500 are waited out.
	{
		const timers = fakeTimers();
		const errors: unknown[] = [new ProviderApiError(0, "network", "offline"), new ProviderApiError(500, null, "down")];
		const applied: ProviderJobStatus[] = [];
		const poller = createJobPoller({
			runningJobIds: () => (applied.some((s) => s.status === "done") ? [] : ["job_1"]),
			read: async () => {
				const err = errors.shift();
				if (err) throw err;
				return { status: "done", files: [] };
			},
			apply: (_id, status) => applied.push(status),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});
		poller.sync();
		while (await timers.fire()) {
			/* until nothing is waiting */
		}
		assert.deepEqual(applied.map((s) => s.status), ["done"]);
		assert.ok(timers.waits[2] > timers.waits[1], "each failure pushes the next read further out");
	}
	// Three refusals in a row (the job is not this person's, or is gone) fail the row.
	{
		const timers = fakeTimers();
		const applied: ProviderJobStatus[] = [];
		const settled: string[] = [];
		let reads = 0;
		const poller = createJobPoller({
			runningJobIds: () => ["job_1"],
			read: async () => {
				reads++;
				throw new ProviderApiError(404, "not_found", "No such job.");
			},
			apply: (_id, status) => applied.push(status),
			onSettled: (id) => settled.push(id),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});
		poller.sync();
		while (await timers.fire()) {
			/* until nothing is waiting */
		}
		assert.equal(reads, 3);
		assert.deepEqual(applied, [{ status: "error", error: "No such job." }]);
		assert.deepEqual(settled, ["job_1"]);
	}
	// Signed out: the row stays as it is and nothing more is read.
	{
		const timers = fakeTimers();
		const applied: ProviderJobStatus[] = [];
		const poller = createJobPoller({
			runningJobIds: () => ["job_1"],
			read: async () => {
				throw new ProviderApiError(401, null, "Sign in.");
			},
			apply: (_id, status) => applied.push(status),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});
		poller.sync();
		while (await timers.fire()) {
			/* until nothing is waiting */
		}
		assert.deepEqual(applied, []);
	}
	// A closed panel ends every wait; the job ids stay in the store for the next one.
	{
		const timers = fakeTimers();
		const poller = createJobPoller({
			runningJobIds: () => ["job_1", "job_2"],
			read: async () => ({ status: "running" }),
			apply: () => {},
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});
		poller.sync();
		assert.equal(timers.pending.length, 2);
		poller.stop();
		assert.equal(timers.pending.length, 0);
		poller.sync();
		assert.equal(timers.pending.length, 0);
	}
});

// ── The routes, with a stand-in fetch ────────────────────────────────────────

type Call = { url: string; init?: RequestInit };
function fakeFetch(answer: (call: Call) => { status?: number; body: unknown }) {
	const calls: Call[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		const call = { url, init };
		calls.push(call);
		const { status = 200, body } = answer(call);
		return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	};
	return { calls, fetchImpl };
}

const DESCRIPTOR = {
	capabilities: ["video.generate", "account.browse"],
	credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
	keysUrl: "https://vendor.example/keys",
	credentialScope: "user",
	outputPolicy: { trainingExcluded: true, reason: "Third-party output.", aiDisclosure: true },
	browse: [{ kind: "avatars", label: "Avatars", media: "image", importable: false, pickable: true, searchable: true }],
};

test("the provider list keeps only entries the panel can draw", async () => {
	const { calls, fetchImpl } = fakeFetch(() => ({
		body: {
			providers: [
				{ id: "acme", label: "Acme", summary: "", descriptor: DESCRIPTOR, connection: null },
				{ id: "broken", label: "Broken" },
				null,
			],
		},
	}));
	const list = await fetchProviders(fetchImpl);
	assert.deepEqual(list.map((p) => p.id), ["acme"]);
	assert.equal(calls[0].url, "/api/user/provider-credentials");
	assert.equal(calls[0].init?.credentials, "same-origin");
	assert.equal(calls[0].init?.cache, "no-store");
	assert.equal(providerGenerates(list[0].descriptor), true);
	assert.equal(providerGenerates({ capabilities: ["account.browse"] }), false);
});

test("a browse page is asked for with its kind, folder, search and cursor, and a refusal carries the server's code", async () => {
	assert.equal(browseUrl("acme", { kind: "avatars" }), "/api/providers/acme/browse?kind=avatars");
	assert.equal(
		browseUrl("ac me", { kind: "files", cursor: "c/2", parentId: "f 1", q: "  cat  ", limit: 24 }),
		"/api/providers/ac%20me/browse?kind=files&cursor=c%2F2&parentId=f+1&q=cat&limit=24",
	);
	assert.equal(browseUrl("acme", { kind: "avatars", q: "   " }), "/api/providers/acme/browse?kind=avatars");

	const ok = fakeFetch(() => ({ body: { items: [{ id: "a1", kind: "avatars", name: "Ana" }, { name: "no id" }], nextCursor: "c2" } }));
	const page = await fetchBrowsePage("acme", { kind: "avatars" }, { fetchImpl: ok.fetchImpl });
	assert.deepEqual(page, { items: [{ id: "a1", kind: "avatars", name: "Ana" }], nextCursor: "c2" });
	const last = await fetchBrowsePage("acme", { kind: "avatars" }, { fetchImpl: fakeFetch(() => ({ body: { items: [] } })).fetchImpl });
	assert.ok(!("nextCursor" in last));

	const refused = fakeFetch(() => ({ status: 409, body: { error: "Connect your Acme key first.", code: "not_connected" } }));
	await assert.rejects(fetchBrowsePage("acme", { kind: "avatars" }, { fetchImpl: refused.fetchImpl }), (err: unknown) => {
		assert.ok(err instanceof ProviderApiError);
		assert.equal(err.status, 409);
		assert.equal(err.code, "not_connected");
		assert.equal(err.notConnected, true);
		assert.equal(err.message, "Connect your Acme key first.");
		return true;
	});
	const signedOut = fakeFetch(() => ({ status: 401, body: "not json" }));
	await assert.rejects(fetchModels("acme", { fetchImpl: signedOut.fetchImpl }), (err: unknown) => {
		assert.ok(err instanceof ProviderApiError && err.signedOut && !err.notConnected);
		assert.match(err.message, /401/);
		return true;
	});
	const offline = async () => {
		throw new TypeError("Failed to fetch");
	};
	await assert.rejects(fetchModels("acme", { fetchImpl: offline }), (err: unknown) => err instanceof ProviderApiError && err.code === "network" && err.status === 0);
});

test("import, estimate, start and status send and read the shapes the routes use", async () => {
	const imported = fakeFetch(() => ({ body: { ok: true, file: FILE, alreadyImported: true } }));
	assert.deepEqual(await importProviderEntry("acme", { kind: "videos", id: "v1" }, imported.fetchImpl), { file: FILE, alreadyImported: true });
	assert.equal(imported.calls[0].url, "/api/providers/acme/import");
	assert.equal(imported.calls[0].init?.method, "POST");
	assert.deepEqual(JSON.parse(String(imported.calls[0].init?.body)), { kind: "videos", id: "v1" });

	// A result that says ok: false is a refusal whatever its status.
	const full = fakeFetch(() => ({ body: { ok: false, code: "storage_full", message: "Your storage is full." } }));
	await assert.rejects(importProviderEntry("acme", { kind: "videos", id: "v1" }, full.fetchImpl), (err: unknown) => {
		assert.ok(err instanceof ProviderApiError);
		assert.equal(err.code, "storage_full");
		assert.equal(err.message, "Your storage is full.");
		return true;
	});

	const priced = fakeFetch(() => ({ body: { estimate: { amount: 12.5, unit: "credits" } } }));
	assert.deepEqual(await fetchEstimate("acme", { model: "m1", input: { prompt: "a cat" } }, priced.fetchImpl), { amount: 12.5, unit: "credits" });
	assert.equal(priced.calls[0].url, "/api/providers/acme/generate?estimate=1");
	assert.equal(await fetchEstimate("acme", { model: "m1", input: {} }, fakeFetch(() => ({ body: { estimate: null } })).fetchImpl), null);
	assert.equal(await fetchEstimate("acme", { model: "m1", input: {} }, fakeFetch(() => ({ body: {} })).fetchImpl), null);

	const started = fakeFetch(() => ({ body: { ok: true, jobId: "job_9", requestId: "r", status: "running" } }));
	assert.deepEqual(await startGeneration("acme", { model: "m1", input: { prompt: "a cat" }, idempotencyKey: "k1" }, started.fetchImpl), { jobId: "job_9" });
	assert.equal(started.calls[0].url, "/api/providers/acme/generate");
	assert.deepEqual(JSON.parse(String(started.calls[0].init?.body)), { model: "m1", input: { prompt: "a cat" }, idempotencyKey: "k1" });
	const refused = fakeFetch(() => ({ status: 400, body: { error: "The prompt is too long.", code: "invalid_request" } }));
	await assert.rejects(startGeneration("acme", { model: "m1", input: {} }, refused.fetchImpl), /The prompt is too long\./);
	await assert.rejects(startGeneration("acme", { model: "m1", input: {} }, fakeFetch(() => ({ body: {} })).fetchImpl), ProviderApiError);

	const status = fakeFetch(() => ({ body: { status: "done", progress: 100, files: [FILE, { name: "no url" }] } }));
	assert.deepEqual(await fetchJobStatus("job 9", status.fetchImpl), { status: "done", progress: 100, files: [FILE] });
	assert.equal(status.calls[0].url, "/api/providers/jobs/job%209");
	assert.deepEqual(await fetchJobStatus("j", fakeFetch(() => ({ body: { status: "odd" } })).fetchImpl), { status: "running" });
	assert.deepEqual(await fetchJobStatus("j", fakeFetch(() => ({ body: { status: "error", error: "Refused." } })).fetchImpl), { status: "error", error: "Refused." });
});

// ── Words and tiles ──────────────────────────────────────────────────────────

test("small text helpers: label keys, lengths, chips, model lists, previews", () => {
	assert.equal(labelKey("aspect_ratio"), "aspectratio");
	assert.equal(labelKey("aspectRatio"), "aspectratio");
	assert.equal(labelKey("aspect-ratio"), "aspectratio");
	assert.equal(labelKey("__"), "");

	assert.equal(formatDuration(75), "1:15");
	assert.equal(formatDuration(3725), "1:02:05");
	assert.equal(formatDuration(4.4), "0:04");
	assert.equal(formatDuration(0), "");
	assert.equal(formatDuration(undefined), "");

	assert.deepEqual(metaChips({ gender: "female", premium: true, hidden: false, language: "English", n: 3, long: "x".repeat(40), extra: "dropped" }), ["female", "premium", "English", "3"]);
	assert.deepEqual(metaChips(undefined), []);

	const models = listedModels([
		{ id: "a", label: "A", output: "image", fields: [] },
		{ id: "a", label: "A again", output: "image", fields: [] },
		{ id: "", label: "No id", output: "image", fields: [] },
		{ id: "b", label: "B", output: "video" } as never,
	]);
	assert.deepEqual(models.map((m) => m.id), ["a", "b"]);
	assert.deepEqual(models[1].fields, []);
	assert.deepEqual(listedModels(undefined), []);

	assert.equal(previewIsVideo({ previewUrl: "https://v.example/p" }, "video"), true);
	assert.equal(previewIsVideo({ previewUrl: "https://v.example/p.mp4?sig=1" }, "image"), true);
	assert.equal(previewIsVideo({ previewUrl: "https://v.example/p.jpg" }, "image"), false);
	assert.equal(previewIsVideo({ previewUrl: "https://v.example/p.mp3" }, "audio"), false);
	assert.equal(previewIsVideo({}, "video"), false);
});

// ── Where it is, and its words ───────────────────────────────────────────────

test("the panel store opens on an account and counts asks for the Keys window", () => {
	const store = useProviderPanelStore;
	assert.equal(store.getState().isOpen, false);
	store.getState().open("acme");
	assert.deepEqual([store.getState().isOpen, store.getState().providerId], [true, "acme"]);
	store.getState().open();
	assert.equal(store.getState().providerId, null);
	store.getState().close();
	assert.equal(store.getState().isOpen, false);
	const before = store.getState().keysAsk;
	store.getState().askForKeys();
	assert.equal(store.getState().keysAsk, before + 1);
});

test("the panel is a tab of the Generate window, opens from the Keys window, and is not offered to guests", () => {
	const hub = read("packages/actioneditor-editor/editor/GenerateHubPanel.tsx");
	assert.match(hub, /<ProviderAccountsPanel/);
	assert.match(hub, /!getEditorHost\(\)\.libraries\.account \? \[\] : \[\{ id: "accounts"/);
	assert.match(hub, /askForKeys\(\)/);
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(toolbar, /onBrowseAiAccount=\{/);
	assert.match(toolbar, /useProviderPanelStore\.getState\(\)\.open\(providerId\)/);
	assert.match(toolbar, /initialTab=\{accessTab\}/);
	const panel = read(`${PANEL_DIR}/ProviderAccountsPanel.tsx`);
	// A guest gets the sign-up card and nothing is loaded for them.
	assert.match(panel, /<GuestSignupCard/);
	assert.match(panel, /if \(guest \|\| !getEditorHost\(\)\.libraries\.account\) return;\n\t\tlet alive = true;/);
	// Added media goes on through the add the Sources rows use, not a second one.
	assert.match(read(`${PANEL_DIR}/provider-ui.tsx`), /addSourceWithToast\(ref\)/);
});

test("nothing in the panel names a vendor, and a vendor's short-lived addresses are never stored", () => {
	for (const file of readdirSync(path.join(ROOT, PANEL_DIR))) {
		const source = read(`${PANEL_DIR}/${file}`).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		assert.doesNotMatch(source, /heygen|higgsfield/i, `${file} has no vendor's name in its code`);
		assert.doesNotMatch(source, /localStorage/, `${file} keeps nothing in localStorage`);
	}
	const jobs = read(`${PANEL_DIR}/provider-jobs.ts`);
	assert.doesNotMatch(jobs.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""), /thumbnailUrl|previewUrl|mediaUrl/);
});

test("every message the panel asks for is in the English file", () => {
	const messages = JSON.parse(read("lib/i18n/messages/en/providerPanel.json")) as Record<string, unknown>;
	const has = (key: string) => {
		let node: unknown = messages;
		for (const part of key.split(".")) node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
		return typeof node === "string";
	};
	const asked = new Set<string>();
	for (const file of readdirSync(path.join(ROOT, PANEL_DIR)).filter((f) => f.endsWith(".tsx"))) {
		const source = read(`${PANEL_DIR}/${file}`);
		if (!source.includes('useTranslations("providerPanel")')) continue;
		// t("a.b"), t(cond ? "a" : "b"), and the keys inside a nested condition.
		for (const call of source.matchAll(/\bt\(\s*([^`][^)]*?)(?:,\s*\{|\))/g)) {
			// A key opens the call or follows ? or : (a string after === is a state, not a key).
			for (const key of call[1].matchAll(/(?:^|[?:]\s*)"([A-Za-z][\w.]*)"/g)) asked.add(key[1]);
		}
	}
	assert.ok(asked.size > 60, `the keys were read from the components (${asked.size})`);
	const missing = [...asked].filter((key) => !has(key));
	assert.deepEqual(missing, []);
	for (const output of ["image", "video", "audio"]) assert.ok(has(`output.${output}`));
	assert.ok(has("tab"), "the Generate window's tab has its name");
	// The lines the owner asked for: whose account it runs on, and the training rule on results.
	assert.match(String((messages.form as Record<string, string>).ownAccount), /your own \{provider\} account/);
	assert.equal((messages.jobs as Record<string, string>).madeWithNoTraining, "Made with {provider}: cannot be used to train models.");
});
