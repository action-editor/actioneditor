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
const MAX_STEPS = 400;

/** The owner has no Hugging Face sign-in on their account, or their minutes ran out: no more fixes. */
export class StudioEditUnavailable extends Error {}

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
		throw new Error(reply?.error || `studio-edit answered ${res.status}`);
	}
	if (!reply.answerUrl.startsWith(`${STUDIO_ORIGIN}/gradio_api/queue/data?`)) throw new Error("studio-edit gave an answer address off the studio.");
	const answer = await fetchImpl(reply.answerUrl, { signal: AbortSignal.timeout(15 * 60_000) });
	if (!answer.ok) throw new Error(`The Hugging Face studio answered ${answer.status}.`);
	return readQueueAnswer(await answer.text(), reply.eventId);
}

/**
 * Fixes one wall on the studio and gives back the picture's bytes, or null when it made none.
 * Throws StudioEditUnavailable when no fix can run (no sign-in, or the minutes ran out).
 */
export async function studioWallEdit(site, opts, fetchImpl = fetch) {
	const images = [opts.image1, opts.image2, opts.image3].filter((u) => typeof u === "string" && u);
	let answer = await call(site, opts.jobId, "start", ["edit", { prompt: opts.prompt, images }], fetchImpl);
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
