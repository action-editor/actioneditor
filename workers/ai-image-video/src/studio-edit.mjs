/**
 * A room's wall photo fixes on the owner's studio Space, for a person's own Docker Space that runs
 * Blender but has no image edit model.
 *
 * Each fix is one studio `edit` job (Qwen Image Edit 2511) on the owner's ZeroGPU minutes. The box
 * never holds their Hugging Face token: it asks our site (POST /api/worker/studio-edit, its own
 * control token), which sends the call with the owner's sign-in and answers with the studio's queue
 * stream to read (no token needed), as lib/compute/hf-studio.ts readStudioQueue reads it in the tab.
 */

const STUDIO_ORIGIN = "https://actioneditor-action-editor-studio.hf.space";
/** The studio's state on Hugging Face; no token. */
const STUDIO_RUNTIME_URL = "https://huggingface.co/api/spaces/actioneditor/action-editor-studio/runtime";
const MAX_STEPS = 400;

/** As the tab waits (services/hf-studio-runner.ts STUDIO_WAKE_MAX_MS). */
const WAKE_MAX_MS = 10 * 60_000;
const WAKE_POLL_MS = 5_000;
/** The Space says RUNNING a little before its app answers, so a start is asked for again after a pause. */
const STARTS = 4;

/** No fix can run: no Hugging Face sign-in on the account, no minutes left, or a studio that does not start. */
export class StudioEditUnavailable extends Error {}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What to do about the studio's state. Kept in step with studioStageStep (lib/compute/hf-studio.ts). */
export function studioStep(stage) {
	switch (stage) {
		case "SLEEPING":
		case "STOPPED":
			return "wake";
		case "BUILDING":
		case "RUNNING_BUILDING":
		case "RUNNING_APP_STARTING":
		case "APP_STARTING":
		case "STARTING":
			return "wait";
		case "PAUSED":
		case "BUILD_ERROR":
		case "RUNTIME_ERROR":
		case "CONFIG_ERROR":
		case "NO_APP_FILE":
		case "DELETING":
			return "down";
		default:
			return "ready";
	}
}

/**
 * Waits for a studio that sleeps or starts, as the tab does (studioAwake there): it sleeps after a while
 * without work, takes minutes to start, and answers 503 until then, which left rooms without their walls.
 */
async function studioAwake(fetchImpl, { onWaking, sleep = pause, now = Date.now } = {}) {
	const started = now();
	let woken = false;
	for (;;) {
		const res = await fetchImpl(STUDIO_RUNTIME_URL, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
		const stage = res?.ok ? (await res.json().catch(() => null))?.stage : undefined;
		const step = studioStep(stage);
		if (step === "ready") return;
		if (step === "down") throw new StudioEditUnavailable(`The Hugging Face studio is not running (${stage}).`);
		if (step === "wake" && !woken) {
			woken = true;
			// Any request to the Space starts it; the answer does not matter.
			void fetchImpl(`${STUDIO_ORIGIN}/gradio_api/app_id`, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
		}
		onWaking?.();
		if (now() - started > WAKE_MAX_MS) throw new StudioEditUnavailable("The Hugging Face studio did not start in 10 minutes.");
		await sleep(WAKE_POLL_MS);
	}
}

/**
 * The answer to one call in its queue session's stream, or an error with the Space's own words.
 * Kept in step with readStudioQueue (lib/compute/hf-studio.ts); test/studio-edit-box.test.ts compares them.
 */
export function readQueueAnswer(text, eventId) {
	for (const line of String(text).split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		let msg;
		try {
			msg = JSON.parse(line.slice(5).trim());
		} catch {
			continue;
		}
		if (msg?.msg === "unexpected_error") {
			throw new Error(typeof msg.message === "string" && msg.message ? `Hugging Face: ${msg.message}` : REFUSED);
		}
		if (msg?.msg !== "process_completed" || msg.event_id !== eventId) continue;
		if (msg.success !== true) {
			const error = msg.output?.error;
			throw new Error(typeof error === "string" && error.trim() ? `Hugging Face: ${error.trim()}` : REFUSED);
		}
		const data = msg.output?.data;
		const body = Array.isArray(data) ? data[0] : undefined;
		if (!body || typeof body.job !== "string") throw new Error("The Hugging Face studio answered without a job.");
		return {
			job: body.job,
			done: body.done === true,
			paused: body.paused === true,
			saveBlocked: body.save_blocked === true,
			status: typeof body.status === "string" ? body.status : "",
			files: Array.isArray(body.files)
				? body.files.filter((f) => typeof f === "string" && f.startsWith(`${STUDIO_ORIGIN}/gradio_api/file=`))
				: [],
		};
	}
	throw new Error("The Hugging Face studio did not answer.");
}

const REFUSED = "The Hugging Face studio refused the job (it may have ended or restarted).";

/**
 * One call through our site, then its answer from the studio. `site` is
 * { appBaseUrl, instanceId, controlToken }.
 */
async function call(site, jobId, fn, data, fetchImpl) {
	const res = await fetchImpl(`${site.appBaseUrl}/api/worker/studio-edit?instanceId=${encodeURIComponent(site.instanceId)}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${site.controlToken}` },
		body: JSON.stringify({ jobId, fn, data }),
		signal: AbortSignal.timeout(90_000),
	});
	const reply = await res.json().catch(() => ({}));
	if (res.status === 409 && reply?.code === "not_connected") throw new StudioEditUnavailable(reply.error || "Hugging Face is not connected.");
	if (!res.ok || typeof reply?.answerUrl !== "string" || typeof reply?.eventId !== "string") {
		// 502: our site got no answer, or no good one, from the studio.
		throw Object.assign(new Error(reply?.error || `studio-edit answered ${res.status}`), { noStudio: res.status === 502 });
	}
	if (!reply.answerUrl.startsWith(`${STUDIO_ORIGIN}/gradio_api/queue/data?`)) throw new Error("studio-edit gave an answer address off the studio.");
	const answer = await fetchImpl(reply.answerUrl, { signal: AbortSignal.timeout(15 * 60_000) });
	if (!answer.ok) throw new Error(`The Hugging Face studio answered ${answer.status}.`);
	return readQueueAnswer(await answer.text(), reply.eventId);
}

/** Starts one fix. The studio is waited for only when it did not take it: an account with no sign-in is told at once. */
async function start(site, opts, data, fetchImpl, waits) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await call(site, opts.jobId, "start", data, fetchImpl);
		} catch (e) {
			if (!e?.noStudio || attempt >= STARTS) throw e;
			if (attempt > 1) await (waits.sleep ?? pause)(WAKE_POLL_MS);
			await studioAwake(fetchImpl, { ...waits, onWaking: opts.onWaking });
		}
	}
}

/**
 * Fixes one wall on the studio and gives back the picture's bytes, or null when it made none.
 * Throws StudioEditUnavailable when no fix can run (no sign-in, no minutes left, or no studio).
 * `opts.onWaking` is told while the studio starts; `waits` is for tests.
 */
export async function studioWallEdit(site, opts, fetchImpl = fetch, waits = {}) {
	const images = [opts.image1, opts.image2, opts.image3].filter((u) => typeof u === "string" && u);
	let answer = await start(site, opts, ["edit", { prompt: opts.prompt, images }], fetchImpl, waits);
	for (let step = 0; !answer.done; step++) {
		if (step >= MAX_STEPS) throw new Error("The Hugging Face job took too many steps.");
		answer = await call(site, opts.jobId, "step", [answer.job], fetchImpl);
		if (answer.saveBlocked) {
			answer = await call(site, opts.jobId, "stop", [answer.job], fetchImpl);
			break;
		}
		if (answer.paused) {
			await call(site, opts.jobId, "stop", [answer.job], fetchImpl).catch(() => null);
			throw new StudioEditUnavailable("Your ZeroGPU minutes ran out: the rest of the room is built from its photos as they are.");
		}
		if (answer.status) opts.onStatus?.(answer.status);
	}
	const url = answer.files[0];
	if (!url) return null;
	const res = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`Couldn't download the fixed wall from Hugging Face (${res.status}).`);
	return new Uint8Array(await res.arrayBuffer());
}
