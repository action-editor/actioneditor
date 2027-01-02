/**
 * A cloned voice in a HighLevel workflow whose job is on a Hugging Face Space. That machine has no graphics card, so
 * its page has the voice said on our studio Space, on Hugging Face's cards, with the minutes of the account the Space
 * belongs to (packages/actioneditor-editor/services/studio-voice.ts). When they run out, a paid run goes on with the
 * next of this site's accounts, and an agency's own run ends with the reason.
 *
 * The page's tool, the route and the accounts' code run as they are. The studio, the storage and the tables are played.
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { test } from "node:test";
import { houseScope } from "../integrations/highlevel-workflows/backend-store";
import { houseCard, houseTarget, MINUTES_OUT_MS } from "../integrations/highlevel-workflows/house";
import type { HouseRow } from "../integrations/highlevel-workflows/paid";
import { BOX_PAGE_COOKIE, signBoxPageNote } from "../lib/auth/box-session";
import { HF_STUDIO_ORIGIN, HF_STUDIO_RUNTIME_URL } from "../lib/compute/hf-studio";
import { seal } from "../lib/credentials/seal";
import { workflowMachineArgs, workflowMachineId, workflowPoolId, workflowSaveArgs } from "../lib/fleet/workflow-stamp";
import { SESSION_COOKIE, signSessionCookie } from "../lib/ghl/sso";
import { accountRef, parseAccountRef } from "../lib/site/paid-accounts";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";

Object.assign(process.env, {
	GHL_SHARED_SECRET: "shared-secret-for-tests",
	GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests",
	WORKER_TOKEN_SECRET: "worker-secret-for-tests",
	CREDENTIALS_KEY: "credentials-key-for-tests",
	PUBLIC_APP_URL: "https://video.example.com",
	PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL,
	SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests",
});

type Row = Record<string, unknown>;
const NOW = Date.now();
const BOB = "22222222-2222-4222-8222-222222222222";
const CLONE = "clone:0b9b1a2e-0000-4000-8000-000000000000";

/** This site's own Hugging Face accounts by their names, and the Space of an agency's. */
const [FIRST, SECOND, THIRD] = ["huggingface", "huggingface:bbbbbbbbbb", "huggingface:cccccccccc"];
const spaceOf = (ref: string) => houseTarget(parseAccountRef(ref) as Pick<HouseRow, "provider" | "keyId">);
const AGENCY = workflowMachineId("company", "co1");

const row = (scope: string, keyId: string, machine: string, token: string, details: Row): Row => ({
	company_id: scope, location_id: null, key_id: keyId, key_name: keyId || null, provider: "huggingface", status: "ok", created_at: new Date(NOW - 1e9).toISOString(), updated_at: new Date(NOW - 1e9).toISOString(),
	secret_sealed: seal("ghl-workflow-backends", `company:${scope === "house" ? houseScope(keyId).id : scope}:huggingface`, token), details: { machine, ...details },
});
/** One of this site's accounts. Its sign-in at Hugging Face is its name here. */
const account = (ref: string, details: Row = {}) => row("house", parseAccountRef(ref)?.keyId ?? "", spaceOf(ref), ref, details);
const agency = () => row("co1", "", AGENCY, "agency", {});

/** A page on the machine `on`, opened for Bob. */
const pageOn = (on: string) => ({ headers: { cookie: `${SESSION_COOKIE}=${signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: 3600 })}; ${BOX_PAGE_COOKIE}=${signBoxPageNote({ userId: BOB, instanceId: on })}` } });

/** The stamp of a job of Bob's for these machines, as this server signs it. */
const stampFor = (target: string): Row => {
	const args = workflowMachineArgs(target, BOB);
	assert.ok(args, "the server has a secret to sign with");
	return args;
};

/** A sound of so many seconds, as the studio makes it: 24 kHz, one channel, 16 bit. */
const sound = (seconds: number) => new Uint8Array(44 + seconds * 24_000 * 2);

/** What the studio was asked by whom (`who`: the sign-in), and what became of the page's uploads. */
interface Seen {
	calls: Array<{ fn: string; who: string; data: unknown[] }>;
	uploads: Array<{ path: string; bytes: number; type: string | null }>;
	removed: string[];
	said: string[];
	/** The files of the job itself, as they were saved: how many bytes. */
	saved: number[];
}

/**
 * This site with these accounts, seen from a page on the machine `on`. `minutes`: for how many cloned voices each
 * account's graphics-card minutes last. The recording is 20 seconds long, and the studio makes 3 seconds of speech.
 * `lost`: the line to the studio breaks while the card speaks.
 */
function world(accounts: Row[], on: string, minutes: Record<string, number>, lost = false) {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const db = fakeTables({ ghl_workflow_backends: accounts });
	const seen: Seen = { calls: [], uploads: [], removed: [], said: [], saved: [] };
	/** The answers to read, by session. A job goes: got ready, made on a card, done. One is open at a time. */
	const answers = new Map<string, unknown>();
	let step = 0;
	const studio = (fn: string, who: string): Row => {
		const job = { job: "voice_job", done: false, paused: false, files: [] as string[] };
		if (fn === "start") {
			step = 0;
			return { ...job, status: "Started." };
		}
		if (fn === "stop") return { ...job, done: true, stopped: true, status: "Stopped." };
		if (step === 1 && !(minutes[who] > 0)) return { ...job, paused: true, status: "No minutes left." };
		if (step === 1) minutes[who]--;
		step++;
		return { ...job, done: step > 2, status: `Step ${step}`, files: step > 1 ? [`${HF_STUDIO_ORIGIN}/gradio_api/file=/tmp/voice_job_voice.wav`] : [] };
	};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(typeof input === "string" && input.startsWith("/") ? `https://app.test${input}` : input, init);
		const url = new URL(request.url);
		const at = `${url.origin}${url.pathname}`;
		if (url.origin === "https://app.test" && url.pathname === "/api/compute/huggingface/studio") {
			const { POST } = await import("../app/api/compute/huggingface/studio/route");
			const { status, json } = await callRoute(POST, url.pathname, { ...pageOn(on), method: "POST", body: await request.json() });
			if (json.error) seen.said.push(`${status}: ${json.error}`);
			return Response.json(json, { status });
		}
		if (at === `https://app.test/api/cloned-voices/${CLONE.slice(6)}`) return Response.json({ voice: { referenceAudioUrl: "https://voices.test/ana.wav", exaggeration: 0.7 } });
		// Where the job's file goes, as the stamp for it says.
		if (at === "https://app.test/api/editor/shotstack/presigned-upload") return Response.json({ target: "put", upload_url: "https://bucket.test/voice", upload_method: "PUT", upload_headers: {}, upload_ref: "ref", render_id: "r1" });
		if (at === "https://app.test/api/editor/shotstack/confirm-upload") return Response.json({ file_url: "https://bucket.test/voice" });
		if (at === "https://bucket.test/voice") {
			seen.saved.push((await request.arrayBuffer()).byteLength);
			return new Response(null, { status: 200 });
		}
		if (at === "https://voices.test/ana.wav") return new Response(sound(20), { headers: { "content-type": "audio/wav" } });
		if (at === HF_STUDIO_RUNTIME_URL) return Response.json({ stage: "RUNNING" });
		if (url.origin === HF_STUDIO_ORIGIN) {
			if (url.pathname === "/config") return Response.json({ app_id: 1, dependencies: ["start", "step", "stop"].map((api_name, id) => ({ id, api_name })) });
			if (url.pathname === "/gradio_api/app_id") return Response.json({ app_id: 1 });
			if (url.pathname === "/gradio_api/queue/join") {
				const { fn_index: index, data, session_hash: session } = (await request.json()) as { fn_index: number; data: unknown[]; session_hash: string };
				const [fn, who] = [["start", "step", "stop"][index], request.headers.get("authorization")?.replace("Bearer ", "") ?? ""];
				seen.calls.push({ fn, who, data });
				const answer = studio(fn, who);
				answers.set(session, lost && fn === "step" && step > 1 ? null : { msg: "process_completed", event_id: "e1", success: true, output: { data: [answer] } });
				return Response.json({ event_id: "e1" });
			}
			if (url.pathname === "/gradio_api/queue/data") {
				const answer = answers.get(url.searchParams.get("session_hash") as string);
				return answer ? new Response(`data: ${JSON.stringify(answer)}\n\n`) : new Response("Bad gateway", { status: 502 });
			}
			// The Space names a sound's type its own way.
			if (url.pathname.startsWith("/gradio_api/file=")) return new Response(sound(3), { headers: { "content-type": "audio/x-wav" } });
		}
		if (url.origin === TEST_SUPABASE_URL) {
			const [, path] = url.pathname.match(/^\/storage\/v1(\/object\/.+)$/) ?? [];
			if (!path) return fakeRest(db, request);
			const key = (from: string) => path.slice(from.length).split("/").slice(1).join("/");
			if (request.method === "POST" && path.startsWith("/object/upload/sign/")) return Response.json({ url: `${path}?token=t` });
			if (request.method === "PUT") {
				const bytes = (await request.arrayBuffer()).byteLength;
				seen.uploads.push({ path: key("/object/upload/sign/"), bytes, type: request.headers.get("content-type") });
				return Response.json({});
			}
			if (request.method === "POST" && path.startsWith("/object/sign/")) {
				const { paths } = (await request.json()) as { paths: string[] };
				return Response.json(paths.map((p) => ({ path: p, error: null, signedURL: `/object/sign/x/${p}?token=r` })));
			}
			if (request.method === "DELETE") {
				seen.removed.push(...((await request.json()) as { prefixes: string[] }).prefixes);
				return Response.json([]);
			}
		}
		throw new Error(`unexpected request to ${request.method} ${at}`);
	}) as typeof fetch;
	const details = (ref: string) => db.tables.ghl_workflow_backends.find((r) => r.company_id === "house" && accountRef("huggingface", String(r.key_id)) === ref)?.details as Row;
	return { db, seen, minutes, details };
}

/** What a browser gives a page to read a sound with: the sounds here are silence, so their length is enough. */
class Sounds {
	async decodeAudioData(bytes: ArrayBuffer) {
		const length = (bytes.byteLength - 44) / 2;
		return { length, sampleRate: 24_000, duration: length / 24_000, numberOfChannels: 1, getChannelData: () => new Float32Array(length) };
	}
	async close() {}
}

/** Runs this as a page does, which can read a sound. */
async function inPage<T>(run: () => Promise<T>): Promise<T> {
	const real = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.assign(globalThis, { AudioContext: Sounds, window: { AudioContext: Sounds } });
	try {
		return await run();
	} finally {
		// The clean-up is sent without waiting for its answer.
		await new Promise((done) => setTimeout(done, 20));
		if (real) Object.defineProperty(globalThis, "window", real);
		else delete (globalThis as Row).window;
	}
}

/** Has the text said in Bob's cloned voice, as the page of a job does that was stamped for `on`. */
async function speak(text: string, on: string) {
	const { generateTTS } = await import("../lib/editor/service-bridge");
	const { studioCloneSpeaker } = await import("../packages/actioneditor-editor/services/studio-voice");
	return inPage(() => generateTTS(text, { voiceId: CLONE, speakClone: studioCloneSpeaker(stampFor(on).__workflowMachine) }));
}

test("an agency's own Space: the voice is said on Hugging Face's cards with the agency's minutes, and the recording is deleted", async () => {
	const { seen } = world([account(FIRST), agency()], AGENCY, { agency: 1, [FIRST]: 9 });
	const long = "This is the first sentence of a longer text. ".repeat(8).trim();
	const { blob, duration } = await speak(long, AGENCY);
	assert.deepEqual([blob.type, blob.size, duration], ["audio/wav", sound(3).length, 3]);
	assert.deepEqual(seen.calls.map(({ fn, who }) => `${fn} ${who}`), ["start agency", "step agency", "step agency", "step agency"]);
	const [kind, params] = seen.calls[0].data as [string, { text: string[]; reference: string; exaggeration: number; seed: number }];
	assert.equal(kind, "voice");
	assert.equal(params.text.join(" "), long);
	assert.ok(params.text.length > 1 && params.text.every((piece) => piece.length <= 180), "in pieces the engine can say at once");
	assert.deepEqual([params.exaggeration, Number.isInteger(params.seed)], [0.7, true], "as lively as the voice was saved");
	// Its first 15 seconds go up, to a place of Bob's that is empty again when the job is over.
	assert.deepEqual(seen.uploads.map(({ bytes, type }) => [bytes, type]), [[sound(15).length, "audio/wav"]]);
	const [{ path }] = seen.uploads;
	assert.ok(path.startsWith(`hf-studio/${BOB}/`) && path.endsWith(".wav"), path);
	assert.equal(params.reference, `${TEST_SUPABASE_URL}/storage/v1/object/sign/x/${path}?token=r`);
	assert.deepEqual([seen.removed, seen.said], [[path], []]);
});

test("the step's own tool has a cloned voice made there for a workflow's Space alone, and saves the file where the workflow keeps its files", async () => {
	const { aiPreviewVoice } = await import("../packages/actioneditor-editor/services/mcp-editor-ops/presenter");
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const { withJobSave } = await import("../lib/storage/workflow-save-context");
	useEngineStore.setState({ initialized: true });
	const step = (stamps: Row) => {
		const args = { text: "Hello from the step.", voiceId: CLONE, ...stamps, ...workflowSaveArgs({ target: "huggingface", scope: "company", id: "co1", location: "loc1" }, BOB) };
		return inPage(() => withJobSave(args, () => aiPreviewVoice({} as never, args)));
	};
	const { seen } = world([agency()], AGENCY, { agency: 1 });
	const { samples } = await step(stampFor(AGENCY));
	assert.deepEqual(samples.map((s) => [s.voiceId, s.text, s.previewUrl, s.durationSec]), [[CLONE, "Hello from the step.", "https://bucket.test/voice", 3]]);
	assert.deepEqual([(seen.calls[0].data[1] as { text: string[] }).text, seen.saved], [["Hello from the step."], [sound(3).length]]);
	// A rented machine and a person's own page have the engine themselves: nothing goes to the studio.
	for (const stamps of [stampFor(workflowPoolId("clore", "editor", "company", "co1")), {}]) {
		const elsewhere = world([agency()], AGENCY, { agency: 1 }).seen;
		await assert.rejects(step(stamps), /^Error: The voice could not be made\./);
		assert.deepEqual([elsewhere.calls, elsewhere.uploads], [[], []]);
	}
	// What a workflow's log shows of a step that failed: the reason, without the voice's id.
	world([agency()], AGENCY, {});
	await assert.rejects(step(stampFor(AGENCY)), /^Error: The voice could not be made\. The Hugging Face account of these HighLevel workflows has no graphics-card minutes left for now\. They come back over the day; a PRO account has more\.$/);
});

test("the slides of a pipeline's run are spoken there too, and one that cannot be spoken fails its video instead of staying silent", async () => {
	const { narrateCatalogDeck } = await import("../lib/video-template/generate-video-template");
	const { DEFAULT_VIDEO_TEMPLATE_SETTINGS } = await import("../lib/video-template/types");
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { studioCloneSpeaker } = await import("../packages/actioneditor-editor/services/studio-voice");
	useEngineStore.setState({ initialized: true });
	const before = useProjectStore.getState();
	/** Speaks a deck of two slides, five seconds each: where the voice lies on the timeline then, in seconds. */
	const deck = async (voice: Parameters<typeof narrateCatalogDeck>[7]) => {
		const { project } = before;
		useProjectStore.setState({
			project: { ...project, timeline: { ...project.timeline, tracks: [] }, mediaLibrary: { ...project.mediaLibrary, items: [] } },
			// Only what reads a real file is played: these sounds are silence.
			importMedia: async (file) => {
				const now = useProjectStore.getState().project;
				const item = { id: `sound-${now.mediaLibrary.items.length + 1}`, name: file.name, type: "audio", blob: file, metadata: { duration: 3 } } as never;
				useProjectStore.setState({ project: { ...now, mediaLibrary: { ...now.mediaLibrary, items: [...now.mediaLibrary.items, item] } } });
				return { success: true, actionId: (item as { id: string }).id };
			},
		});
		const slides = ["The first slide.", "The second slide."].map((narration) => ({ kind: "content" as const, heading: "", body: "", narration }));
		await inPage(() => narrateCatalogDeck(slides, [5, 5], { ...DEFAULT_VIDEO_TEMPLATE_SETTINGS, captionsEnabled: false, voiceId: CLONE }, () => {}, undefined, undefined, undefined, voice));
		return useProjectStore.getState().project.timeline.tracks.map((track) => track.clips.map((clip) => [clip.startTime, clip.duration]));
	};
	const inStep = { required: true, speakClone: studioCloneSpeaker(stampFor(AGENCY).__workflowMachine) };
	try {
		const { seen } = world([agency()], AGENCY, { agency: 2 });
		const spoken = await deck(inStep);
		assert.deepEqual(seen.calls.filter(({ fn }) => fn === "start").map(({ who, data }) => [who, (data[1] as { text: string[] }).text]), [["agency", ["The first slide."]], ["agency", ["The second slide."]]]);
		assert.deepEqual(spoken.map((clips) => clips.length), [2]);
		assert.deepEqual(spoken[0].map(([, seconds]) => seconds), [3, 3]);
		// The minutes last for one slide: the run says which one has no voice, and why.
		world([agency()], AGENCY, { agency: 1 });
		await assert.rejects(deck(inStep), /^Error: The voice of slide 2 could not be made: The Hugging Face account of these HighLevel workflows has no graphics-card minutes left for now\./);
		// A person's own run keeps the video with a silent slide, as they see it in To review.
		world([agency()], AGENCY, { agency: 1 });
		assert.deepEqual((await deck({ ...inStep, required: false })).map((clips) => clips.length), [1]);
	} finally {
		useProjectStore.setState({ project: before.project, importMedia: before.importMedia });
	}
});

test("an agency's own Space without minutes: the step says so, and nobody else's are used", async () => {
	const { seen, details } = world([account(FIRST), agency()], AGENCY, { [FIRST]: 9 });
	await assert.rejects(speak("Hello.", AGENCY), /^Error: The Hugging Face account of these HighLevel workflows has no graphics-card minutes left for now\./);
	assert.deepEqual(seen.calls.map(({ fn, who }) => `${fn} ${who}`), ["start agency", "step agency", "step agency", "stop agency"]);
	assert.deepEqual([seen.removed.length, seen.calls.at(-1)?.data], [1, ["voice_job"]], "the recording is deleted all the same: here, and there as the job is stopped");
	assert.equal(details(FIRST).minutesOutAt, undefined);
});

test("a paid run goes on with the next Hugging Face account when one's minutes run out, and that one makes no cloned voice for an hour", async () => {
	const { seen, details, minutes } = world([account(FIRST), account(SECOND), account(THIRD)], spaceOf(FIRST), { [THIRD]: 5 });
	const before = Date.now();
	const { duration } = await speak("Hello.", spaceOf(FIRST));
	assert.equal(duration, 3);
	assert.deepEqual(seen.calls.map(({ fn, who }) => `${fn} ${who}`), [`start ${FIRST}`, `step ${FIRST}`, `step ${FIRST}`, `step ${SECOND}`, `step ${THIRD}`, `step ${THIRD}`]);
	assert.ok(seen.calls.slice(1).every(({ data }) => data[0] === "voice_job"), "the same job, so nothing is made twice");
	for (const ref of [FIRST, SECOND]) assert.ok(Number(details(ref).minutesOutAt) >= before, ref);
	assert.equal(details(THIRD).minutesOutAt, undefined);
	assert.equal(minutes[THIRD], 4);
	assert.deepEqual([seen.removed.length, seen.said], [1, []]);
});

test("a paid run ends when no Hugging Face account of this site has minutes left, and says what everybody may read", async () => {
	const { seen } = world([account(FIRST), account(SECOND)], spaceOf(FIRST), {});
	await assert.rejects(speak("Hello.", spaceOf(FIRST)), /^Error: Action Editor's machines are not available right now\. Nothing was charged\.$/);
	assert.deepEqual(seen.calls.map(({ fn, who }) => `${fn} ${who}`), [`start ${FIRST}`, `step ${FIRST}`, `step ${FIRST}`, `step ${SECOND}`, `stop ${FIRST}`]);
	assert.equal(seen.removed.length, 1);
});

test("a job that breaks off is stopped there too, and the step says what went wrong", async () => {
	const { seen } = world([agency()], AGENCY, { agency: 9 }, true);
	await assert.rejects(speak("Hello.", AGENCY), /^Error: The Hugging Face studio answered 502\.$/);
	assert.deepEqual(seen.calls.map(({ fn, who }) => `${fn} ${who}`), ["start agency", "step agency", "step agency", "stop agency"]);
	assert.equal(seen.removed.length, 1);
});

test("of the jobs that break off a cloned voice alone is stopped there, and a stop without an answer holds nothing up", async (t) => {
	const { runStudioJob } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	const breaksOff = (kind: string, values: Row) => {
		const asked: string[] = [];
		const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
			if (url === HF_STUDIO_RUNTIME_URL) return Response.json({ stage: "RUNNING" });
			if (url.includes("/answer")) return new Response(`event: complete\ndata: ${JSON.stringify([{ job: "job1", done: false, files: [] }])}\n\n`);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Row) : {};
			if (body.op === "inputs") return Response.json({ inputs: [{ name: "upload:a", path: "a", uploadUrl: "https://put.test/a" }] });
			if (body.op !== "call") return Response.json({ ok: true });
			asked.push(String(body.fn));
			if (body.fn === "stop") return new Promise(() => {});
			return body.fn === "start" ? Response.json({ answerUrl: `${HF_STUDIO_ORIGIN}/answer` }) : Response.json({ error: "The line broke." }, { status: 502 });
		};
		return { asked, ended: assert.rejects(runStudioJob(kind, values as never, { fetchImpl, workflow: {} }), /^Error: The line broke\.$/) };
	};
	const picture = breaksOff("txt2img", { prompt: "a car" });
	await picture.ended;
	assert.deepEqual(picture.asked, ["start", "step"], "a clip that is stopped is put together there, on graphics-card minutes");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const voice = breaksOff("cloned_voice", { args: JSON.stringify({ lines: ["Hello."], exaggeration: 0.5 }), audio: new File([sound(1)], "voice.wav", { type: "audio/wav" }) });
	while (!voice.asked.includes("stop")) await new Promise((next) => setImmediate(next));
	t.mock.timers.tick(10_000);
	await voice.ended;
	assert.deepEqual(voice.asked, ["start", "step", "stop"]);
});

test("a text may begin with the word that names an upload; an upload of somebody else's may not be named", async () => {
	const { seen } = world([agency()], AGENCY, { agency: 1 });
	await speak("upload: your photos today", AGENCY);
	assert.deepEqual((seen.calls[0].data[1] as { text: string[] }).text, ["upload: your photos today"]);
	const { POST } = await import("../app/api/compute/huggingface/studio/route");
	const other = { op: "call", fn: "start", data: ["voice", { text: ["Hello."], reference: "upload:hf-studio/33333333-3333-4333-8333-333333333333/a.wav" }], workflow: stampFor(AGENCY).__workflowMachine };
	const theirs = world([agency()], AGENCY, { agency: 1 }).seen;
	const { status, json } = await callRoute(POST, "/api/compute/huggingface/studio", { ...pageOn(AGENCY), method: "POST", body: other });
	assert.deepEqual([status, json.error, theirs.calls], [400, "A picture in the settings is not one of your uploads.", []]);
});

test("whose minutes pay: the Space's own account, then the others in their order; one that ran out within the hour is passed by", async (t) => {
	const pays = async (accounts: Row[], space: string, out: string[] = []) => (await houseCard(world(accounts, space, {}).db.client, space, out, NOW))?.account ?? null;
	const ranOut = (ref: string, ago: number) => account(ref, { minutesOutAt: String(NOW - ago) });
	const all = [account(FIRST), account(SECOND), account(THIRD)];
	assert.equal(await pays(all, spaceOf(SECOND)), SECOND);
	assert.equal(await pays(all, spaceOf(SECOND), [SECOND]), FIRST);
	assert.equal(await pays(all, spaceOf(SECOND), [SECOND, FIRST]), THIRD);
	assert.equal(await pays(all, spaceOf(SECOND), [SECOND, FIRST, THIRD]), null);
	assert.equal(await pays([ranOut(FIRST, 60_000), account(SECOND)], spaceOf(FIRST)), SECOND);
	assert.equal(await pays([ranOut(FIRST, MINUTES_OUT_MS), account(SECOND)], spaceOf(FIRST)), FIRST);
	assert.equal(await pays(all, AGENCY), null, "an agency's Space is not one of this site's");
	// A name that is none of them is noted nowhere.
	const { db } = world(all, spaceOf(FIRST), {});
	await houseCard(db.client, spaceOf(FIRST), ["huggingface:unknown", ""], NOW);
	assert.ok(db.tables.ghl_workflow_backends.every((r) => (r.details as Row).minutesOutAt === undefined));
	// Accounts that cannot be read are not "none left".
	t.mock.method(db.client, "from", () => {
		throw new Error("the database is away");
	});
	await assert.rejects(houseCard(db.client, spaceOf(FIRST), [], NOW), /away/);
});

test("on this site's own accounts the studio makes a cloned voice and nothing else, whatever a page asks", async () => {
	const { POST } = await import("../app/api/compute/huggingface/studio/route");
	const SPACE = spaceOf(FIRST);
	const ask = async (body: Row, on = SPACE, stampedFor = SPACE) => {
		const { seen } = world([account(FIRST), agency()], on, { [FIRST]: 9, agency: 9 });
		const answer = await callRoute(POST, "/api/compute/huggingface/studio", { ...pageOn(on), method: "POST", body: { workflow: stampFor(stampedFor).__workflowMachine, ...body } });
		return { ...answer, asked: seen.calls.map((c) => `${c.fn} ${c.who}`) };
	};
	const start = (kind: string) => ({ op: "call", fn: "start", data: [kind, { text: ["Hello."], reference: "https://voices.test/ana.wav" }] });
	const voice = await ask(start("voice"));
	assert.deepEqual([voice.status, voice.json.account, voice.asked], [200, FIRST, [`start ${FIRST}`]]);
	assert.equal((await ask({ op: "inputs", types: ["audio/wav"] })).status, 200);
	for (const body of [start("image"), start("talk"), start("upscale"), { op: "inputs", types: ["image/png"] }, { op: "inputs", types: ["audio/wav", "image/png"] }]) {
		const { status, json, asked } = await ask(body);
		assert.deepEqual([status, asked], [403, []], JSON.stringify(body));
		assert.match(String(json.error), /AI images and video cannot run as a paid step/);
	}
	// An agency's own account takes them all, and the page is not told whose it is.
	const own = await ask(start("image"), AGENCY, AGENCY);
	assert.deepEqual([own.status, own.json.account, own.asked], [200, undefined, ["start agency"]]);
	// The stamp of one machine counts for nothing on another's page.
	assert.equal((await ask(start("voice"), AGENCY, SPACE)).status, 403);
	// And a page there that names no step gets nothing done with the sign-in of the person it is signed in as.
	for (const body of [start("image"), { op: "inputs", types: ["image/png"] }, { op: "saved" }, { op: "savedJob", folder: "f" }, {}]) {
		const { status, json, asked } = await ask({ ...body, workflow: undefined }, AGENCY);
		assert.deepEqual([status, json.error, asked], [403, "This HighLevel workflow step could not be confirmed. Run the step again.", []], JSON.stringify(body));
	}
	assert.equal((await ask(start("voice"), SPACE, AGENCY)).status, 403);
	// A job is stopped and its recording deleted also when no minutes are left.
	const out = { out: [FIRST] };
	assert.equal((await ask({ op: "call", fn: "step", data: ["voice_job"], ...out })).status, 409);
	assert.deepEqual((await ask({ op: "call", fn: "stop", data: ["voice_job"], ...out })).asked, [`stop ${FIRST}`]);
	assert.equal((await ask({ op: "cleanup", paths: [`hf-studio/${BOB}/a.wav`], ...out })).status, 200);
});
