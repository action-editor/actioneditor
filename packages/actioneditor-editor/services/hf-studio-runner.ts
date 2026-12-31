/**
 * "My Hugging Face" from the editor: a machine job (gpu-machine.ts runMachineJob) run on our public
 * studio Space with the person's own Hugging Face sign-in (lib/compute/hf-studio.ts).
 *
 * Two ways, by where the sign-in is kept (Settings → My GPU → Connections):
 * - On the account: the tab uploads the inputs to our storage, asks our server to send each call
 *   with the person's token (it never reaches the tab), reads each answer at the Space, and
 *   downloads the files.
 * - On this device (a guest's always): the token is in this browser's key vault and never reaches
 *   our server, so the tab calls the Space itself and uploads the inputs to the Space's own
 *   /gradio_api/upload (the Space allows our sites, tested 2026-12-09). "Keep a copy" sends the
 *   bucket the tab made (lib/compute/hf-keep-device.ts); the Space saves with the same token.
 *
 * A HighLevel workflow job (opts.workflow, a signed stamp) goes the account way, but our server sends
 * each call with the agency's or location's Hugging Face sign-in, on their ZeroGPU minutes; nothing
 * is kept in a bucket (the result goes to the person's library). When those minutes run out, the next
 * call says whose they were, and our server goes on with another account or says why not.
 *
 * Either way the job runs on the person's own ZeroGPU minutes, and the Space deletes the job's
 * inputs when it ends and its results an hour later (workers/zerogpu-studio/app.py _api_job_ended).
 * With "Keep a copy" on, the Space writes the job to the bucket before it starts and refuses it when
 * it cannot; a bucket that stops taking results mid-job holds it (saveBlocked) until it is stopped.
 */

import { deviceHuggingFaceToken, listDeviceComputeConnections } from "@/lib/compute/device";
import {
	HF_STUDIO_ORIGIN,
	HF_STUDIO_RUNNER,
	HF_STUDIO_RUNTIME_URL,
	studioStageStep,
	type HfStudioFn,
	hfStudioRunsKind,
	readStudioStream,
	type StudioAnswer,
	type StudioJobValues,
	type StudioRequest,
	hfKeepBucketFrom,
	readStudioQueue,
	studioFnsCache,
	studioJoinBody,
	studioQueueUrl,
	studioSessionHash,
	studioRequestFor,
	withKeepCopy,
} from "@/lib/compute/hf-studio";
import { localInfo } from "@/lib/desktop/comfy/job-api";
import { libraryTextText } from "@/lib/i18n/page-text";
import { randomSeed, seedAt, seedFrom } from "@/lib/image/seed";
import { getEditorHost } from "@/packages/editor-host";
import type { GpuMachineConfig, GpuMachineJob, GpuMachineKind, GpuMachineValues } from "./gpu-machine";

/** A bucket that stops taking a job's results: tries before the job is stopped, and the wait between them. */
const SAVE_RETRIES = 3;
const SAVE_RETRY_MS = 15_000;
const ROUTE = "/api/compute/huggingface/studio";
const READY_TTL_MS = 60_000;
/** A job's GPU calls: the studio does one per step; a video in 5-second pieces takes several. */
const MAX_STEPS = 40;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The machine config routing hands back when a row's Hugging Face takes the job. */
export const HF_STUDIO_CONFIG: GpuMachineConfig = { url: HF_STUDIO_ORIGIN, key: "", runner: HF_STUDIO_RUNNER };

export function isHfStudioConfig(config: GpuMachineConfig | null | undefined): boolean {
	return config?.runner === HF_STUDIO_RUNNER;
}

/** Where the person's Hugging Face sign-in is kept: on the account (our server sends the calls) or in this browser. */
export type HfStudioWay = "account" | "device";

let ready: { at: number; value: Promise<HfStudioWay | null> } | null = null;

/** A Hugging Face connection kept in this browser that has not run out. */
/** A sign-in kept in this browser, run out or not: its token is renewed when a job asks for it (deviceToken). */
function deviceConnection(): boolean {
	return listDeviceComputeConnections().some((c) => c.provider === "huggingface");
}

/** This site's Hugging Face app, which a renewal names (the manifest is where a guest's tab learns it too). */
async function siteHfClientId(): Promise<string | null> {
	const manifest = (await fetch("/.well-known/action-editor", { cache: "no-store" })
		.then((r) => (r.ok ? r.json() : null))
		.catch(() => null)) as { connections?: { huggingFace?: { clientId?: unknown } } } | null;
	const id = manifest?.connections?.huggingFace?.clientId;
	return typeof id === "string" && id ? id : null;
}

/**
 * How this tab reaches the person's Hugging Face: their account's working connection first, else one
 * kept in this browser (a guest's, or "this device only"). Null: none. Kept a minute.
 */
export function hfStudioWay(fetchImpl: FetchLike = (url, init) => fetch(url, init)): Promise<HfStudioWay | null> {
	if (ready && Date.now() - ready.at < READY_TTL_MS) return ready.value;
	const value = (async (): Promise<HfStudioWay | null> => {
		// A guest has no account connection to ask our server about: only the one kept in this browser.
		if (!getEditorHost().storage.account) return deviceConnection() ? "device" : null;
		try {
			const res = await fetchImpl("/api/user/compute-connections", { credentials: "same-origin", cache: "no-store" });
			if (res.ok) {
				const body = (await res.json().catch(() => null)) as { providers?: Array<{ id?: string; connection?: { status?: string } | null; shared?: { status?: string } }> } | null;
				// A sign-in shared with the account and in use sends its calls, before one of its own.
				const row = body?.providers?.find((p) => p.id === "huggingface");
				const hf = row?.shared ?? row?.connection;
				if (hf && hf.status !== "needs_reconnect") return "account";
			}
		} catch {}
		return deviceConnection() ? "device" : null;
	})();
	ready = { at: Date.now(), value };
	return value;
}

/** Whether this tab can run work on the person's Hugging Face (hfStudioWay). */
export async function hfStudioReady(fetchImpl?: FetchLike): Promise<boolean> {
	return (await hfStudioWay(fetchImpl)) !== null;
}

/** Forget the answer (after connecting or disconnecting Hugging Face). */
export function forgetHfStudioReady() {
	ready = null;
}

/** How long routing passes the person's Hugging Face by after its ZeroGPU minutes ran out (D4). */
export const HF_MINUTES_OUT_MS = 60 * 60_000;
let minutesOutUntil = 0;

/** The person's ZeroGPU minutes ran out a little while ago: routing treats their Hugging Face as down. */
export function hfMinutesOut(now = Date.now()): boolean {
	return now < minutesOutUntil;
}

/** The Space said the minutes ran out (it paused the job). Cleared by a job that runs, or after an hour. */
export function markHfMinutesOut(out: boolean, now = Date.now()): void {
	minutesOutUntil = out ? now + HF_MINUTES_OUT_MS : 0;
}

/** A job the Space paused because the person's ZeroGPU minutes ran out. */
export class HfMinutesOutError extends Error {
	constructor() {
		super(
			"Your Hugging Face GPU minutes ran out for now (ZeroGPU). They come back over the day; a PRO account has more. What was finished is kept on the Space for a while.",
		);
		this.name = "HfMinutesOutError";
	}
}

/** How long a job waits for a sleeping studio Space to start. */
export const STUDIO_WAKE_MAX_MS = 10 * 60_000;
const STUDIO_WAKE_POLL_MS = 5_000;

/**
 * Wait until the studio Space is up (lib/compute/hf-studio.ts studioStageStep). An asleep Space is woken
 * by one request to it; meanwhile the job says "waking". A Space that cannot start says why. No answer
 * from Hugging Face's API: go on, the calls will say what is wrong.
 */
export async function studioAwake(
	fetchImpl: FetchLike,
	onWaking: () => void,
	opts: { signal?: AbortSignal; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const started = now();
	let woken = false;
	for (;;) {
		if (opts.signal?.aborted) throw new Error("Stopped.");
		const res = await fetchImpl(HF_STUDIO_RUNTIME_URL, { cache: "no-store", signal: opts.signal }).catch(() => null);
		const stage = res?.ok ? ((await res.json().catch(() => null)) as { stage?: unknown } | null)?.stage : undefined;
		const step = studioStageStep(stage);
		if (step === "ready") return;
		if (step === "down") {
			throw new Error(`The Hugging Face studio is not running (${String(stage)}). Try again later, or run this job somewhere else.`);
		}
		if (step === "wake" && !woken) {
			woken = true;
			// Any request to the Space starts it; the answer does not matter.
			void fetchImpl(`${HF_STUDIO_ORIGIN}/gradio_api/app_id`, { signal: opts.signal }).catch(() => null);
		}
		onWaking();
		if (now() - started > STUDIO_WAKE_MAX_MS) {
			throw new Error("The Hugging Face studio did not start in 10 minutes. Try again in a little while.");
		}
		await sleep(STUDIO_WAKE_POLL_MS);
	}
}

/** Whether the studio can take this job as asked (kind, no end frame). */
export function hfStudioTakes(kind: string, opts: { endImage?: boolean } = {}): boolean {
	return hfStudioRunsKind(kind) && !opts.endImage;
}

/** A request to our studio route (app/api/compute/huggingface/studio), its error said in words. */
export async function studioPost<T>(fetchImpl: FetchLike, body: unknown): Promise<T> {
	return post<T>(fetchImpl, body);
}

async function post<T>(fetchImpl: FetchLike, body: unknown): Promise<T> {
	const res = await fetchImpl(ROUTE, {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
	if (!res.ok) {
		if (out.code === "not_connected") forgetHfStudioReady();
		throw new Error(out.error || `Hugging Face: our server answered ${res.status}.`);
	}
	return out;
}

type Call = (fn: HfStudioFn, data: unknown[], signal?: AbortSignal) => Promise<StudioAnswer & { keepCopy: string | null }>;

/** The Space sends a sign of life every 15 seconds while a call waits or runs. */
const SILENT_MS = 90_000;

/** A stream's text. One that goes silent is given up, where it was waited for without end. */
export async function readAlive(res: Response, silentMs = SILENT_MS): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return res.text();
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const silent = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("The Hugging Face studio stopped answering. Try again.")), silentMs);
		});
		try {
			const { done, value } = await Promise.race([reader.read(), silent]);
			if (done) return text + decoder.decode();
			text += decoder.decode(value, { stream: true });
		} catch (err) {
			void reader.cancel().catch(() => {});
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * A call's answer: from its queue session's stream (lib/compute/hf-studio.ts readStudioQueue), which
 * carries the Space's words when the call failed. A server from before the queue way (during a rollout)
 * gives a `/call/` address and no event id: read that as before.
 */
async function readAnswer(fetchImpl: FetchLike, answerUrl: string, eventId: string | null, signal?: AbortSignal): Promise<StudioAnswer> {
	const res = await fetchImpl(answerUrl, { signal });
	if (!res.ok) throw new Error(`The Hugging Face studio answered ${res.status}.`);
	const text = await readAlive(res);
	return eventId ? readStudioQueue(text, eventId) : readStudioStream(text);
}

/** The studio functions' numbers for calls this tab sends itself. */
const studioFns = studioFnsCache();

/** A call our server sends with the account's token (or, for a workflow job, the agency's). */
function accountCall(fetchImpl: FetchLike, workflow?: unknown): Call {
	/** A workflow job: the accounts, by the names our server gives them, whose minutes ran out in it. */
	const out: string[] = [];
	return async (fn, data, signal) => {
		const { answerUrl, eventId, keepCopy, account } = await post<{ answerUrl: string; eventId?: string; keepCopy?: string; account?: string }>(fetchImpl, {
			op: "call",
			fn,
			data,
			...(workflow != null ? { workflow, ...(out.length ? { out } : {}) } : {}),
		});
		const answer = await readAnswer(fetchImpl, answerUrl, eventId ?? null, signal);
		if (answer.paused) out.push(account ?? "");
		return { ...answer, keepCopy: keepCopy ?? null };
	};
}

/** A call this tab sends to the Space with the token in this browser's vault. */
function deviceCall(fetchImpl: FetchLike, token: string): Call {
	return async (fn, data, signal) => {
		const fns = await studioFns(fetchImpl, signal);
		const sessionHash = studioSessionHash();
		const res = await fetchImpl(`${HF_STUDIO_ORIGIN}/gradio_api/queue/join`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(studioJoinBody(fns, fn, data, sessionHash)),
			signal,
		});
		if (res.status === 401 || res.status === 403) {
			forgetHfStudioReady();
			throw new Error("Hugging Face refused this sign-in. Connect it again in Settings → My GPU → Connections.");
		}
		const answer = (await res.json().catch(() => null)) as { event_id?: unknown } | null;
		if (!res.ok || typeof answer?.event_id !== "string") {
			throw new Error(`The Hugging Face studio answered ${res.status}. It may be starting up: try again in a minute.`);
		}
		return { ...(await readAnswer(fetchImpl, studioQueueUrl(sessionHash), answer.event_id, signal)), keepCopy: null };
	};
}

/** How long a job that broke off waits for the studio to say that it is stopped. */
const STOP_WAIT_MS = 10_000;

/** Ends a job nobody will ask for again, so that the studio deletes its inputs now and not within the day. Whether that worked changes nothing here. */
async function endThere(call: Call, job: string): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const enough = new Promise<void>((done) => {
		timer = setTimeout(done, STOP_WAIT_MS);
	});
	await Promise.race([call("stop", [job]).then(() => {}, () => {}), enough]);
	clearTimeout(timer);
}

/** The token kept in this browser, or a message that says what to do. A locked vault asks for the master password. */
export async function hfDeviceToken(signal?: AbortSignal): Promise<string> {
	return deviceToken(signal);
}

/**
 * The token kept in this browser. A locked vault puts the master password question on the page
 * (lib/llm/own-keys/unlock.ts, drawn by DeviceKeyUnlock) and waits, as an own AI key does: the
 * person just pressed something that needs it. Where nobody can answer (a hidden session, the AI
 * window) or the person closes the question, the message says where to unlock.
 */
async function deviceToken(signal?: AbortSignal): Promise<string> {
	const vault = await import("./secure-storage");
	if (!vault.isSessionUnlocked()) {
		const { askToUnlock, forgetUnlockDeclines } = await import("@/lib/llm/own-keys/unlock");
		forgetUnlockDeclines();
		const opened = await askToUnlock({ provider: "Hugging Face", signal });
		if (!opened || !vault.isSessionUnlocked()) {
			throw new Error("Unlock your key vault to use your Hugging Face (Settings → My GPU → Connections).");
		}
	}
	const got = await deviceHuggingFaceToken(vault, { hfClientId: siteHfClientId });
	if (!got.ok) throw new Error(got.message);
	return got.token;
}

/** Inputs sent to the Space's own upload, named by their address on the Space. */
export async function uploadToSpace(fetchImpl: FetchLike, files: File[], types: string[]): Promise<string[]> {
	const form = new FormData();
	for (const [i, file] of files.entries()) form.append("files", new File([file], file.name || `input-${i + 1}`, { type: types[i] }));
	const res = await fetchImpl(`${HF_STUDIO_ORIGIN}/gradio_api/upload`, { method: "POST", body: form });
	const paths = (await res.json().catch(() => null)) as unknown;
	if (!res.ok || !Array.isArray(paths) || paths.length !== files.length || !paths.every((p) => typeof p === "string")) {
		throw new Error(`Hugging Face: the inputs did not upload (${res.status}).`);
	}
	return (paths as string[]).map((p) => `${HF_STUDIO_ORIGIN}/gradio_api/file=${p}`);
}

/**
 * A step's status as one line for a progress row: the Space adds where it saved the job as a
 * Markdown link ("Saved in your bucket: [name](address) › folder"), which a row would show raw.
 */
export function stepLine(status: string): string {
	return status
		.split(/\n+/)
		.map((line) => line.trim())
		.filter((line) => line && !/\[[^\]]*\]\(https?:\/\//.test(line))
		.join(" ");
}

/** The Space's own words about the bucket, from a status, for the card ("Could not save to your bucket …"). */
export function bucketNote(status: string): string {
	return status
		.split(/\n+/)
		.map((line) => line.trim())
		.filter((line) => /bucket/i.test(line))
		.join(" ")
		.slice(0, 300);
}

function pictureType(file: File): string {
	return ["image/png", "image/jpeg", "image/webp"].includes(file.type) ? file.type : "image/png";
}

function inputType(file: File, role: "picture" | "speech" | "video"): string {
	if (role === "picture") return pictureType(file);
	if (role === "video") return ["video/mp4", "video/webm", "video/quicktime"].includes(file.type) ? file.type : "video/mp4";
	return ["audio/wav", "audio/mpeg", "audio/mp4"].includes(file.type) ? file.type : "audio/wav";
}

/** A video file's length in seconds, read by the browser; 0 when it cannot tell. */
export async function videoSeconds(file: File): Promise<number> {
	if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return 0;
	const url = URL.createObjectURL(file);
	try {
		return await new Promise<number>((resolve) => {
			const video = document.createElement("video");
			const done = (s: number) => resolve(Number.isFinite(s) && s > 0 ? s : 0);
			video.preload = "metadata";
			video.onloadedmetadata = () => done(video.duration);
			video.onerror = () => done(0);
			setTimeout(() => done(0), 10_000);
			video.src = url;
		});
	} finally {
		URL.revokeObjectURL(url);
	}
}

async function pictureSize(file: File | undefined): Promise<{ width: number; height: number } | undefined> {
	if (!file || typeof createImageBitmap !== "function") return undefined;
	try {
		const bitmap = await createImageBitmap(file);
		const { width, height } = bitmap;
		bitmap.close();
		return { width, height };
	} catch {
		return undefined;
	}
}

function nameFromUrl(url: string, index: number, type: string): string {
	const base = decodeURIComponent(url.split("/").pop() || "").replace(/[^A-Za-z0-9._-]/g, "_");
	if (base && /\.[a-z0-9]{2,4}$/i.test(base)) return base;
	return `huggingface-${index + 1}.${type.includes("mp4") ? "mp4" : type.includes("jpeg") ? "jpg" : "png"}`;
}

/** A studio session for several requests in a row (a room: its wall edits, then Blender). */
export interface StudioSession {
	/** Runs one request to its end and answers the Space's result addresses (files stay on the Space an hour). */
	run(request: StudioRequest, onStatus?: (status: string) => void): Promise<{ files: string[]; status: string }>;
}

/**
 * Opens a studio session on the person's Hugging Face: wakes the Space, finds where the sign-in is
 * kept, and checks a sign-in kept in this browser has its bucket. Each request runs on their
 * ZeroGPU minutes (Blender's on the Space's CPU, costing none); minutes running out throws
 * HfMinutesOutError, and `signal` stops the request in hand.
 */
export async function openStudioSession(opts: { signal?: AbortSignal; fetchImpl?: FetchLike; onWaking?: () => void } = {}): Promise<StudioSession> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	const way = await hfStudioWay(fetchImpl);
	if (!way) throw new Error("Connect Hugging Face in Settings → My GPU → Connections.");
	await studioAwake(fetchImpl, () => opts.onWaking?.(), { signal: opts.signal });
	const deviceBucket =
		way === "device" ? hfKeepBucketFrom(listDeviceComputeConnections().find((c) => c.provider === "huggingface")?.fields) : null;
	if (way === "device" && !deviceBucket) {
		throw new Error(
			"Hugging Face jobs are saved to a private bucket of yours before they start, and there is none yet. Open Settings → My GPU → Connections and press Make my bucket.",
		);
	}
	const call = way === "account" ? accountCall(fetchImpl) : deviceCall(fetchImpl, await deviceToken(opts.signal));
	return {
		async run(request, onStatus) {
			const params = way === "device" ? withKeepCopy(request.params, deviceBucket) : request.params;
			let answer = await call("start", [request.kind, params], opts.signal);
			for (let step = 0; !answer.done; step++) {
				if (opts.signal?.aborted) {
					await call("stop", [answer.job]).catch(() => null);
					throw new Error("Stopped.");
				}
				if (step >= MAX_STEPS) throw new Error("The Hugging Face job took too many steps.");
				answer = await call("step", [answer.job], opts.signal);
				if (answer.saveBlocked) {
					// The bucket stopped taking results: stop, which keeps what is finished.
					answer = await call("stop", [answer.job], opts.signal);
					break;
				}
				if (answer.paused) {
					markHfMinutesOut(true);
					throw new HfMinutesOutError();
				}
				const line = stepLine(answer.status);
				if (line) onStatus?.(line);
			}
			markHfMinutesOut(false);
			return { files: answer.files, status: answer.status };
		},
	};
}

type StudioRunOptions = { onUpdate?: (job: GpuMachineJob) => void; signal?: AbortSignal; fetchImpl?: FetchLike; workflow?: unknown };
type StudioRun = { job: GpuMachineJob; files: File[]; kind: GpuMachineKind };

/** The most pictures one request makes, as everywhere else (lib/image/gen.ts GENERATE_MAX_COUNT). */
const MAX_COUNT = 16;

/**
 * A machine job on the studio Space, answered as runMachineJob answers. The Space draws with seed 1
 * unless told otherwise, so every job names one: the caller's, or a new random one. Its job makes
 * one picture, so `count` new pictures are that many jobs one after another, each on the next seed.
 * A batch that fails part way gives back the pictures already made (their GPU minutes are spent) and
 * says how many are missing; `job.result.seeds` names each picture's seed.
 */
export async function runStudioJob(
	kindName: string,
	values: GpuMachineValues & { width?: number; height?: number },
	opts: StudioRunOptions = {},
): Promise<StudioRun> {
	if (kindName === "upscale") return runOneStudioJob(kindName, values, opts);
	const first = seedFrom(values.seed) ?? randomSeed();
	const count = kindName === "txt2img" ? Math.min(MAX_COUNT, Math.max(1, Math.round(Number(values.count)) || 1)) : 1;
	const files: File[] = [];
	const seeds: number[] = [];
	let last: StudioRun | null = null;
	let stopped: Error | null = null;
	for (let i = 0; i < count; i++) {
		const seed = seedAt(first, i);
		try {
			last = await runOneStudioJob(kindName, { ...values, seed }, {
				...opts,
				onUpdate: (job) => {
					if (count === 1) return opts.onUpdate?.(job);
					// The batch is done when its last picture is.
					const status = job.status === "done" && i < count - 1 ? "running" : job.status;
					opts.onUpdate?.({ ...job, status, progress: { value: job.status === "done" ? i + 1 : i, max: count } });
				},
			});
		} catch (e) {
			if (opts.signal?.aborted || files.length === 0) throw e;
			stopped = e instanceof Error ? e : new Error(String(e));
			break;
		}
		seeds.push(seed);
		// Each job names its files alike: the picture's number keeps them apart.
		files.push(...(count === 1 ? last.files : last.files.map((file) => new File([file], `${i + 1}-${file.name}`, { type: file.type }))));
	}
	const run = last as StudioRun;
	if (stopped) {
		const reason = stopped.message;
		void import("../stores/notification-store").then(({ toast }) =>
			toast.warning(libraryTextText("hfStudio.batchShort", { made: seeds.length, count }), reason),
		);
	}
	const result = {
		...(run.job.result ?? {}),
		seed: first,
		seeds,
		...(stopped ? { asked: count, stoppedBecause: stopped.message } : {}),
	};
	return { ...run, files, job: { ...run.job, result } };
}

/**
 * The size behind the "Aspect ratio" a person picked in the Hugging Face form. That form is this
 * computer's catalogue (GpuMachinePanel studioInfo), which names a frame by its ratio; the studio reads pixels.
 */
function formFrame(kindName: string, ratio: unknown): { width: number; height: number } | undefined {
	if (typeof ratio !== "string" || !ratio) return undefined;
	const fields = localInfo([kindName], false).kinds[0]?.fields ?? [];
	return fields.find((field) => field.type === "frame")?.options?.find((option) => option.ratio === ratio);
}

/**
 * One job on the studio Space: the job (status done) and its files. `onUpdate` gets the Space's
 * status line each step; `signal` stops the job there and keeps nothing.
 */
async function runOneStudioJob(
	kindName: string,
	values: GpuMachineValues & { width?: number; height?: number },
	opts: StudioRunOptions,
): Promise<StudioRun> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	const workflow = opts.workflow;
	// An upscale's source is a video in the job's image field (the desktop's job API names it so): it goes up as one.
	const sourceVideo = kindName === "upscale" && values.image instanceof File && values.image.type.startsWith("video/") ? values.image : null;
	const pictures: File[] = [];
	if (values.image instanceof File && !sourceVideo) pictures.push(values.image);
	if (Array.isArray(values.images)) pictures.push(...values.images.filter((f): f is File => f instanceof File));
	pictures.splice(3);
	// A talking scene's speech goes up beside its picture; a cloned voice's recording goes alone.
	const speech = values.audio instanceof File ? values.audio : null;
	const voice = kindName === "cloned_voice";
	const args = (kindName === "interview" || voice) && typeof values.args === "string" ? (JSON.parse(values.args) as Record<string, unknown>) : undefined;
	const chosen = formFrame(kindName, values.aspectRatio);
	const jobValues: StudioJobValues = {
		prompt: typeof values.prompt === "string" ? values.prompt : undefined,
		motionPrompt: typeof values.motionPrompt === "string" ? values.motionPrompt : undefined,
		model: typeof values.model === "string" ? values.model : undefined,
		width: Number(values.width) || chosen?.width,
		height: Number(values.height) || chosen?.height,
		ratio: typeof values.ratio === "string" ? values.ratio : undefined,
		orientation: typeof values.orientation === "string" ? values.orientation : undefined,
		endImage: values.endImage instanceof File,
		removeBackground: values.removeBackground === true,
		seconds: Number(values.durationSec) || (sourceVideo ? await videoSeconds(sourceVideo) : 0) || undefined,
		hd: values.resolution === "720p",
		interview: voice ? undefined : args,
		lines: voice && Array.isArray(args?.lines) ? args.lines.map(String) : undefined,
		exaggeration: voice && typeof args?.exaggeration === "number" ? args.exaggeration : undefined,
		scale: Number(values.scale) || undefined,
		seed: seedFrom(values.seed),
	};
	// Checked before anything is uploaded: a job the studio cannot do costs nothing.
	studioRequestFor(kindName, {
		...jobValues,
		images: pictures.map((_, i) => `upload:${i}`),
		audio: speech ? "upload:speech" : undefined,
		video: sourceVideo ? "upload:video" : undefined,
	});
	const inputs = [...pictures, ...(sourceVideo ? [sourceVideo] : []), ...(speech ? [speech] : [])];
	const roleOf = (file: File) => (file === speech ? "speech" : file === sourceVideo ? "video" : "picture");

	const label =
		kindName === "txt2img"
			? "Image"
			: kindName.startsWith("image_edit")
				? "Image edit"
				: kindName === "talking_scene"
					? "Talking scene"
					: kindName === "interview"
						? "Street interview"
						: kindName === "upscale"
							? "Upscale"
							: voice
								? "Voice"
								: "Video";
	const job: GpuMachineJob = { id: "", kind: kindName, label, status: "queued", error: null, file: null, files: [], outputName: null, progress: null };
	const update = (patch: Partial<GpuMachineJob>) => {
		Object.assign(job, patch);
		opts.onUpdate?.({ ...job });
	};

	// A workflow job: our server, the agency's sign-in. Never this browser's or the person's own.
	const way: HfStudioWay | null = workflow != null ? "account" : await hfStudioWay(fetchImpl);
	// An asleep Space takes minutes to start: say so rather than look stuck.
	await studioAwake(fetchImpl, () => update({ status: "waking" }), { signal: opts.signal });
	if (!way) throw new Error("Connect Hugging Face in Settings → My GPU → Connections.");
	const call = way === "account" ? accountCall(fetchImpl, workflow) : deviceCall(fetchImpl, await deviceToken(opts.signal));
	const withWorkflow = (body: Record<string, unknown>) => (workflow != null ? { ...body, workflow } : body);

	// Our storage's uploads (account way), deleted when the job ends.
	let uploaded: { name: string; path: string; uploadUrl: string }[] = [];
	/** The job on the Space, until it is over there. */
	let running: string | null = null;
	// Storage before generation: a sign-in kept in this browser needs its bucket before anything is sent.
	if (way === "device" && !hfKeepBucketFrom(listDeviceComputeConnections().find((c) => c.provider === "huggingface")?.fields)) {
		throw new Error(
			"Hugging Face jobs are saved to a private bucket of yours before they start, and there is none yet. Open Settings → My GPU → Connections and press Make my bucket.",
		);
	}
	try {
		let names: string[] = [];
		if (inputs.length > 0) {
			const types = inputs.map((file) => inputType(file, roleOf(file)));
			if (way === "device") {
				names = await uploadToSpace(fetchImpl, inputs, types);
			} else {
				const { inputs: signed } = await post<{ inputs: typeof uploaded }>(fetchImpl, withWorkflow({ op: "inputs", types }));
				uploaded = signed;
				for (const [i, input] of signed.entries()) {
					const put = await fetchImpl(input.uploadUrl, { method: "PUT", headers: { "content-type": types[i] }, body: inputs[i] });
					const what = { speech: voice ? "the recording" : "the speech", video: "the video", picture: "a picture" }[roleOf(inputs[i])];
					if (!put.ok) throw new Error(`Hugging Face: ${what} did not upload (${put.status}).`);
				}
				names = signed.map((u) => u.name);
			}
		}
		const request = studioRequestFor(kindName, {
			...jobValues,
			images: names.slice(0, pictures.length),
			video: sourceVideo ? names[pictures.length] : undefined,
			audio: speech ? names[pictures.length + (sourceVideo ? 1 : 0)] : undefined,
			picture: kindName.startsWith("image") || kindName === "upscale" ? undefined : await pictureSize(pictures[0]),
		});
		// A connection kept in this browser: the tab names the bucket (our server does it for the account's).
		const deviceBucket =
			way === "device" ? hfKeepBucketFrom(listDeviceComputeConnections().find((c) => c.provider === "huggingface")?.fields) : null;
		const params = way === "device" ? withKeepCopy(request.params, deviceBucket) : request.params;
		let answer = await call("start", [request.kind, params], opts.signal);
		running = answer.job;
		const keepBucket = way === "device" ? deviceBucket : answer.keepCopy;
		update({ id: answer.job, status: "running" });
		let blocked = 0;
		let unsavedNote: string | null = null;
		for (let step = 0; !answer.done; step++) {
			if (opts.signal?.aborted) {
				await call("stop", [answer.job]).catch(() => null);
				throw new Error("Stopped.");
			}
			if (step >= MAX_STEPS) throw new Error("The Hugging Face job took too many steps.");
			answer = await call("step", [answer.job], opts.signal);
			if (answer.saveBlocked) {
				// The bucket stopped taking the results: the Space waits rather than make more that could be lost.
				// A few tries a little apart; then stop, which keeps what is finished, and bring it here.
				if (++blocked <= SAVE_RETRIES) {
					update({ label: `${label}: waiting for your bucket` });
					await new Promise((r) => setTimeout(r, SAVE_RETRY_MS));
					continue;
				}
				unsavedNote = answer.saveError ?? "your bucket stopped taking files";
				answer = await call("stop", [answer.job], opts.signal);
				break;
			}
			blocked = 0;
			// A workflow job asks on: our server knows whether another account goes on with it (accountCall).
			if (answer.paused && workflow == null) {
				markHfMinutesOut(true);
				throw new HfMinutesOutError();
			}
			update({ status: answer.done ? "done" : "running", label: answer.status ? `${label}: ${answer.status}` : label });
		}
		running = null;
		if (answer.files.length === 0) throw new Error(answer.status ? `Hugging Face: ${answer.status}` : "The Hugging Face job finished without a file.");
		const files: File[] = [];
		for (const [index, url] of answer.files.entries()) {
			const res = await fetchImpl(url, { signal: opts.signal });
			if (!res.ok) throw new Error(`Couldn't download the result from Hugging Face (${res.status}).`);
			const blob = await res.blob();
			const type = blob.type || res.headers.get("content-type") || "application/octet-stream";
			files.push(new File([blob], nameFromUrl(url, index, type), { type }));
		}
		// A talking scene or an interview: its length, as the editor places it.
		const clip = files.find((file) => file.type.startsWith("video/"));
		const seconds = clip && (kindName === "talking_scene" || kindName === "interview") ? await videoSeconds(clip) : 0;
		// "Keep a copy in my bucket" on, but the Space saved nothing (or stopped saving): turn it off and say why on the card.
		if (keepBucket && (!answer.savedTo || unsavedNote)) {
			const note = unsavedNote
				? `The job was stopped because ${keepBucket} stopped taking files (${unsavedNote}); what was finished is in your library.`
				: bucketNote(answer.status) || `The copy could not be saved to ${keepBucket}.`;
			if (way === "device") {
				const { failDeviceKeepCopy } = await import("@/lib/compute/hf-keep-device");
				failDeviceKeepCopy(note);
			} else {
				post(fetchImpl, { op: "keepCopyFailed", message: note }).catch(() => {});
			}
			// Said now, not only on the card the next time Settings opens.
			void import("../stores/notification-store").then(({ toast }) =>
				toast.warning(libraryTextText("hfStudio.keepCopyStopped"), `${libraryTextText("hfStudio.keepCopyStoppedBody")} ${note}`),
			);
		}
		// "Keep a copy in my bucket": where the Space saved the job (result.savedTo, a bucket path).
		const result = { ...(answer.savedTo ? { savedTo: answer.savedTo } : {}), ...(seconds ? { durationSec: seconds } : {}) };
		markHfMinutesOut(false);
		update({ status: "done", files: answer.files, file: answer.files[0] ?? null, ...(Object.keys(result).length ? { result } : {}) });
		return { job: { ...job }, files, kind: { kind: kindName, label, output: label.startsWith("Image") ? "image" : voice ? "audio" : "video", fields: [] } };
	} finally {
		if (uploaded.length > 0) post(fetchImpl, withWorkflow({ op: "cleanup", paths: uploaded.map((u) => u.path) })).catch(() => {});
		// The recording of somebody's voice. Not for the other kinds: a stopped clip is put together there, on graphics-card minutes.
		if (voice && running) await endThere(call, running);
	}
}
