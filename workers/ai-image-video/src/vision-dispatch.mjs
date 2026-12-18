/**
 * The vision jobs, one code path for every box that runs them: the Clore
 * controller (controller.mjs) and the SaladCloud vision server
 * (workers/vision/src/server.mjs). A tool is added here once, and both take it.
 *
 * Long passes save as they go and resume from `args.resume`: the index and
 * the sentence windows persist as they read (visionChunk, segmentChunk) and
 * record finished files in the job's running result as `doneFiles`, and how
 * far they got inside the current one as `doneStills` and `doneText` or
 * `doneWindows`; the app hands those back as `args.resume` when another box
 * adopts the job (lib/fleet/vision-replica.ts). Moments resume from the
 * rows already saved for the file (moments.mjs existingMomentFrames). A plain
 * understand, a QC, a search and a card embed finish in minutes and start
 * over.
 */

import { throwIfJobCancelled } from "./job-cancel.mjs";
import { existingMomentFrames, momentChunk, momentFile } from "./moments.mjs";

/** Sentence windows embedded between two saves (about 48 s of video; seconds on a card, a minute on the CPU). */
export const SEGMENT_SAVE_EVERY = 12;

/**
 * Waits between tries of a save the app never answered. On 2026-11-11 three
 * segment jobs ended on one such request (two 20 s timeouts, one socket
 * reset): no answer was read as "the app refused the save", which stops the
 * pass. The claim beat runs on its own timer, so the job stays this box's
 * while a save waits.
 */
export const SAVE_RETRY_WAITS_MS = Object.freeze([2_000, 5_000, 15_000, 30_000, 60_000]);

/**
 * True when a PATCH got no answer from the app: nothing came back (the thin
 * server's `{ ok: false, status: 0 }`, the controller's `{}`), or the app
 * could not serve it (5xx, 408, 429). A reply that says no (not the holder,
 * cancelled, lost, a 4xx) is an answer.
 */
export function isUnansweredPatch(reply) {
	if (!reply || typeof reply !== "object") return true;
	if (Object.keys(reply).length === 0) return true;
	if (reply.ok !== false || typeof reply.status !== "number") return false;
	return reply.status === 0 || reply.status >= 500 || reply.status === 408 || reply.status === 429;
}

/**
 * Send a save, and again after each of `waitsMs` while the app does not
 * answer. Resolves the first answer, or the last non-answer. Every save sent
 * through here replaces rows by key on the app, so one that landed without
 * its reply is safe to send again. A cancelled or lost job stops the waits.
 *
 * deps: { waitsMs, sleep, log }
 */
export async function patchUntilAnswered(patchJob, body, deps = {}) {
	const waits = deps.waitsMs ?? SAVE_RETRY_WAITS_MS;
	const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const log = deps.log ?? ((...a) => console.warn("[vision]", ...a));
	let reply = await patchJob(body);
	for (let i = 0; i < waits.length && isUnansweredPatch(reply); i++) {
		const why = reply?.error ? String(reply.error) : reply?.status ? `http ${reply.status}` : "no answer";
		log(`${body?.jobId ?? "?"} save not answered (${why}): try ${i + 2} of ${waits.length + 1} in ${Math.round(waits[i] / 1000)}s`);
		await sleep(waits[i]);
		throwIfJobCancelled();
		reply = await patchJob(body);
	}
	return reply;
}

export const VISION_DISPATCH_TOOLS = Object.freeze([
	"queue_qc_render",
	"media_understand",
	"source_index_vision",
	"source_index_moments",
	"source_index_segments",
	"source_search_vision",
	"source_index_speakers",
	// Card meaning vectors: bge-small-en-v1.5 on the CPU (embed-cards.mjs).
	"source_embed_cards",
]);

export function isVisionDispatchTool(tool) {
	return VISION_DISPATCH_TOOLS.includes(String(tool ?? ""));
}

/** `provider::fileId`, the key the app's persist layer uses for a file. */
export function fileKey(file) {
	if (!file || typeof file !== "object") return "";
	const provider = String(file.provider ?? "").trim();
	const fileId = String(file.fileId ?? "").trim();
	return provider && fileId ? `${provider}::${fileId}` : "";
}

/** The files `args.resume` says are already persisted, as a key set. */
export function resumeFileKeys(resume) {
	const out = new Set();
	const files = resume && typeof resume === "object" && Array.isArray(resume.files) ? resume.files : [];
	for (const f of files) {
		const key = typeof f === "string" ? f : fileKey(f);
		if (key) out.add(key);
	}
	return out;
}

/**
 * Split a job's files into the ones left to run and the ones a previous
 * holder finished. The skipped ones come back in the result as `resumed`
 * rows so the app's done handler leaves their rows alone.
 */
export function splitResumedFiles(files, resume) {
	const done = resumeFileKeys(resume);
	const todo = [];
	const skipped = [];
	for (const file of Array.isArray(files) ? files : []) {
		const key = fileKey(file);
		if (key && done.has(key)) {
			skipped.push({ provider: file.provider, fileId: file.fileId, resumed: true });
		} else {
			todo.push(file);
		}
	}
	return { todo, skipped };
}

async function fetchBytes(url) {
	let res;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	} catch (e) {
		const cause = e?.cause?.code || e?.cause?.message || e?.message || e;
		throw new Error(`fetch failed ${url}: ${cause}`);
	}
	if (!res.ok) throw new Error(`fetch ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

/** One progress patch per distinct blob, so a tight loop does not flood the app. */
export function makeVisionProgressReporter(jobId, deps) {
	let lastKey = "";
	return (blob) => {
		if (!blob || typeof blob !== "object") return;
		const key = `${blob.progress ?? ""}|${blob.message ?? ""}|${blob.value ?? ""}|${blob.max ?? ""}`;
		if (key === lastKey) return;
		lastKey = key;
		return deps.patchJob({
			jobId,
			status: "running",
			claimed_by: deps.instanceId,
			progress: blob,
		});
	};
}

/**
 * Run one vision job. Resolves `{ handled: false }` for any other tool, else
 * `{ handled: true, result }` once the done patch was sent. Throws on failure;
 * the caller patches `error`.
 *
 * deps: { patchJob(body), instanceId, appBaseUrl, controlToken,
 *         withGpu?(fn) — the controller stops Chrome, Comfy and llama around
 *         a segment embed; the thin server runs it as is,
 *         saveRetry? — patchUntilAnswered's deps (tests) }
 */
export async function runVisionTool(job, deps) {
	const tool = String(job?.tool ?? "");
	if (!isVisionDispatchTool(tool)) return { handled: false };
	const jobId = job.jobId;
	const args = job.args ?? {};
	const patchJob = deps.patchJob;
	const instanceId = deps.instanceId;
	const withGpu = typeof deps.withGpu === "function" ? deps.withGpu : (fn) => fn();
	/** A save or the last write: sent again while the app does not answer. Progress lines go out once. */
	const save = (body) => patchUntilAnswered(patchJob, body, deps.saveRetry);
	const done = async (result) => {
		const reply = await save({ jobId, status: "done", result });
		// Unwritten, the row would sit at "running" with no beat until the app
		// called it stalled. Thrown, the job is offered again and ends from
		// what is saved.
		if (isUnansweredPatch(reply)) {
			throw new Error(`the finished result did not reach the app${reply?.error ? `: ${reply.error}` : ""}`);
		}
		return { handled: true, result };
	};
	const savedMomentFrames = (file) =>
		existingMomentFrames({
			appBaseUrl: deps.appBaseUrl,
			controlToken: deps.controlToken,
			instanceId,
			jobId,
			file,
		});
	const patchMomentChunk = async (chunk) => {
		if (!chunk) return;
		const reply = await save({
			jobId,
			status: "running",
			claimed_by: instanceId,
			momentChunk: chunk,
		});
		if (reply?.saved !== true) {
			throw new Error(typeof reply?.error === "string" ? reply.error : "the app did not save the moments");
		}
	};
	/** Record a finished file on the job row so an adopter can skip it. */
	const doneFiles = [];
	const noteFileDone = (file, extra = {}) => {
		const key = fileKey(file);
		if (!key || doneFiles.some((f) => fileKey(f) === key)) return;
		doneFiles.push({ provider: file.provider, fileId: file.fileId });
		return save({
			jobId,
			status: "running",
			claimed_by: instanceId,
			result: { partial: true, doneFiles: [...doneFiles] },
			...extra,
		});
	};

	if (tool === "source_embed_cards") {
		// Card texts to vectors on the CPU: seconds for a full job, no card to
		// hand over and nothing to save before the result. Test seam: a stub
		// embedder as deps.embedTexts.
		const { runEmbedCards } = await import("./embed-cards.mjs");
		return done(await runEmbedCards(args, { embedTexts: deps.embedTexts }));
	}

	if (tool === "queue_qc_render") {
		const { runQcOnVideo } = await import("./qc-job.mjs");
		const url = String(args.videoUrl ?? args.trimmed_video_url ?? "");
		if (!url) throw new Error("videoUrl is required");
		const bytes = await fetchBytes(url);
		const out = await runQcOnVideo({
			videoBytes: bytes,
			uploadUrl: job.uploadUrl ?? null,
			times: args.times,
			question: args.question,
			beats: args.beats,
			brandTerms: args.brandTerms,
			expect: args.expect,
		});
		return done({
			...out,
			queueItemId: args.queueItemId ?? args.id ?? null,
		});
	}

	if (tool === "media_understand") {
		if (args.clipTimeline === true) {
			const { runVisionClipTimeline } = await import("./vision-clip-timeline.mjs");
			const report = makeVisionProgressReporter(jobId, deps);
			// Frames of a library file resume from its saved moments and are saved as they come.
			const file = momentFile(args.file);
			const out = await runVisionClipTimeline({
				videoUrl: args.videoUrl ?? args.trimmed_video_url,
				...(file ? { file: { provider: file.provider, fileId: file.fileId } } : {}),
				times: args.times,
				everySec: args.everySec,
				windows: args.windows,
				keepImages: args.keepImages !== false,
				uploadUrl: job.uploadUrl ?? null,
				existing: file ? await savedMomentFrames(file) : undefined,
				onMoments: file ? (frames) => patchMomentChunk(momentChunk(file, frames)) : undefined,
				onProgress: (info) => {
					const pct = info.total > 0 ? Math.round((info.done / info.total) * 100) : 0;
					report({ progress: pct, message: info.message, value: info.done, max: info.total });
				},
			});
			return done({ ok: true, ...out, visionReady: true });
		}
		const { runVisionUnderstand } = await import("./vision-job.mjs");
		const out = await runVisionUnderstand({
			mode: args.mode,
			question: args.question,
			omitMinor: args.__omitMinor === true,
			images: args.images,
			videoUrl: args.videoUrl ?? args.trimmed_video_url,
			times: args.times,
			uploadUrl: job.uploadUrl ?? null,
		});
		return done(out);
	}

	if (tool === "source_index_vision") {
		const runVisionIndex =
			typeof deps.runVisionIndex === "function"
				? deps.runVisionIndex
				: (await import("./vision-index.mjs")).runVisionIndex;
		const report = makeVisionProgressReporter(jobId, deps);
		const { todo, skipped } = splitResumedFiles(args.files, args.resume);
		if (skipped.length) {
			console.log(`[vision] ${jobId} resume: skipping ${skipped.length} indexed file(s)`);
		}
		doneFiles.push(...skipped.map((f) => ({ provider: f.provider, fileId: f.fileId })));
		// How far the saved rows reach goes on the job row only after the save
		// worked, and never past a refused one, so the next holder cannot skip a
		// hole. A chunk saved without its note is redone and replaced by the
		// next holder (makeIndexSaver).
		let refused = false;
		const out = await runVisionIndex(
			{ ...args, files: todo },
			report,
			async (chunk, reach) => {
				const saved = await save({
					jobId,
					status: "running",
					claimed_by: instanceId,
					visionChunk: chunk,
				});
				if (saved?.saved !== true) {
					refused = true;
					return false;
				}
				if (!refused && reach) {
					const key = fileKey(chunk);
					await save({
						jobId,
						status: "running",
						claimed_by: instanceId,
						result: {
							partial: true,
							doneFiles: [...doneFiles],
							...(reach.stills !== null ? { doneStills: { [key]: reach.stills } } : {}),
							...(reach.text !== null ? { doneText: { [key]: reach.text } } : {}),
							...(reach.counts ? { doneCounts: { [key]: reach.counts } } : {}),
						},
					});
				}
				return true;
			},
			(summary) => (refused ? undefined : noteFileDone(summary)),
		);
		return done({
			...out,
			ok: out.ok || skipped.length > 0,
			files: [...skipped, ...(out.files ?? [])],
		});
	}

	if (tool === "source_index_moments") {
		const { runVisionMoments } = await import("./vision-moments.mjs");
		const out = await runVisionMoments({
			files: args.files,
			uploadUrl: job.uploadUrl ?? null,
			loadExisting: (file) => savedMomentFrames(file),
			saveMoments: (file, frames) => patchMomentChunk(momentChunk(file, frames)),
			onProgress: makeVisionProgressReporter(jobId, deps),
		});
		return done(out);
	}

	if (tool === "source_index_speakers") {
		const run =
			typeof deps.runSpeakerIndex === "function"
				? deps.runSpeakerIndex
				: (await import("./speakers.mjs")).runSpeakerIndex;
		// Each file's voices and turns go to the app as soon as the file is
		// done (speakerChunk), and only then is it listed in doneFiles, so a box
		// that adopts the job skips it (args.resume). A file the app did not
		// save, or one that failed here, rides in the done result as before.
		const { todo, skipped } = splitResumedFiles(args.files, args.resume);
		if (skipped.length) {
			console.log(`[vision] ${jobId} resume: skipping ${skipped.length} file(s) with saved voices`);
		}
		doneFiles.push(...skipped.map((f) => ({ provider: f.provider, fileId: f.fileId })));
		// Inside a file, the people count and each separated piece of its sound
		// are saved as they are done (speakerPart) and read back by whichever
		// box runs the file next, so a long file resumes where it stopped.
		const partsFor = (file) => ({
			load: async () => {
				const q = new URLSearchParams({ jobId: String(jobId), instanceId: String(instanceId ?? ""), provider: file.provider, fileId: file.fileId });
				const res = await fetch(`${deps.appBaseUrl}/api/worker/speaker-parts?${q}`, {
					headers: { Authorization: `Bearer ${deps.controlToken}` },
					signal: AbortSignal.timeout(30_000),
				});
				if (!res.ok) return null;
				const body = await res.json().catch(() => null);
				return body?.ok === true ? (body.parts ?? null) : null;
			},
			save: async (kind, idx, stamp, payload) => {
				await save({
					jobId,
					status: "running",
					claimed_by: instanceId,
					speakerPart: { provider: file.provider, fileId: file.fileId, kind, idx, stamp, payload },
				});
			},
		});
		const speakerDeps = typeof deps.runSpeakerIndex === "function" || !deps.appBaseUrl ? undefined : { partsFor };
		const onSpeakerFile = async (file, entry) => {
			if (!entry?.ok) return entry;
			const reply = await save({ jobId, status: "running", claimed_by: instanceId, speakerChunk: entry });
			if (reply?.saved !== true) return entry;
			await noteFileDone(file);
			return {
				ok: true,
				saved: true,
				provider: file.provider,
				fileId: file.fileId,
				people: entry.people,
				voices: (entry.voices ?? []).length,
				turns: (entry.turns ?? []).length,
			};
		};
		const out = await run({ ...args, files: todo }, makeVisionProgressReporter(jobId, deps), onSpeakerFile, ...(speakerDeps ? [speakerDeps] : []));
		return done({
			...out,
			ok: out.ok || skipped.length > 0,
			files: [...skipped, ...(out.files ?? [])],
		});
	}

	if (tool === "source_index_segments" || tool === "source_search_vision") {
		const { runSegmentIndex, runSegmentQuery, resumeWindowList, SEGMENT_MODEL } = await import("./segment-embed.mjs");
		if (tool === "source_search_vision") {
			const out = await withGpu(() => runSegmentQuery(args));
			return done(out);
		}
		const { todo, skipped } = splitResumedFiles(args.files, args.resume);
		if (skipped.length) {
			console.log(`[vision] ${jobId} resume: skipping ${skipped.length} embedded file(s)`);
		}
		const report = makeVisionProgressReporter(jobId, deps);
		// Windows go to the app every SEGMENT_SAVE_EVERY (segmentChunk,
		// incremental) and the row's running result lists the starts saved so
		// far as doneWindows, so a box that takes the job over resumes inside
		// the file (lib/fleet/vision-replica.ts, resumeWindowList). The last
		// save of a file is marked complete and flips its index row to done.
		let fileIndex = 0;
		let currentKey = "";
		let savedStarts = [];
		let pending = [];
		const saveWindows = async (file, durationSec, complete) => {
			const windows = pending;
			pending = [];
			if (!windows.length && !complete) return;
			const reply = await save({
				jobId,
				status: "running",
				claimed_by: instanceId,
				result: {
					partial: true,
					doneFiles: [...doneFiles],
					doneWindows: { [fileKey(file)]: [...savedStarts, ...windows.map((w) => w.t0)] },
				},
				segmentChunk: {
					provider: file.provider,
					fileId: file.fileId,
					durationSec,
					model: SEGMENT_MODEL,
					windows,
					incremental: true,
					complete,
				},
			});
			if (reply?.saved !== true) {
				const err = new Error(typeof reply?.error === "string" ? reply.error : "the app did not save the segment windows");
				err.stopPass = true;
				throw err;
			}
			savedStarts.push(...windows.map((w) => w.t0));
		};
		const out = await withGpu(() =>
			runSegmentIndex(
				{ ...args, files: todo },
				{
					// Test seam: a fake embedder in place of the real one.
					indexOne: typeof deps.segmentIndexOne === "function" ? deps.segmentIndexOne : undefined,
					onWindow: async ({ file, window, index, total, durationSec }) => {
						if (fileKey(file) !== currentKey) {
							currentKey = fileKey(file);
							savedStarts = resumeWindowList(args.resume, file);
							pending = [];
						}
						pending.push(window);
						const share = total > 0 ? (index + 1) / total : 1;
						await report({
							progress: Math.round(((fileIndex + share) / Math.max(1, todo.length)) * 100),
							message: `${file.name || file.fileId}: window ${index + 1}/${total} (t=${Math.round(window.t0)}s)`,
							value: index + 1,
							max: total,
						});
						if (pending.length >= SEGMENT_SAVE_EVERY) await saveWindows(file, durationSec, false);
					},
					// The file's last windows, marked complete; the done result
					// then carries only the summary (chunked: true).
					onFile: async (file) => {
						if (fileKey(file) !== currentKey) {
							currentKey = fileKey(file);
							savedStarts = resumeWindowList(args.resume, file);
							pending = [];
						}
						await saveWindows(file, file.durationSec, true);
						fileIndex += 1;
						currentKey = "";
						await noteFileDone(file);
						return true;
					},
				},
			),
		);
		return done({
			...out,
			ok: out.ok || skipped.length > 0,
			files: [...skipped, ...(out.files ?? [])],
		});
	}

	return { handled: false };
}
