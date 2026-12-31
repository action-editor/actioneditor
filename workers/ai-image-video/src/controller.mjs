/**
 * controller.mjs — Entry point for the SaladCloud headless worker.
 *
 * Boots the Playwright context pool + Express HTTP surface, then idles: the
 * per-user pages drive everything themselves (the relay drains mcp_jobs; the
 * REST shim invokes the in-page bridge). We only sweep idle contexts and shut
 * down cleanly.
 */

import { existsSync } from "node:fs";
import { nvidiaDriverVersion } from "./nvidia-smi.mjs";
import { guardedFetch } from "./box-guards.mjs";
import { resolveLlmTier } from "./llm-tier.mjs";
import { startBootProbe } from "./boot-probe.mjs";
import { getImagePayloadStatus } from "./image-payload.mjs";
import { startImagePayload as startImagePayloadLoop } from "./image-payload.mjs";
import { config, assertConfig } from "./config.mjs";
import { mirrorBases } from "./model-mirror.mjs";
import { ContextPool, poolEvent } from "./context-pool.mjs";
import { startGpuGate } from "./gpu-gate.mjs";
import { createRestApp, onControlWake } from "./rest.mjs";
import { getGpuMode, switchToChrome, switchToComfy, switchToIdle, switchToLlm } from "./gpu-mode-state.mjs";
import {
	chromeOpenFailure,
	noteChromeOpenFailure,
	noteChromeOpenSuccess,
} from "./chrome-open-error.mjs";
import { completeLlm, isLlmPinned, languageModeBlocked, llmBinariesPresent, llmWeightsPresent, setLlmWanted, stopLlm } from "./llm-runtime.mjs";
import { isQwen38TextTool, runQwen38TextJob } from "./text-llm-job.mjs";
import { createWritingLine, isPageLanguageTool, runLanguageJobInPage, runsInPage } from "./page-language-job.mjs";
import { gpuGateStatus, whenGpuGateSettled } from "./gpu-gate.mjs";
import {
	browserEditorReady,
	kokoroWeightsPresent,
	whisperWeightsPresent,
} from "./browser-editor-ready.mjs";
import { comfyAlive, comfyBusy, freeComfy, runLockedWorkflow, stopComfy, writeComfyInput } from "./comfy-runtime.mjs";
import { wrapLockedWorkflow } from "./comfy-progress.mjs";
import { runMeshJob, runProductMeshJob, runSceneJob, STILL_TIMEOUT_MS } from "./comfy-jobs.mjs";
import { interviewResult, runInterviewJob } from "./interview-job.mjs";
import { runStillJob, uploadStillKeepers } from "./still-job.mjs";
import { runUpscaleJob } from "./upscale-job.mjs";
import { uploadJobArtifact, stillCacheClient } from "./artifact-upload.mjs";

/**
 * A finished render that cannot be uploaded is a failed job, not a done one
 * with no video: the old path reported done with url null (job a5fceadd,
 * 2026-11-04, whose upload link had expired after 31 minutes).
 */
import { sceneResult, uploadRefused } from "./scene-result.mjs";
import { cancelJob, jobSignal, runWithJobCancel, throwIfJobCancelled } from "./job-cancel.mjs";
import { runTranslateJob, TRANSLATE_JOB_TOOL } from "./translate-box.mjs";
import {
	bakeSetCuboid,
	bakePictures,
	bakeSources,
	ceilingStrip,
	facesToEdit,
	fillWallPrompt,
	leftOut,
	refsForFace,
	rectifyWallPrompt,
	studioPhotoFor,
	studioRoomPrompt,
	taggedPhotos,
	upsertFacePhoto,
} from "./set-cuboid.mjs";
import { bakeObjectGlb } from "./object-bake.mjs";
import { llmVisionReady } from "./llm-runtime.mjs";
import { bundlesForComfyJob, bundleReady, composeBundleId, composeWorkflowName } from "./comfy-bundle-status.mjs";
import { claimV2FromPending, createClaimV2Client, leaseEpochOf, withLeaseEpoch } from "./claim-v2-client.mjs";
import {
	CLAIM_FETCH_TIMEOUT_MS,
	CLAIM_V2_RETRY_MS,
	COMFY_BEAT_MS,
	COMFY_LANES,
	SIDECAR_BEAT_MS,
	claimBudget,
	claimDue,
	claimPlan,
	comfyClaimReady,
	controllerRunnerKind,
	describePlan,
	emptyClaim,
	hintedJobs,
	hintedLanes,
	leaseStateAction,
	missingBundles,
	packComfyJobCount,
	planKey,
	v1SidecarJobs,
} from "./controller-claims.mjs";
import { boxIdle, boxReport, handsOverWork, nextPollMs, shouldRecycleLeftoverChromeForComfy } from "./drain-policy.mjs";
import {
	answerWithinMs,
	createQuiet,
	createQuietLoop,
	isLastWrite,
	isUnansweredPatch,
	patchUntilAnswered,
	START_ANSWER_MS,
	START_RETRY_WAITS_MS,
} from "./wake-cadence.mjs";
import { shouldReportError } from "./salad-job-loop.mjs";
import { drainTimingParams, startTick } from "./drain-timing.mjs";
import {
	getComfyPrefetchStatus,
	prioritizePrefetch,
	requestPrefetch,
	startComfyPrefetch,
	stopComfyPrefetch,
} from "./comfy-prefetch.mjs";
import { comfyCodeReady, getComfyInstallStatus, llmOnlyBox, llmOnlySettled, startComfyInstall } from "./comfy-install.mjs";
import { localRuntimeRev, maybeApplyRuntimePack } from "./runtime-pack.mjs";
import { editorGpuPass, exitRestartsBox, idleExitDue, idleExitMs, runIdleExitCmd } from "./own-cloud.mjs";
import { ensureTextOcrWeights } from "./text-ocr.mjs";
import {
	getLivestreamMode,
	livestreamBinariesPresent,
} from "./livestream-state.mjs";
import { upscaleBinariesPresent } from "./upscale-binaries.mjs";
import { bootStreamSupervisor, stopStream } from "./stream-runtime.mjs";
import { isVisionDispatchTool, runVisionTool } from "./vision-dispatch.mjs";
import { ensureFaceModels } from "./face-models.mjs";
import { faceCompareReady } from "./similarity.mjs";
import { speakersReady } from "./speakers.mjs";
import { installLogFile } from "./log-file.mjs";

/**
 * Platform-wide drain tick: ask the app which users have stranded pending jobs
 * (no live tab/worker) and spin up a context per user, within capacity. Users
 * already being handled are skipped; when at capacity we stop and pick up the
 * rest on a later tick as contexts free.
 *
 * Also carries this instance's heartbeat (id, current background activity, pool
 * size) so the app can coordinate the multi-instance reserve, and drains any
 * reserve-gated `backgroundUsers` the app hands to the elected leader.
 *
 * @param {import('./context-pool.mjs').ContextPool} pool
 * @param {Set<string>} bgUsers  userIds this instance is background-transcribing
 */
async function pendingQueryParams(pool, bgUsers) {
	let bgActive = false;
	for (const uid of [...bgUsers]) {
		if (!pool.has(uid)) {
			bgUsers.delete(uid);
			continue;
		}
		if ((await pool.activeJobsFor(uid)) > 0) bgActive = true;
	}

	const params = new URLSearchParams({
		instanceId: config.instanceId,
		bg: bgActive ? "1" : "0",
		contexts: String(pool.size()),
		maxContexts: String(config.maxContexts),
		// RAM is what bounds how many users and held templates fit here, and the app
		// cannot see it from the outside — every sizing decision it makes about this
		// box (how many editor sessions to send) starts from this number.
		ramGb: String(config.ramGb),
		maxSessionPages: String(config.maxSessionPages),
		sessionPages: String(pool.heldSessionIds().length),
		gpuMode: getGpuMode(),
		livestream: livestreamBinariesPresent() ? "1" : "0",
		livestreamMode: getLivestreamMode(),
	});
	if (config.imageTag) params.set("imageTag", config.imageTag);
	if (config.family) params.set("family", config.family);
	if (config.llmTier) params.set("llmTier", config.llmTier);
	const driver = nvidiaDriverVersion();
	if (driver) params.set("driverVersion", driver);
	if (config.browserEditor) {
		// One flag per tier. The app stamps llm_qwen9b / llm_qwen4b /
		// llm_gemma270m from these and routes language work to the first two.
		const tierReady = browserEditorReady({
			family: "browser-editor",
			tier: config.llmTier,
			gpuPass: editorGpuPass(gpuGateStatus().status),
		}).ok;
		const flag =
			config.llmTier === "qwen9b" ? "qwen9" : config.llmTier === "qwen4b" ? "qwen4" : "llmLight";
		params.set(flag, tierReady ? "1" : "0");
	}
	if (config.browserEditorVision) {
		const visionReady = browserEditorReady({
			kind: "vision",
			gpuPass: gpuGateStatus().status === "pass",
		}).ok;
		if (visionReady) params.set("llmLight", "1");
		params.set("vision", llmVisionReady() ? "1" : "0");
		const indexOnDisk =
			existsSync("/opt/vision-index/dinov2-small.onnx") &&
			existsSync("/opt/vision-index/yolos-tiny.onnx");
		params.set("visionIndex", indexOnDisk ? "1" : "0");
	}
	// CLIP sentence windows and their search in this process (segment-embed.mjs),
	// on a box that has the files; an editor's Chrome embeds with CLIP either way.
	if (existsSync("/opt/vision-index/clip-vit-b32-vision-q8.onnx")) {
		const clipOnDisk =
			existsSync("/opt/vision-index/clip-vit-b32-text-q8.onnx") &&
			existsSync("/opt/vision-index/clip-vit-b32.tokenizer.json");
		params.set("segmentsClip", clipOnDisk ? "1" : "0");
	}
	// AuraFace on disk: the app routes editor_compare_media only to a box that
	// passes face_compare (lib/mcp/tools/editor.ts).
	params.set("faceCompare", faceCompareReady() ? "1" : "0");
	// sherpa-onnx and the two voice models: who is talking (source_index_speakers).
	params.set("speakers", speakersReady() ? "1" : "0");
	if (config.browserEditor || config.browserEditorVision) {
		params.set("stt", whisperWeightsPresent() ? "1" : "0");
		params.set("tts", kokoroWeightsPresent() ? "1" : "0");
	} else if (kokoroWeightsPresent()) {
		// A Comfy box that opens Chrome for renders can narrate too.
		params.set("tts", "1");
	}
	if (config.appVersion) params.set("appVersion", config.appVersion);
	// The last drain tick: total wall time and its slowest step. A stall
	// between a poll and the job it was handed shows up here, not in logs.
	for (const [key, value] of Object.entries(drainTimingParams())) {
		params.set(key, value);
	}
	const chromeOpen = chromeOpenFailure();
	params.set("chromeFailures", String(chromeOpen?.failures ?? 0));
	if (chromeOpen?.message) {
		params.set("chromeError", chromeOpen.message);
		if (chromeOpen.userId) params.set("chromeErrorUser", chromeOpen.userId);
	}
	params.set("comfyReady", comfyCodeReady() ? "1" : "0");
	// This controller can run clip ideas and social copy. Older images omit it.
	params.set("textLlm", "1");
	// And a HighLevel workflow's translation. An older one takes it for a ComfyUI job, so it is not given one.
	params.set("translate", "1");
	const runtimeRev = localRuntimeRev();
	if (runtimeRev) params.set("runtimeRev", runtimeRev);
	params.set("upscale", upscaleBinariesPresent() ? "1" : "0");
	const prefetch = getComfyPrefetchStatus();
	params.set("prefetchRunning", prefetch.running ? "1" : "0");
	if (prefetch.current) params.set("prefetchCurrent", prefetch.current);
	const noLanguage = languageModeBlocked();
	let done = noLanguage
		? prefetch.done.filter((id) => id !== "qwen38-27b")
		: prefetch.done;
	let failed = noLanguage
		? [...new Set([...prefetch.failed, "qwen38-27b"])]
		: prefetch.failed;
	// The language box serves Qwen 3.8 from disk. Report that bundle ready so
	// the fleet keeps llm_qwen38=pass while gpuMode stays llm.
	if (
		(getGpuMode() === "llm" || llmOnlyBox()) &&
		llmWeightsPresent() &&
		!done.includes("qwen38-27b")
	) {
		done = [...done, "qwen38-27b"];
		failed = failed.filter((id) => id !== "qwen38-27b");
	}
	if (done.length) params.set("prefetchDone", done.join(","));
	if (failed.length) params.set("prefetchFailed", failed.join(","));
	return params;
}

/** Record a failed worker-page open and leave Chrome mode when nothing is up. */
async function chromeOpenFailed(pool, userId, error) {
	const message = error?.message ?? String(error);
	noteChromeOpenFailure(message, userId);
	if (pool.size() !== 0) return;
	if (getGpuMode() !== "chrome") return;
	if (getLivestreamMode() !== "off") return;
	// The 9B box stays in Chrome. Idle would unload the model the next text
	// job needs.
	if (config.keepChrome) return;
	await switchToIdle(pool).catch((e) =>
		console.warn("[drain] idle after chrome open failed:", e?.message ?? e),
	);
}

/** GET /pending — scheduler + last_seen write for old images. Must not hang. */
async function fetchWorkerPending(params) {
	let res;
	try {
		res = await fetch(`${config.appBaseUrl}/api/worker/pending?${params}`, {
			headers: { Authorization: `Bearer ${config.controlToken}` },
			signal: AbortSignal.timeout(config.pendingTimeoutMs),
		});
	} catch (e) {
		console.warn("[drain] fetch failed:", e?.message ?? e);
		return null;
	}
	if (!res.ok) {
		console.warn(`[drain] /api/worker/pending -> ${res.status}`);
		return null;
	}
	const body = await res.json().catch(() => null);
	if (!body) {
		return { users: [], backgroundUsers: [], comfyJobs: [], yield: false, prefetchRequests: [] };
	}
	return body;
}

/** Whether the site left this box alone (wake-cadence.mjs). */
const quiet = createQuiet();

/** What the box is doing and would report: read on the box, nobody is asked. */
async function lookAtBox(pool, params) {
	return {
		idle: boxIdle({
			sessionPages: pool.heldSessionIds().length,
			activeJobs: await pool.totalActiveJobs().catch(() => 1),
			claimsHeld: claimV2.held.size,
			writing: writingLine.jobId !== null,
			comfyBusy: comfyBusy(),
			livestreamMode: getLivestreamMode(),
			installing: getComfyInstallStatus().running,
			downloading: getComfyPrefetchStatus().running || getImagePayloadStatus().running,
		}),
		report: boxReport(params),
	};
}

/**
 * The drain's ask for work, every globalDrainIntervalMs. A box with nothing to
 * do adds `quiet=1`, and the site may answer with a time in which the box asks
 * and reports nothing, nor do its open pages. A failed ask, or one that hands
 * it work, brings none.
 */
async function askForWork(pool, bgUsers) {
	// A generation box fetches the face models itself, so a compare can reach
	// one that has run no face job yet.
	if (!config.browserEditor && !config.browserEditorVision) void ensureFaceModels();
	const params = await pendingQueryParams(pool, bgUsers);
	const wish = quiet.ask(await lookAtBox(pool, params));
	for (const [key, value] of Object.entries(wish ?? {})) params.set(key, String(value));
	const pending = await fetchWorkerPending(params);
	quiet.answer(pending, handsOverWork(pending));
	await pool.rest(quiet.left() > 0, [...(pending?.users ?? []), ...(pending?.backgroundUsers ?? [])]);
	return pending;
}

/**
 * Cheap last-seen. 404/401/network fall back to pending so last_seen cannot
 * freeze. None while the box is quiet: the site counts on it for that time.
 */
async function fetchWorkerHeartbeat(pool, bgUsers) {
	if (quiet.silent) return;
	const params = await pendingQueryParams(pool, bgUsers);
	try {
		const res = await fetch(`${config.appBaseUrl}/api/worker/heartbeat?${params}`, {
			headers: { Authorization: `Bearer ${config.controlToken}` },
			signal: AbortSignal.timeout(config.pendingTimeoutMs),
		});
		if (res.ok) return;
		if (res.status === 404 || res.status === 401) {
			console.warn(
				`[heartbeat] /api/worker/heartbeat -> ${res.status}, falling back to pending`,
			);
			await reportThroughPending(pool, bgUsers);
			return;
		}
		console.warn(`[heartbeat] /api/worker/heartbeat -> ${res.status}`);
	} catch (e) {
		console.warn("[heartbeat] fetch failed, falling back to pending:", e?.message ?? e);
		await reportThroughPending(pool, bgUsers);
	}
}

/**
 * A report by way of /pending. It does not wish for quiet, which ends the
 * site's side of one: the quiet time an ask under way brings back is not taken.
 */
async function reportThroughPending(pool, bgUsers) {
	if (quiet.silent) return;
	quiet.end();
	await fetchWorkerPending(await pendingQueryParams(pool, bgUsers));
}

/**
 * The wait before the next drain poll. A box whose Chrome slots are all
 * running jobs, or whose card is on a Comfy prompt, cannot take more work,
 * so it polls at BUSY_POLL_MS instead of every globalDrainIntervalMs; each
 * poll runs the app's pending scan. Heartbeats keep their own timer.
 */
async function busyDrainIntervalMs(pool) {
	const base = config.globalDrainIntervalMs;
	try {
		if (comfyBusy()) return Math.max(base, config.busyDrainIntervalMs);
		const running = (await pool.totalActiveJobs()) > 0;
		return nextPollMs({
			active: running ? pool.size() : 0,
			capacity: config.maxContexts,
			baseMs: base,
			busyMs: config.busyDrainIntervalMs,
		});
	} catch {
		return base;
	}
}

/** One drain tick, timed step by step so the next poll can report the slowest. */
/** `handed`: the site's last answer gave this box work. */
const idleExitState = { lastBusyAt: 0, handed: false };

/** The clip ideas or social copy this machine's page is writing, on a person's own machine, or a workflow's translation. */
const writingLine = createWritingLine();

/**
 * A user's own RunPod/Modal box stops itself when nothing has run for
 * WORKER_IDLE_EXIT_MS. Unset (Clore, Salad, AWS) = never.
 */
async function maybeIdleExit(pool) {
	const limitMs = idleExitMs();
	if (!limitMs) return;
	const chromeJobs = await pool.totalActiveJobs().catch(() => 1);
	const busy =
		pool.heldSessionIds().length > 0 || chromeJobs > 0 || writingLine.jobId !== null || comfyBusy() || getLivestreamMode() === "live";
	if (!idleExitDue({ busy, now: Date.now(), state: idleExitState, limitMs })) return;
	console.log(`[idle-exit] nothing ran for ${Math.round(limitMs / 60000)} min; stopping`);
	poolEvent("idle-exit", { limitMs });
	await stopComfy().catch(() => {});
	runIdleExitCmd();
	process.exit(0);
}

async function globalDrainTick(pool, bgUsers) {
	const tick = startTick();
	idleExitState.handed = false;
	try {
		await drainTickSteps(pool, bgUsers, tick);
	} finally {
		// A job that ran in this turn is over before maybeIdleExit looks at what runs.
		if (idleExitState.handed) idleExitState.lastBusyAt = Date.now();
		tick.finish();
	}
}

async function drainTickSteps(pool, bgUsers, tick) {
	const pending = await askForWork(pool, bgUsers);
	tick.mark("pending");
	if (!pending) return;
	const {
		users,
		backgroundUsers,
		comfyJobs,
		editorSessions,
		yield: yieldRequested,
		prefetchRequests,
		runtimeRev,
	} = pending;
	// A tick that stalls names the jobs it was handed (drain-timing.mjs).
	tick.handed((comfyJobs ?? []).map((job) => job?.jobId));
	// Claim v2 for this box's Comfy and sidecar lanes (controller-claims.mjs).
	// Without `claimV2` in the reply every group stays "v1": comfyJobs, as before.
	const v2Plan = claimPlanFor(pending);
	for (const bundle of prefetchRequests ?? []) {
		requestPrefetch(bundle);
	}

	try {
		// A writing job counts from its start: its page may still be opening.
		const packChromeJobs = Math.max(await pool.totalActiveJobs(), writingLine.jobId === null ? 0 : 1);
		await maybeApplyRuntimePack({
			wantedRev: runtimeRev,
			appBaseUrl: config.appBaseUrl,
			controlToken: config.controlToken,
			instanceId: config.instanceId,
			comfyBusy: comfyBusy(),
			comfyInstallRunning: getComfyInstallStatus().running,
			comfyInstallFailed: Boolean(getComfyInstallStatus().error),
			livestreamLive: getLivestreamMode() === "live",
			chromeJobs: packChromeJobs,
			comfyJobs: packComfyJobCount(comfyJobs, claimV2.held.size),
			onApplied: async () => {
				// The pack restarts Chrome with the controller; what the box read
				// first is the clue when a page's job dies with it (2026-11-19).
				poolEvent("pack-restart", {
					chromeJobs: packChromeJobs,
					contexts: pool.size(),
					deviceIds: pool.deviceIds(),
				});
				await stopComfy().catch(() => {});
				process.exit(process.env.WORKER_BOOT === "1" ? 75 : 0);
			},
		});
	} catch (e) {
		console.warn("[runtime-pack]", e?.message ?? e);
	}
	tick.mark("runtime-pack");

	idleExitState.handed = handsOverWork(pending);
	if (!idleExitState.handed) await maybeIdleExit(pool);

	if (getLivestreamMode() === "live") {
		return;
	}

	const interactive = users ?? [];
	const chromeUsers = interactive.filter((u) => u.jobClass !== "llm_interactive");
	const waitingForUsers = interactive.length > 0;

	// Yield at job boundaries: if interactive work is waiting, close any
	// background context that is not mid-job so the slot frees. An in-flight
	// transcription is left to finish (killing Whisper mid-file wastes the
	// download); the next tick then yields.
	let bgInFlight = false;
	if (waitingForUsers) {
		for (const uid of [...bgUsers]) {
			if (!pool.has(uid)) {
				bgUsers.delete(uid);
				continue;
			}
			if ((await pool.activeJobsFor(uid)) > 0) {
				bgInFlight = true;
				continue;
			}
			console.log(
				`[drain] yielding background ctx ${uid} so interactive work can run`,
			);
			try {
				await pool.close(uid);
			} catch (e) {
				console.warn(`[drain] yield ${uid} failed:`, e?.message ?? e);
				continue;
			}
			bgUsers.delete(uid);
		}
	}
	tick.mark("yield-background");

	// Interactive users first — they always take priority over background work.
	// Do not run them in parallel with an in-flight background job even if the
	// pool has spare contexts: finish the current item, then drain all user
	// jobs, then resume background.
	if (!bgInFlight) {
		const llmReady = bundleReady("qwen38-27b");
		const llmUsers = interactive.filter((u) => u.jobClass === "llm_interactive");
		if (llmUsers.length > 0 && llmReady && !languageModeBlocked()) {
			try {
				await switchToLlm(pool, { waitReady: false });
			} catch (e) {
				console.warn("[drain] llm switch failed:", e?.message ?? e);
			}
		}
		const drainUsers =
			getGpuMode() === "llm"
				? interactive
				: chromeUsers.length > 0
					? chromeUsers
					: interactive;
		// Nobody this reply names loses their page to somebody else it names.
		const named = new Set(
			[...interactive, ...(backgroundUsers ?? []), ...(editorSessions ?? []), ...(comfyJobs ?? [])].map((item) => item?.userId),
		);
		let roomToFind = true;
		for (const u of drainUsers) {
			if (pool.has(u.userId)) {
				// The app only marks a user stalled when their work has been pending
				// far past the point a working context would have claimed it. Holding
				// the slot is then worse than not having one: the app treats the user
				// as covered, so nothing else picks the jobs up either.
				if (!u.stalled) continue; // already draining this user
				if ((await pool.activeJobsFor(u.userId)) > 0) continue;
				// Work for another pipeline than the one open there: pool.ensure opens it in that page
				// and leaves the person's edits up. Otherwise the page is stuck and starts over.
				if (!u.pipelineId || u.pipelineId === pool.pipelineOf(u.userId)) {
					console.warn(
						`[drain] ctx ${u.userId} holds a slot but has not claimed ${u.pendingCount} pending job(s) — recycling`,
					);
					try {
						if (!(await pool.close(u.userId))) continue; // exporting, or an edit did not save
					} catch (e) {
						console.warn(`[drain] recycle ${u.userId} failed:`, e?.message ?? e);
						continue;
					}
				}
			}
			if (!u.authorizeUrl) {
				console.warn(`[drain] ${u.userId} missing authorizeUrl — refusing to mint`);
				continue;
			}
			try {
				if (process.env.WORKER_NO_CHROME === "1") {
					console.log(`[drain] skip Chrome for ${u.userId} — this image is Comfy and SVG only`);
					continue;
				}
				if (llmOnlyBox()) {
					console.log(`[drain] skip Chrome for ${u.userId} — language box, Qwen 3.8 holds the card`);
					continue;
				}
				// Every slot taken: somebody else's idle page makes way, the one unused longest first.
				// With none to close this tick, the next person is looked at: theirs may be open already.
				if (!pool.has(u.userId) && pool.size() >= config.maxContexts) {
					roomToFind = roomToFind && (await pool.makeRoom(named));
					if (!roomToFind) continue;
				}
				if (getGpuMode() !== "llm") {
					await switchToChrome().catch(() => {});
				}
				await pool.ensure({
					userId: u.userId,
					authorizeUrl: u.authorizeUrl,
					pipelineId: u.pipelineId ?? null,
					waitMs: 0,
				});
				noteChromeOpenSuccess();
				console.log(`[drain] spun up context for ${u.userId} (${u.pendingCount} pending)`);
			} catch (e) {
				console.warn(`[drain] ensure ${u.userId} failed:`, e?.message ?? e);
				if (e?.status === 503) continue; // busy, not broken: the next tick asks again
				await chromeOpenFailed(pool, u.userId, e);
			}
		}
	}

	tick.mark("open-contexts");

	if (yieldRequested) {
		for (const u of interactive) {
			if (!u.yield) continue;
			if (!pool.has(u.userId)) continue;
			if ((await pool.activeJobsFor(u.userId)) > 0) continue;
			console.log(`[drain] yielding ctx ${u.userId} (fair queue)`);
			try {
				await pool.close(u.userId);
			} catch (e) {
				console.warn(`[drain] yield ${u.userId} failed:`, e?.message ?? e);
			}
		}
	}

	tick.mark("yield");

	// Editor sessions whose work is pinned to this fleet. These jobs are invisible
	// to the normal drain on purpose — a session's project only exists in the realm
	// holding it — so the page has to be opened before the job can be claimed at
	// all. One page per session, inside that user's existing context.
	if (process.env.WORKER_NO_CHROME !== "1" && getLivestreamMode() === "off" && getGpuMode() !== "llm") {
		await pool.reapHibernatedSessionPages().catch(() => {});
		for (const s of editorSessions ?? []) {
			if (!s?.sessionId || !s.authorizeUrl) continue;
			try {
				await switchToChrome().catch(() => {});
				await pool.ensureSessionPage({
					userId: s.userId,
					authorizeUrl: s.authorizeUrl,
					sessionId: s.sessionId,
					pipelineId: s.pipelineId ?? null,
					contextAuthorizeUrl: s.contextAuthorizeUrl ?? null,
				});
				noteChromeOpenSuccess();
			} catch (e) {
				console.warn(
					`[drain] editor session ${s.sessionId} failed:`,
					e?.message ?? e,
				);
				await chromeOpenFailed(pool, s.userId, e);
			}
		}
	}

	tick.mark("editor-sessions");

	const sidecarJobs = (comfyJobs ?? []).filter(
		(job) =>
			job.tool === "queue_qc_render" ||
			job.tool === "media_understand" ||
			job.tool === "source_index_vision" ||
			job.tool === "source_index_moments" ||
			job.tool === "source_index_segments" ||
			job.tool === "source_search_vision" ||
			job.tool === "source_index_speakers" ||
			job.tool === "set_generate_room" ||
			job.tool === "object_bake_blender" ||
			job.tool === "object_edit_mesh" ||
			job.tool === TRANSLATE_JOB_TOOL ||
			isQwen38TextTool(job.tool),
	);
	const { partitionVisionSidecars } = await import("./vision-queue.mjs");
	const chromeActive = await pool.totalActiveJobs();
	tick.mark("page-jobs");
	const { wait: visionWaiting, run: sidecarRun } = partitionVisionSidecars(
		v1SidecarJobs(sidecarJobs, v2Plan.sidecar),
		chromeActive,
	);
	if (visionWaiting.length > 0) {
		console.log(
			`[drain] ${visionWaiting.length} vision job(s) waiting for ${chromeActive} chrome edit(s)`,
		);
	}
	if (
		sidecarRun.some(
			(j) =>
				j.tool === "queue_qc_render" ||
				j.tool === "media_understand" ||
				j.tool === "source_index_moments",
		) &&
		llmVisionReady() &&
		getLivestreamMode() !== "live" &&
		getGpuMode() !== "comfy"
	) {
		pool.reapOrphans?.();
		try {
			await switchToLlm(pool, { waitReady: false, withMmproj: true });
		} catch (e) {
			const message = e?.message ?? String(e);
			if (message.includes("chrome jobs in-flight")) {
				console.log("[drain] vision still waiting — chrome edit in flight");
				for (let i = sidecarRun.length - 1; i >= 0; i--) {
					if (
						sidecarRun[i].tool === "queue_qc_render" ||
						sidecarRun[i].tool === "media_understand" ||
						sidecarRun[i].tool === "source_index_moments" ||
						sidecarRun[i].tool === "source_index_segments" ||
						sidecarRun[i].tool === "source_search_vision"
					) {
						sidecarRun.splice(i, 1);
					}
				}
			} else {
				console.warn("[drain] qc llm switch failed:", message);
			}
		}
	}
	tick.mark("vision-switch");
	for (const job of sidecarRun) {
		if (getLivestreamMode() === "live") break;
		const run = () =>
			runWithJobCancel(job.jobId, () => runSidecarJob(job, pool)).catch((e) =>
				console.warn("[drain] sidecar failed:", e?.message ?? e),
			);
		// With no graphics card a person's own machine writes for many minutes: waited for here, an
		// edit's page would not open until it was done. A translation needs neither the card nor a page.
		if (job.tool === TRANSLATE_JOB_TOOL || (process.env.OWN_CLOUD_HOST && runsInPage(job))) writingLine.start(job.jobId, run);
		else await run();
	}
	if (v2Plan.sidecar === "v2") await claimSidecarJobs(pool, v2Plan, comfyJobs);
	tick.mark("sidecar-jobs");

	const comfyQueue = (v2Plan.comfy === "v1" ? (comfyJobs ?? []) : []).filter((job) => {
		if (sidecarJobs.includes(job)) return false;
		if (!comfyCodeReady()) {
			console.log(
				`[drain] hold ${job.tool} ${job.jobId ?? ""} until first-boot Comfy install finishes`,
			);
			return false;
		}
		const needed = bundlesForComfyJob(job);
		const missing = needed.filter((bundle) => !bundleReady(bundle));
		if (missing.length === 0) return true;
		for (const bundle of missing) prioritizePrefetch(bundle);
		console.log(
			`[drain] hold ${job.tool} ${job.jobId ?? ""} until ${missing.join(",")} is on disk`,
		);
		return false;
	});
	if (
		shouldRecycleLeftoverChromeForComfy({
			comfyJobCount: comfyQueue.length,
			chromeUserCount: chromeUsers.length,
			poolSize: pool.size(),
			livestreamMode: getLivestreamMode(),
		})
	) {
		console.warn(
			`[drain] leftover Chrome (${pool.size()} ctx) while Comfy jobs wait — recycling`,
		);
		await pool.shutdown().catch((e) =>
			console.warn("[drain] leftover Chrome recycle failed:", e?.message ?? e),
		);
	}
	if (
		comfyQueue.length > 0 &&
		(await pool.totalActiveJobs()) === 0 &&
		!isLlmPinned() &&
		getGpuMode() !== "llm"
	) {
		try {
			await switchToComfy(pool);
			// One prompt per GPU. If another 3090 already claimed this clip,
			// keep walking until this box owns one.
			let started = false;
			let gpuAlreadyBusy = false;
			for (const job of comfyQueue) {
				if (comfyBusy()) {
					gpuAlreadyBusy = true;
					break;
				}
				const outcome = await runWithJobCancel(job.jobId, () => runComfyJob(job, pool));
				if (outcome?.skipped) continue;
				started = true;
				break;
			}
			if (!started && !gpuAlreadyBusy) {
				await switchToIdle(pool).catch((e) =>
					console.warn("[drain] idle after unclaimed comfy queue failed:", e?.message ?? e),
				);
			}
		} catch (e) {
			console.warn("[drain] comfy switch failed:", e?.message ?? e);
		}
	}
	// On claim v2 the Comfy group claims instead (comfyQueue is empty then).
	const comfyClaimable = v2Plan.comfy === "v2" ? hintedJobs(comfyJobs, v2Plan.comfyLanes) : [];
	if (comfyClaimable.length > 0 && claimDue({ hinted: comfyClaimable, lastEmpty: claimV2.lastEmpty.comfy })) {
		await claimComfyJob(pool, v2Plan, comfyClaimable, chromeUsers.length);
	}

	tick.mark("comfy");

	// Reserve-gated background users. The app only hands these over when the
	// interactive queue is empty; we still refuse to start a new background
	// context while users are waiting (in case a stale grant arrives).
	if (process.env.WORKER_NO_CHROME !== "1" && config.backgroundDrain && !waitingForUsers && getGpuMode() !== "llm") {
		for (const u of backgroundUsers ?? []) {
			if (pool.has(u.userId)) {
				bgUsers.add(u.userId);
				continue;
			}
			if (pool.size() >= config.maxContexts) break; // keep room for users
			if (!u.authorizeUrl) {
				console.warn(`[drain] background ${u.userId} missing authorizeUrl`);
				continue;
			}
			if (process.env.WORKER_NO_CHROME === "1" || llmOnlyBox()) {
				console.log(`[drain] skip background Chrome for ${u.userId} — no Chrome on this box`);
				continue;
			}
			try {
				await switchToChrome().catch(() => {});
				await pool.ensure({
					userId: u.userId,
					authorizeUrl: u.authorizeUrl,
					pipelineId: u.pipelineId ?? null,
				});
				noteChromeOpenSuccess();
				bgUsers.add(u.userId);
				console.log(`[drain] background context for ${u.userId} (${u.pendingCount} pending)`);
			} catch (e) {
				console.warn(`[drain] background ensure ${u.userId} failed:`, e?.message ?? e);
				await chromeOpenFailed(pool, u.userId, e);
			}
		}
	}

	tick.mark("background");

	// The Qwen 9B box does not drop Chrome between jobs.
	// A text call has to find the model still loaded, with no editor job required.
	if (
		config.keepChrome &&
		getLivestreamMode() === "off" &&
		getGpuMode() !== "llm" &&
		getGpuMode() !== "comfy"
	) {
		if (getGpuMode() !== "chrome") {
			await switchToChrome().catch((e) =>
				console.warn("[drain] keep chrome failed:", e?.message ?? e),
			);
		}
		return;
	}

	// Qwen3-VL stays loaded on the vision box. Chrome and Comfy do
	// not run here, so an idle tick must not unload the model.
	if (config.browserEditorVision) {
		if (
			llmVisionReady() &&
			getGpuMode() !== "llm" &&
			getLivestreamMode() === "off"
		) {
			await switchToLlm(pool, { waitReady: false, withMmproj: true }).catch((e) =>
				console.warn("[drain] keep vision failed:", e?.message ?? e),
			);
		}
		return;
	}

	// Drop leftover Chrome/Comfy so an idle box frees the card. Playlist
	// keeps Chrome warm for generate_run; live already returned above.
	if (
		getLivestreamMode() === "off" &&
		!waitingForUsers &&
		comfyQueue.length === 0 &&
		comfyClaimable.length === 0 &&
		(backgroundUsers ?? []).length === 0 &&
		// A held editor session is live state an agent is about to edit. Dropping
		// Chrome would throw the loaded template away.
		pool.heldSessionIds().length === 0 &&
		(await pool.totalActiveJobs()) === 0 &&
		getGpuMode() !== "idle"
	) {
		await switchToIdle(pool).catch((e) =>
			console.warn("[drain] idle switch failed:", e?.message ?? e),
		);
	}
}

/** A picture, clip or voice a job names. Public hosts only (src/box-guards.mjs), checked on every redirect. */
async function fetchBytes(url) {
	let res;
	try {
		res = await guardedFetch(url, { signal: AbortSignal.timeout(60_000) });
	} catch (e) {
		if (String(e?.message ?? "").startsWith("refused a job URL")) throw e;
		const cause = e?.cause?.code || e?.cause?.message || e?.message || e;
		throw new Error(`fetch failed ${url}: ${cause}`);
	}
	if (!res.ok) throw new Error(`fetch ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

/** Qwen 3.8 on this box, or Qwen 3.5 9B in the editor page when the GGUF is absent. */
async function completeTextPrompt(pool, job, spec) {
	if (llmWeightsPresent()) return completeLlm(spec);
	if (!job.authorizeUrl) {
		throw new Error("Qwen 3.5 9B needs an editor page");
	}
	return pool.evaluate(
		{
			userId: job.userId,
			authorizeUrl: job.authorizeUrl,
			pipelineId: job.pipelineId ?? null,
		},
		(payload) => {
			const bridge = window.__worker;
			if (!bridge || typeof bridge.llm !== "function") {
				throw new Error("Qwen 3.5 9B bridge is not ready");
			}
			return bridge.llm(payload.prompt, {
				systemPrompt: payload.systemPrompt,
				maxTokens: payload.maxTokens,
				temperature: payload.temperature,
				thinking: payload.thinking === true,
				schema: payload.schema,
				task: "contentWriting",
			});
		},
		spec,
	);
}

// ─── Claim v2 (routing design §5 T12, controller-claims.mjs) ────────────────

/**
 * The controller on job lanes v2: a claim client per runner kind, the jobs
 * this box holds a lease on (jobId → { epoch }, which patchJob names on their
 * last write), when to ask the claim route again after it said no, each
 * group's last empty claim, and the last plan logged. While no pending reply
 * carries `claimV2`, nothing here is touched.
 */
const claimV2 = {
	clients: new Map(),
	held: new Map(),
	retryAt: 0,
	lastEmpty: { sidecar: null, comfy: null },
	planKey: "",
};

function claimClient(runnerKind) {
	let client = claimV2.clients.get(runnerKind);
	if (!client) {
		client = createClaimV2Client({
			appBaseUrl: config.appBaseUrl,
			controlToken: config.controlToken,
			instanceId: config.instanceId,
			runnerKind,
			fetchTimeoutMs: CLAIM_FETCH_TIMEOUT_MS,
		});
		claimV2.clients.set(runnerKind, client);
	}
	return client;
}

/** This tick's plan for the pending reply (claimPlan). A change from the last tick's is logged once. */
function claimPlanFor(pending) {
	const said = claimV2FromPending(pending, controllerRunnerKind({ family: config.family, llmTier: config.llmTier }));
	const wantsComfy = said?.enabled === true && said.lanes.some((lane) => COMFY_LANES.includes(lane));
	const comfy = wantsComfy
		? comfyClaimReady({ codeReady: comfyCodeReady(), bundlesFor: bundlesForComfyJob, bundleReady })
		: null;
	const plan = claimPlan({
		claimV2: said,
		now: Date.now(),
		retryAt: claimV2.retryAt,
		comfyReady: comfy?.ready === true,
		comfyMissing: comfy?.missing ?? [],
	});
	const key = planKey(plan);
	if (key !== claimV2.planKey) {
		// A box that has never been on v2 says nothing.
		if (plan.v2 || claimV2.planKey.startsWith("v2") || said?.mismatch === true) {
			console.log(`[claim-v2] ${describePlan(plan)}`);
		}
		claimV2.planKey = key;
	}
	return plan;
}

/**
 * One claim from `lanes` for a group ("sidecar" or "comfy"). The claim route
 * saying no, or not answering, sends the box back to /pending for
 * CLAIM_V2_RETRY_MS; an empty claim is kept so the jobs the pending reply
 * listed then are not claimed again on every tick (claimDue).
 */
async function claimFrom(group, plan, lanes, hinted) {
	if (Date.now() < claimV2.retryAt) return [];
	const reply = await claimClient(plan.runnerKind).claim({ limit: 1, waitMs: 0, lanes, textLlm: true });
	if (!reply.v2) {
		claimV2.retryAt = Date.now() + CLAIM_V2_RETRY_MS;
		const why = reply.reason ?? reply.error ?? (reply.status ? `http ${reply.status}` : "no answer");
		console.warn(
			`[claim-v2] ${group} claim refused (${why}): back to /api/worker/pending, asking again in ${Math.round(CLAIM_V2_RETRY_MS / 60_000)} min`,
		);
		return [];
	}
	if (reply.jobs.length === 0) {
		claimV2.lastEmpty[group] = emptyClaim(hinted);
		return [];
	}
	claimV2.lastEmpty[group] = null;
	return reply.jobs;
}

/**
 * Keep the lease of a job the claim route handed this box while it runs: a
 * renew every third of the lease (claim-v2-client.mjs startRenewing), or, on
 * an app without the renew branch, the claim beat every `beatMs` as before.
 * A renew's answer carries the X on the row and a job another box took.
 * Returns `{ stop() }`; until then the job's last write names the epoch.
 */
function holdLease(client, job, beatMs) {
	const jobId = job.jobId;
	const entry = { epoch: leaseEpochOf(job), state: "ok", stopped: false, renewer: null };
	claimV2.held.set(jobId, entry);
	entry.renewer = client.startRenewing(job, {
		beatMs,
		beat: () => patchJob({ jobId, status: "running", claimed_by: config.instanceId }),
		onState: (state, info) => {
			const action = leaseStateAction(state, { previous: entry.state, failedBefore: info?.failedBefore ?? 0 });
			entry.state = state;
			if (action === "recovered") {
				console.log(`[claim-v2] lease renew for ${jobId} back after ${info.failedBefore} failed`);
			} else if (action === "cancel") {
				if (cancelJob(jobId)) console.log(`[drain] ${jobId} cancelled from its row`);
			} else if (action === "stop") {
				console.warn(
					`[claim-v2] ${jobId} ${state === "lost" ? "is held by another box now" : `is ${state} on its row`}: stopped`,
				);
				cancelJob(jobId);
			} else if (action === "note") {
				console.warn(`[claim-v2] lease renew for ${jobId}: the row is ${state}; the job runs on`);
			}
		},
		onFail: (f) =>
			console.warn(
				`[claim-v2] lease renew failed (${f.why}) for ${jobId}: ${f.fails} in a row, last good ${Math.round((Date.now() - f.lastOkAt) / 1000)}s ago`,
			),
		onUnsupported: ({ why }) =>
			console.log(
				`[claim-v2] lease renew not on this app (${why}) for ${jobId}: beating it every ${Math.round(beatMs / 1000)}s instead`,
			),
	});
	return {
		stop() {
			if (entry.stopped) return;
			entry.stopped = true;
			entry.renewer?.stop();
			if (claimV2.held.get(jobId) === entry) claimV2.held.delete(jobId);
		},
	};
}

/** Run a job the claim route handed this box, under its lease, the way the drain runs one it claimed itself. */
async function runClaimed(job, plan, beatMs, run) {
	console.log(`[claim-v2] claimed ${job.tool} ${job.jobId} (${job.lane ?? "no lane"}, epoch ${job.epoch ?? "none"})`);
	const lease = holdLease(claimClient(plan.runnerKind), job, beatMs);
	try {
		return await runWithJobCancel(job.jobId, () => run(lease));
	} finally {
		lease.stop();
	}
}

/**
 * Sidecar jobs through v2 (plan.sidecar "v2"): while the pending reply lists
 * sidecar work for this box, claim one and run it, as the drain ran the
 * listed ones in turn. A claimed job is this box's, so it runs even when a
 * stream goes live meanwhile; no new claim is made then.
 */
async function claimSidecarJobs(pool, plan, comfyJobs) {
	const hinted = hintedJobs(comfyJobs, plan.sidecarLanes);
	if (!claimDue({ hinted, lastEmpty: claimV2.lastEmpty.sidecar })) return;
	const lanes = hintedLanes(hinted, plan.sidecarLanes);
	for (let i = 0; i < claimBudget(hinted); i++) {
		if (getLivestreamMode() === "live") break;
		const jobs = await claimFrom("sidecar", plan, lanes, hinted);
		if (jobs.length === 0) break;
		for (const job of jobs) {
			await runClaimed(job, plan, SIDECAR_BEAT_MS, (lease) => runSidecarJob(job, pool, lease)).catch((e) =>
				console.warn("[drain] sidecar failed:", e?.message ?? e),
			);
		}
	}
}

/**
 * Comfy jobs through v2 (plan.comfy "v2"), in the drain's order for the
 * listed ones: leftover Chrome goes, the card goes to ComfyUI, then one job
 * is claimed and run; with nothing claimed the card goes back to idle.
 * Claiming after the switch keeps a box whose ComfyUI will not start from
 * holding a job it cannot run (the jobs route has no runner release).
 */
async function claimComfyJob(pool, plan, hinted, chromeUserCount) {
	// The sidecar claim of this tick may have just been refused.
	if (Date.now() < claimV2.retryAt) return;
	if (
		shouldRecycleLeftoverChromeForComfy({
			comfyJobCount: hinted.length,
			chromeUserCount,
			poolSize: pool.size(),
			livestreamMode: getLivestreamMode(),
		})
	) {
		console.warn(`[drain] leftover Chrome (${pool.size()} ctx) while Comfy jobs wait — recycling`);
		await pool.shutdown().catch((e) => console.warn("[drain] leftover Chrome recycle failed:", e?.message ?? e));
	}
	if ((await pool.totalActiveJobs()) !== 0 || isLlmPinned() || getGpuMode() === "llm") return;
	try {
		await switchToComfy(pool);
		let started = false;
		let gpuAlreadyBusy = false;
		for (let i = 0; i < claimBudget(hinted) && !started; i++) {
			if (comfyBusy()) {
				gpuAlreadyBusy = true;
				break;
			}
			const jobs = await claimFrom("comfy", plan, hintedLanes(hinted, plan.comfyLanes), hinted);
			if (jobs.length === 0) break;
			for (const job of jobs) {
				// A job after one that ran finds the card back at idle (runComfyJob's finally).
				if (started) {
					await switchToComfy(pool).catch((e) =>
						console.warn("[drain] comfy switch for a second claimed job failed:", e?.message ?? e),
					);
				}
				const missing = missingBundles(job, { bundlesFor: bundlesForComfyJob, bundleReady });
				if (missing.length > 0) {
					for (const bundle of missing) prioritizePrefetch(bundle);
					console.warn(
						`[claim-v2] ${job.tool} ${job.jobId} is this box's, but ${missing.join(",")} is not on disk: running it anyway`,
					);
				}
				const outcome = await runClaimed(job, plan, COMFY_BEAT_MS, (lease) => runComfyJob(job, pool, lease));
				if (!outcome?.skipped) started = true;
			}
		}
		if (!started && !gpuAlreadyBusy) {
			await switchToIdle(pool).catch((e) =>
				console.warn("[drain] idle after unclaimed comfy queue failed:", e?.message ?? e),
			);
		}
	} catch (e) {
		console.warn("[drain] comfy switch failed:", e?.message ?? e);
	}
}

/**
 * One PATCH of a job's row. Resolves the app's reply, or `{ ok: false, status,
 * error }` when it answered with an error or nothing came back (status 0).
 */
async function patchOnce(body, limitMs = answerWithinMs(body)) {
	// The last write of a job this box holds a v2 lease on names its epoch, so
	// a route on leases can refuse it after the job was lost (withLeaseEpoch).
	// Every other body goes out as it is.
	const lease = claimV2.held.get(body?.jobId);
	const sent = lease ? withLeaseEpoch(body, lease.epoch, body.jobId) : body;
	try {
		const res = await fetch(
			`${config.appBaseUrl}/api/worker/jobs?instanceId=${encodeURIComponent(config.instanceId)}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${config.controlToken}`,
				},
				body: JSON.stringify({ ...sent, instance_id: config.instanceId }),
				// Without a limit an answer that is lost holds this machine for five minutes.
				signal: AbortSignal.timeout(limitMs),
			},
		);
		const reply = await res.json().catch(() => ({}));
		// A refused start leaves the row pending with no sign on it, while the box runs the job anyway.
		if (!res.ok && body?.status === "running") {
			console.warn(`[drain] ${body.jobId} start refused: ${res.status} ${reply?.error ?? ""}`.trim());
		}
		// The row was cancelled from its X while this box had it: every write
		// from here is skipped, so stop the work too (job-cancel.mjs kills the
		// job's children and interrupts Comfy; the next step check ends it).
		if (reply?.cancelled === true && typeof body?.jobId === "string") {
			if (cancelJob(body.jobId)) console.log(`[drain] ${body.jobId} cancelled from its row`);
		} else if (reply?.lost === true && body?.status === "running" && typeof body?.jobId === "string") {
			// Another box adopted the row; every later write from here is dropped.
			if (cancelJob(body.jobId)) console.log(`[drain] ${body.jobId} is held by another box now: stopped`);
		}
		return res.ok ? reply : { ok: false, status: res.status, error: reply?.error ?? `http ${res.status}` };
	} catch (e) {
		if (body?.status === "running") console.warn(`[drain] ${body.jobId} start not sent:`, e?.message ?? e);
		return { ok: false, status: 0, error: e?.message ?? String(e) };
	}
}

/**
 * A write of a job's row. The one that ends the job or gives it back is sent
 * again while the app does not answer (patchUntilAnswered): a restart of the
 * site would lose the finished work. Progress and check-ins go out once.
 */
function patchJob(body) {
	return isLastWrite(body) ? untilAnswered(patchOnce, body) : patchOnce(body);
}

/** The write that starts a job: it may have landed without its answer (wake-cadence.mjs START_ANSWER_MS). */
function startJob(body) {
	return untilAnswered((b) => patchOnce(b, START_ANSWER_MS), body, START_RETRY_WAITS_MS);
}

function untilAnswered(send, body, waitsMs) {
	return patchUntilAnswered(send, body, {
		waitsMs,
		over: () => jobSignal()?.aborted === true,
		log: (line) => console.warn(`[drain] ${line}`),
	});
}

/**
 * Save one chunk of a library file's new captions through the job PATCH
 * (`momentChunk`). Throws when the app did not keep it, which the timeline
 * walk reports as momentsError and goes on.
 */

/** The scene moments the box's model already saved for a file this job holds, as frames on the job's clock. */

function makeProgressReporter(jobId) {
	let lastKey = "";
	return (blob) => {
		if (!blob || typeof blob !== "object") return;
		const key = `${blob.progress ?? ""}|${blob.message ?? ""}|${blob.value ?? ""}|${blob.max ?? ""}|${Array.isArray(blob.parts) ? blob.parts.length : ""}`;
		if (key === lastKey) return;
		lastKey = key;
		return patchJob({
			jobId,
			status: "running",
			claimed_by: config.instanceId,
			progress: blob,
		});
	};
}


/**
 * `lease` is set for a job the claim route handed this box (claimComfyJob):
 * the claim already took the row, so the first write below only moves its
 * progress, and the lease renewer (holdLease) stands in for the beat.
 */
async function runComfyJob(job, pool, lease = null) {
	const startedAt = Date.now();
	const isMesh = job.tool === "editor_generate_mesh";
	const isProductMesh = job.tool === "editor_generate_product_mesh";
	const isUpscale = job.tool === "editor_upscale_video";
	const isScene =
		job.tool === "editor_animate_scene" || job.tool === "editor_animate_image";
	const isInterview = job.tool === "editor_interview";
	console.log(`[comfy] running ${job.tool} ${job.jobId}`);
	let beat = null;
	let owned = false;
	try {
		const reportProgress = makeProgressReporter(job.jobId);
		const locked = wrapLockedWorkflow(runLockedWorkflow, reportProgress);
		const claimed = await startJob({
			jobId: job.jobId,
			status: "running",
			claimed_by: config.instanceId,
				progress: {
				progress: 8,
				message: isInterview
					? "Drawing the interview"
					: isScene
					? "Preparing the scene"
					: isProductMesh
						? "Preparing the packshot"
						: isMesh
							? "Preparing the character mesh"
							: "Starting generation",
				phase: "prepare",
				stage: "warmup",
				source: "worker",
			},
		});
		if (claimed?.skipped) {
			console.log(`[comfy] skip ${job.jobId} — another box already has it`);
			return { skipped: true };
		}
		if (isUnansweredPatch(claimed)) {
			console.warn(`[comfy] skip ${job.jobId}: the app never answered its start`);
			return { skipped: true };
		}
		owned = true;
		if (!lease) {
			// Every 10 s, not 30: the reply is also how a cancel reaches the box.
			beat = setInterval(() => {
				patchJob({
					jobId: job.jobId,
					status: "running",
					claimed_by: config.instanceId,
				});
			}, 10_000);
		}
		const deps = {
			runLockedWorkflow: locked,
			fetchBytes,
			writeComfyInput,
			freeComfy,
			reportProgress,
		};
		if (job.tool === "editor_generate_image" || job.tool === "editor_compose_image") {
			const still = await runStillJob(job, {
				runLockedWorkflow: locked,
				fetchBytes,
				reportProgress,
			});
			const kept = await uploadStillKeepers(still, job.uploadUrl, uploadJobArtifact);
			await patchJob({
				jobId: job.jobId,
				status: "done",
				result: {
					ok: kept.length > 0,
					provider: "comfy",
					mode: still.mode,
					url: kept[0]?.url ?? null,
					kept,
					backgroundRemoved: still.backgroundRemoved,
					discarded: still.discarded,
					tool: job.tool,
					...(still.generationRecipe?.seed ? { seed: still.generationRecipe.seed } : {}),
					...(still.generationRecipe?.width ? { width: still.generationRecipe.width } : {}),
					...(still.generationRecipe?.height ? { height: still.generationRecipe.height } : {}),
					...(still.generationRecipe ? { generationRecipe: still.generationRecipe } : {}),
				},
			});
			return;
		}
		if (isInterview) {
			// A named part under this job's upload link (a still, a line's clip, the captions).
			const uploadPart = async (part, bytes, contentType, ext) => {
				if (!job.uploadUrl || !bytes?.byteLength) return null;
				const u = new URL(job.uploadUrl);
				u.searchParams.set("part", part);
				u.searchParams.set("ext", ext);
				return uploadJobArtifact(u.toString(), bytes, contentType);
			};
			const interview = await runInterviewJob(job, {
				...deps,
				uploadPart,
				// Stills drawn before for the same words come back from storage.
				stillCache: stillCacheClient(job.uploadUrl),
				// Lines across boxes: the parent offers each line as a child row,
				// claims what nobody else took, and reads the rest back.
				spawnJobs: async (list) => {
					const reply = await patchJob({ jobId: job.jobId, status: "running", claimed_by: config.instanceId, spawn: list });
					return Array.isArray(reply?.spawned) ? reply.spawned : [];
				},
				childJobs: async () => {
					const reply = await patchJob({ jobId: job.jobId, status: "running", claimed_by: config.instanceId, children: true });
					return Array.isArray(reply?.children) ? reply.children : [];
				},
				claimJob: async (childId, message) => {
					const reply = await startJob({
						jobId: childId,
						status: "running",
						claimed_by: config.instanceId,
						progress: { progress: 8, message, phase: "prepare", stage: "warmup", source: "worker" },
					});
					return Boolean(reply?.ok) && reply?.skipped !== true;
				},
				finishJob: (childId, result) =>
					patchJob({ jobId: childId, status: "done", claimed_by: config.instanceId, result: { ok: true, provider: "comfy", tool: job.tool, ...result } }),
				failJob: (childId, error) => patchJob({ jobId: childId, status: "error", claimed_by: config.instanceId, error }),
			});
			if (interview && Number.isInteger(interview.plateIndex) && interview.plateUrl) {
				// One plate candidate of a parent's interview: the picture is up with its score.
				await patchJob({
					jobId: job.jobId,
					status: "done",
					result: {
						ok: true,
						provider: "comfy",
						tool: job.tool,
						plateIndex: interview.plateIndex,
						plateUrl: interview.plateUrl,
						score: interview.score,
						renderedBy: config.instanceId,
					},
					duration_ms: Math.max(0, Date.now() - startedAt),
				});
				return;
			}
			if (Array.isArray(interview?.lineClips)) {
				// One line of a parent's interview: the clips are up; the parent joins them.
				await patchJob({
					jobId: job.jobId,
					status: "done",
					result: {
						ok: true,
						provider: "comfy",
						tool: job.tool,
						lineIndex: interview.lineIndex,
						lineClips: interview.lineClips,
						// The line's voices too, so the parent announces them to the
						// dialog (job c308488b, 2026-11-05: line 2 came back with
						// clips and no voices, and the saved interview had no audio for it).
						...(Array.isArray(interview.lineVoices) && interview.lineVoices.length ? { lineVoices: interview.lineVoices } : {}),
						renderedBy: config.instanceId,
					},
					duration_ms: Math.max(0, Date.now() - startedAt),
				});
				return;
			}
			const result = await interviewResult(interview, {
				tool: job.tool,
				uploadMain: (bytes, contentType) => uploadJobArtifact(job.uploadUrl, bytes, contentType),
				uploadPart: job.uploadUrl ? uploadPart : null,
			});
			if (!result) throw new Error(uploadRefused("interview"));
			await patchJob({
				jobId: job.jobId,
				status: "done",
				result,
				duration_ms: Math.max(0, Date.now() - startedAt),
			});
			return;
		}
		const produced = isProductMesh
			? await runProductMeshJob(job, deps)
			: isMesh
				? await runMeshJob(job, deps)
				: isUpscale
					? await runUpscaleJob(job, { fetchBytes, freeComfy })
					: isScene
						? await runSceneJob(job, deps)
						: null;
		if (!produced) throw new Error(`This worker does not run ${job.tool}`);
		const bytes = produced.bytes ?? null;
		const contentType = produced.contentType ?? "application/octet-stream";
		if (!bytes?.byteLength) throw new Error(`${job.tool} produced no file`);
		reportProgress({
			progress: 97,
			message: "Saving",
			phase: "upload",
			stage: "saving",
			source: "worker",
		});
		if (isScene) {
			// One builder with the desktop's job host (scene-result.mjs): the clip, then its parts.
			const result = await sceneResult(produced, {
				tool: job.tool,
				uploadMain: (b, type) => uploadJobArtifact(job.uploadUrl, b, type),
				uploadPart: job.uploadUrl
					? (part, b, type, ext) => {
							const u = new URL(job.uploadUrl);
							u.searchParams.set("part", part);
							u.searchParams.set("ext", ext);
							return uploadJobArtifact(u.toString(), b, type);
						}
					: null,
			});
			await patchJob({
				jobId: job.jobId,
				status: "done",
				result,
				duration_ms: Math.max(0, Date.now() - startedAt),
			});
			return;
		}
		const url = await uploadJobArtifact(job.uploadUrl, bytes, contentType);
		if (!url && bytes?.byteLength) throw new Error(uploadRefused(job.tool));
		const result = isProductMesh
			? {
					ok: true,
					url,
					glbUrl: url,
					glassStandIn: Boolean(produced.glassStandIn),
					tool: job.tool,
				}
			: isMesh
			? {
					ok: true,
					url,
					glbUrl: url,
					visemeMorphs: produced.visemeMorphs ?? [],
					faceMorphs: produced.faceMorphs ?? [],
					rigged: Boolean(produced.rigged),
					animations: produced.animations ?? [],
					tool: job.tool,
				}
			: {
						ok: true,
						url,
						width: produced.width,
						height: produced.height,
						scale: produced.scale,
						model: produced.model,
						durationSec: produced.durationSec,
						tool: job.tool,
					};
		await patchJob({
			jobId: job.jobId,
			status: "done",
			result,
			duration_ms: Math.max(0, Date.now() - startedAt),
		});
	} catch (e) {
		console.warn(`[comfy] ${job.jobId} failed:`, e?.message ?? e);
		if (shouldReportError({ error: e })) {
			await patchJob({
				jobId: job.jobId,
				status: "error",
				error: e?.message ?? String(e),
				duration_ms: Math.max(0, Date.now() - startedAt),
			});
		}
	} finally {
		if (beat) clearInterval(beat);
		// A skipped claim belongs to another 3090. Tearing Comfy down here
		// would drop the next video this box is about to start. Do not
		// return from finally — that would hide { skipped: true }.
		if (owned) {
			try {
				await freeComfy();
			} catch (e) {
				console.warn(`[comfy] free after ${job.jobId} failed:`, e?.message ?? e);
			}
			if (pool) {
				try {
					await switchToIdle(pool);
				} catch (e) {
					console.warn(`[comfy] idle after ${job.jobId} failed:`, e?.message ?? e);
				}
			}
		}
	}
}

/** `lease` as for runComfyJob: a job the claim route handed this box keeps its lease instead of the beat. */
async function runSidecarJob(job, pool, lease = null) {
	if (job.tool === "look_plan_ideas") return;
	// Every 10 s, the site's check-in (lib/mcp/job-staleness.ts MACHINE_CHECKIN_MS).
	const beat = lease
		? null
		: setInterval(() => {
				patchJob({
					jobId: job.jobId,
					status: "running",
					claimed_by: config.instanceId,
				});
			}, 10_000);
	try {
		// Once: the beat above says it again.
		await patchOnce({ jobId: job.jobId, status: "running", claimed_by: config.instanceId }, START_ANSWER_MS);
		if (isPageLanguageTool(job.tool)) {
			// Clip ideas and social copy run whole in the person's page (page-language-job.mjs).
			if (!runsInPage(job)) throw new Error("This job runs in a browser page, and this box was given no page to open for it.");
			const out = await runLanguageJobInPage(pool, job, { onProgress: makeProgressReporter(job.jobId) });
			if (out?.ran === true) {
				await patchJob({ jobId: job.jobId, status: "done", result: out.result });
				return;
			}
			// The page is on an older bundle: back to the queue; it reloads the new one before the next poll.
			clearInterval(beat);
			lease?.stop();
			await patchJob({ jobId: job.jobId, questionYield: true, completions: [] });
			console.log(`[drain] ${job.tool} page has no runJob yet; put back in the queue`);
			return;
		}
		if (job.tool === TRANSLATE_JOB_TOOL) {
			const report = makeProgressReporter(job.jobId);
			const result = await runTranslateJob(job.args ?? {}, {
				settingUp: () => {
					throwIfJobCancelled();
					report({ phase: "translate", message: "Loading the translation model…", progress: 5 });
				},
				// Told sentence by sentence: a job whose step does not move is taken for stuck (lib/mcp/job-staleness.ts sweepStuckSteps).
				before: ({ done, total, part }) => {
					throwIfJobCancelled();
					report({
						phase: "translate",
						message: total > 1 ? `Translating: language ${done + 1} of ${total}…` : "Translating…",
						progress: 10 + Math.round(((done + part) / total) * 80),
					});
				},
			});
			throwIfJobCancelled();
			await patchJob({ jobId: job.jobId, status: "done", result });
			return;
		}
		if (isQwen38TextTool(job.tool)) {
			let yielded = false;
			try {
				const result = await runQwen38TextJob(job, {
					appBaseUrl: config.appBaseUrl,
					controlToken: config.controlToken,
					instanceId: config.instanceId,
					complete: (spec) => completeTextPrompt(pool, job, spec),
				});
				if (result?.yielded === true) {
					yielded = true;
					clearInterval(beat);
					// Back to pending for the next user: no longer this box's to renew.
					lease?.stop();
					await patchJob({
						jobId: job.jobId,
						questionYield: true,
						completions: result.completions ?? [],
					});
					console.log(`[drain] ${job.tool} yielded for the next user`);
					return;
				}
				if (
					result?.deferred === true &&
					typeof result.visionJobId === "string"
				) {
					clearInterval(beat);
					lease?.stop();
					await patchJob({
						jobId: job.jobId,
						release: true,
						visionJobId: result.visionJobId,
					});
					console.log(
						`[drain] ${job.tool} waiting on vision ${result.visionJobId}`,
					);
					return;
				}
				await patchJob({
					jobId: job.jobId,
					status: "done",
					result,
				});
			} finally {
				if (!yielded && !isLlmPinned()) {
					await stopLlm();
					await switchToIdle(pool);
				}
			}
			return;
		}
		if (isVisionDispatchTool(job.tool)) {
			// One code path with the Salad vision server (vision-dispatch.mjs).
			// A segment embed first hands the card over (withSegmentGpu).
			const { withSegmentGpu } = await import("./segment-embed.mjs");
			await runVisionTool(job, {
				// It sends its own saves again.
				patchJob: patchOnce,
				instanceId: config.instanceId,
				appBaseUrl: config.appBaseUrl,
				controlToken: config.controlToken,
				withGpu: (fn) => withSegmentGpu(pool, fn),
			});
			return;
		}
		if (job.tool === "object_bake_blender" || job.tool === "object_edit_mesh") {
			const bytes = await bakeObjectGlb(job.args ?? {});
			if (!bytes?.byteLength) throw new Error("Blender produced no GLB");
			let url = null;
			if (job.uploadUrl) {
				url = await uploadJobArtifact(job.uploadUrl, bytes, "model/gltf-binary");
			}
			await patchJob({
				jobId: job.jobId,
				status: "done",
				result: {
					ok: true,
					usedBlender: true,
					byteLength: bytes.length,
					url,
					glbUrl: url,
					objectId: job.args?.objectId ?? null,
				},
			});
			return;
		}
		if (job.tool === "set_generate_room") {
			const spec = { ...(job.args?.room ?? job.args?.spec ?? job.args ?? {}) };
			const photos = taggedPhotos(spec.photos);
			spec.photos = photos;
			// A person's own Space has Blender but no edit model: its wall fixes go to their studio Space on
			// their ZeroGPU minutes, through our site (studio-edit.mjs, studio-space-blender.md stage 4).
			const viaStudio = !bundleReady(composeBundleId()) && Boolean(process.env.OWN_CLOUD_HOST);
			const canEdit = viaStudio || bundleReady(composeBundleId());
			const wantRectify = job.args?.rectifyWalls !== false && canEdit;
			const wantFill = job.args?.fillMissingFaces !== false && canEdit;
			// The photos as uploaded, those behind the walls of an earlier bake included: every surface is drawn from
			// these, and fills, floor and ceiling not from walls made on the way either.
			const uploadedPhotos = bakeSources(photos);
			const edits = facesToEdit(uploadedPhotos, { rectify: wantRectify });
			let drawn = uploadedPhotos;
			const filledFaces = [];
			let skipReason = canEdit ? "The edits gave no picture" : "This machine has no image edit model";
			if ((wantRectify || wantFill) && edits.length > 0 && uploadedPhotos[0]?.url && canEdit) {
				const reportProgress = makeProgressReporter(job.jobId);
				const locked = wrapLockedWorkflow(runLockedWorkflow, reportProgress);
				const { studioWallEdit, StudioEditUnavailable } = viaStudio ? await import("./studio-edit.mjs") : {};
				let studioOff = false;
				const onWaking = () =>
					reportProgress({
						progress: 8,
						message: "Waiting for your Hugging Face studio to start",
						phase: "studio_edit",
						stage: "creating",
						source: "huggingface",
					});
				if (!viaStudio) {
					await switchToComfy(pool).catch((e) =>
						console.warn("[set] comfy switch for wall fill failed:", e?.message ?? e),
					);
				}
				try {
					for (let i = 0; i < edits.length && !studioOff; i++) {
						const { face, kind } = edits[i];
						reportProgress({
							progress: 8 + Math.round((i / edits.length) * 55),
							message:
								kind === "rectify"
									? viaStudio
										? `Straightening ${face}`
										: `Matching ${face} to its neighbors`
									: kind === "surface"
										? `Painting ${face}`
										: `Filling ${face}`,
							phase: viaStudio ? "studio_edit" : "flux2_klein_edit",
							stage: "creating",
							source: viaStudio ? "huggingface" : "comfy",
						});
						try {
							const refs = viaStudio ? { image1: studioPhotoFor(uploadedPhotos, face) } : refsForFace(drawn, face, uploadedPhotos);
							if (!refs.image1) continue;
							// The ceiling is the strip of the uploaded wall that shows it, stretched to a picture, with no draw:
							// klein turned that neutral strip olive and then green on three jobs (c59734df, 45eeb42a, 7ce0bca0).
							// A strip that shows more than a plain ceiling is drawn like the floor.
							const ownCeiling = viaStudio && uploadedPhotos.some((p) => p.face === "ceiling");
							const strip = face === "ceiling" && !ownCeiling ? await ceilingStrip(refs.image1) : null;
							const edited = strip?.byteLength
								? { bytes: strip }
								: viaStudio
									? {
											bytes: await studioWallEdit(
												{ appBaseUrl: config.appBaseUrl, instanceId: config.instanceId, controlToken: config.controlToken },
												{
													jobId: job.jobId,
													image1: refs.image1,
													prompt: studioRoomPrompt(kind, face),
													onWaking,
												},
											),
										}
									: await locked({
										name: composeWorkflowName(),
										inputs: {
											image1: refs.image1,
											...(refs.image2 ? { image2: refs.image2 } : {}),
											...(refs.image3 ? { image3: refs.image3 } : {}),
											prompt: kind === "rectify" ? rectifyWallPrompt(face) : fillWallPrompt(face),
											skipComposeBodyLock: true,
											// The colour lock is written for people ("true skin tones, sharp saturated daylight"):
											// on a bare surface it pushed sage walls to bright mint. Flattening an uploaded wall
											// keeps it: without it the wall came back flat but with its window gone (job 7ce0bca0).
											...(kind === "rectify" ? {} : { skipLightingLock: true }),
										},
										timeoutMs: STILL_TIMEOUT_MS,
									});
							const bytes = edited?.bytes;
							if (!bytes?.byteLength || !job.uploadUrl) continue;
							const u = new URL(job.uploadUrl);
							u.searchParams.set("part", `${kind}-${face}`);
							u.searchParams.set("ext", "jpg");
							const url = await uploadJobArtifact(
								u.toString(),
								bytes,
								"image/jpeg",
							);
							if (!url) continue;
							const name =
								kind === "surface"
									? `${face} surface`
									: kind === "rectify"
										? `${face} wall`
										: `${face} fill`;
							drawn = upsertFacePhoto(drawn, face, url, name);
							filledFaces.push(face);
						} catch (e) {
							// No sign-in, no minutes left or no studio: the rest of the room is built from its photos.
							if (StudioEditUnavailable && e instanceof StudioEditUnavailable) studioOff = true;
							skipReason = e?.message ?? String(e);
							console.warn(`[set] ${kind} ${face} skipped`, skipReason);
						}
					}
				} finally {
					if (!viaStudio) {
						try {
							await freeComfy();
						} catch (e) {
							console.warn("[set] free after wall fill failed:", e?.message ?? e);
						}
					}
				}
			}
			const made = drawn.filter((p) => filledFaces.includes(p.face));
			const asked = (job.args?.rectifyWalls !== false || job.args?.fillMissingFaces !== false) && Boolean(uploadedPhotos[0]?.url);
			spec.photos = bakePictures(photos, made);
			const bytes = await bakeSetCuboid(spec);
			if (!bytes?.byteLength) throw new Error("Blender produced no GLB");
			let url = null;
			if (job.uploadUrl) {
				url = await uploadJobArtifact(job.uploadUrl, bytes, "model/gltf-binary");
			}
			await patchJob({
				jobId: job.jobId,
				status: "done",
				result: {
					ok: true,
					usedBlender: true,
					byteLength: bytes.length,
					url,
					glbUrl: url,
					filledFaces,
					photos: made,
					...(asked ? leftOut(edits, filledFaces, skipReason) : {}),
				},
			});
			// An editor box (a person's own Space) has no Comfy to leave: idling would close its pages.
			if (!config.browserEditor) {
				try {
					await switchToIdle(pool);
				} catch (e) {
					console.warn("[set] idle after cuboid bake failed:", e?.message ?? e);
				}
			}
			return;
		}
		throw new Error(`unsupported sidecar tool ${job.tool}`);
	} catch (e) {
		if (!shouldReportError({ error: e })) return;
		await patchJob({
			jobId: job.jobId,
			status: "error",
			error: e?.message ?? String(e),
		});
	} finally {
		clearInterval(beat);
	}
}

/** The after-boot weight loader, retried until every file of this box's tier is on disk (image-payload.mjs). */
function startImagePayload() {
	return startImagePayloadLoop({ family: config.family, tier: config.llmTier });
}

/**
 * Decide the editor's language tier from the card once the GPU gate has a
 * verdict (llm-tier.mjs), then load that tier's weights. A gate that fails
 * at boot leaves the box on the 0.6B tier; the heal loop that later turns it to pass
 * re-probes, and a tier change re-runs the payload, so a late Vulkan stage
 * upgrades the box without a re-rent.
 */
const tierProbe = { gateStatus: null, probed: false };

async function probeEditorTier(reason) {
	if (!config.browserEditor || config.legacyLightImage) return config.llmTier;
	const gate = await whenGpuGateSettled();
	const result = resolveLlmTier({ gate, env: process.env });
	tierProbe.gateStatus = gate.status;
	tierProbe.probed = true;
	const changed = result.tier !== config.llmTier;
	console.log(`[llm-tier] ${result.tier} (${reason})`, {
		source: result.source,
		vramMiB: result.vramMiB,
		shaderF16: result.shaderF16,
		gate: gate.status,
		previous: config.llmTier,
	});
	config.llmTier = result.tier;
	return changed ? result.tier : config.llmTier;
}

function startEditorTierWatch() {
	if (!config.browserEditor || config.legacyLightImage) return;
	const t = setInterval(() => {
		if (!tierProbe.probed) return;
		const now = gpuGateStatus().status;
		if (now === tierProbe.gateStatus || now !== "pass") return;
		const before = config.llmTier;
		void probeEditorTier("gpu gate passed").then((tier) => {
			if (tier !== before) startImagePayload();
		});
	}, 60_000);
	t.unref?.();
}

async function main() {
	// The tty this writes to cannot be read back on a Clore box (log-file.mjs).
	installLogFile();
	assertConfig();
	console.log("[worker] starting", {
		appBaseUrl: config.appBaseUrl,
		gpuEnabled: config.gpuEnabled,
		maxContexts: config.maxContexts,
		instanceId: config.instanceId,
		port: config.port,
		// Where a model miss will look, in order. Printed because the chain is
		// env-derived and silently degrading: a dropped bucket tier still serves every
		// model through the proxy, so without this line the only visible symptom is
		// slower cold starts.
		mirrorBases: mirrorBases(),
	});

	const pool = new ContextPool();
	// On a GPU group this holds readiness until the GPU is proven; on a CPU group
	// it is a no-op. Started before listen so the first probe already reflects it.
	startGpuGate();
	if (livestreamBinariesPresent() || config.livestreamEnabled) {
		await bootStreamSupervisor();
	}
	const app = createRestApp(pool);

	// SaladCloud's Container Gateway requires IPv6, so default to "::"
	// (dual-stack on hosts that have it). Clore containers often have IPv6
	// disabled and throw EAFNOSUPPORT on :::port — fall back to IPv4.
	const listenHost = process.env.WORKER_LISTEN_HOST || "::";
	const server = app.listen(config.port, listenHost, () => {
		console.log(`[worker] listening on ${listenHost}:${config.port}`);
	});
	// Clore editor images stay thin. Weights land here, and /readyz stays
	// closed until the files exist. Salad transcribe does not take this path.
	// The editor waits for its tier so it fetches the right Qwen.
	if (config.browserEditor && !config.legacyLightImage) {
		void probeEditorTier("boot").then(() => startImagePayload());
		startEditorTierWatch();
	} else {
		startImagePayload();
	}
	// Qwen3-VL 8B first if llama-server is on the image, queued as an extra
	// before Wan. Comfy first-boot weights wait for the Comfy install.
	let comfyInstallDone = false;
	function prefetchQwen() {
		// The Comfy image does not enter LLM mode. Qwen 27B and Qwen3-VL
		// both need llama-server, which this box does not run.
		if (config.comfyEnabled) return;
		if (
			process.env.WORKER_PREFETCH_QWEN38 === "0" ||
			process.env.WORKER_PREFETCH_QWEN38 === "false"
		) {
			return;
		}
		if (
			process.env.FLEET_ENABLE_LLM === "0" ||
			process.env.FLEET_ENABLE_LLM === "false"
		) {
			return;
		}
		if (!llmBinariesPresent()) {
			console.log("[worker] qwen prefetch skipped (no llama-server on this image)");
			return;
		}
		// Qwen 27B stays off Clore. Text AI runs as Qwen 3.5 9B on the shared
		// Lightning studio. Vision QC still wants the 8B on this GPU.
		if (!llmOnlyBox()) requestPrefetch("qwen3vl-8b");
	}
	function queueBootExtras() {
		void llmOnlySettled().then(() => {
			// The nudity model is a Comfy-image weight. The browser-editor image has no Comfy
			// and its model proxy answers 401, so do not start that download.
			if (config.comfyEnabled) {
				requestPrefetch("nsfw-384");
			}
			// Layout QC needs the nudity model. GitHub serves a login page, so this
			// comes from the model mirror on the box, not the image build.
			if (config.browserEditorVision) requestPrefetch("nsfw-384");
			// Images built before on-screen text reading lack these weights.
			if (config.browserEditorVision) void ensureTextOcrWeights();
			prefetchQwen();
			if (llmOnlyBox()) return;
			if (comfyInstallDone) startComfyPrefetch();
		});
	}
	queueBootExtras();
	// Comfy/Torch/Blender land on the box (not in the image). Weight
	// prefetch waits until that install stamps ready.
	void startComfyInstall().then(() => {
		comfyInstallDone = true;
		if (llmOnlyBox()) {
			if (llmWeightsPresent() && !isLlmPinned()) {
				void switchToLlm(pool, { waitReady: false })
					.then(() => setLlmWanted(true, { wait: false }))
					.catch((e) =>
						console.warn("[worker] llm-only pin failed:", e?.message ?? e),
					);
			}
			return;
		}
		startComfyPrefetch();
	});
	// The Chrome marks (webgpu_adapter and the rest) once the box is ready and
	// idle, so a box rented again needs no worker_test before vision reaches it.
	// The browser-editor image only: the ai-image-video box takes no vision
	// job in Chrome, and its check stays on request.
	// A person's own Space built with Blender (studio-space-blender.md stage 4) says so at once: the
	// probe below never runs on a CPU box, and rooms reach a box only once it reports Blender.
	if (config.browserEditor && process.env.OWN_CLOUD_HOST) {
		void import("./capability-probe.mjs")
			.then(({ postBlenderMark }) => postBlenderMark())
			.catch((e) => console.warn("[boot] blender mark failed:", e?.message ?? e));
	}
	if (config.browserEditor) startBootProbe({
		read: async () => ({
			gate: gpuGateStatus().status,
			payload: getImagePayloadStatus().state,
			contexts: pool.size(),
			activeJobs: await pool.totalActiveJobs(),
			gpuMode: getGpuMode(),
			llmPinned: isLlmPinned(),
			livestream: getLivestreamMode(),
		}),
		run: async () => {
			const { runCapabilityProbe } = await import("./capability-probe.mjs");
			const out = await runCapabilityProbe({ pool, comfy: false });
			if (!out?.posted) throw new Error("the marks did not reach the server");
		},
	});
	// First-boot apt can fail once and still write the stamp minutes later.
	// Prefetch latched "skipped" on that miss; poll until the code is on disk.
	// With every bundle found and still on disk a pass has nothing to pull: it
	// would only post each of them to the site again.
	const comfyHeal = setInterval(() => {
		if (llmOnlyBox()) return;
		if (!comfyCodeReady()) return;
		const { order, done } = getComfyPrefetchStatus();
		if (order.every((id) => done.includes(id) && bundleReady(id))) return;
		startComfyPrefetch();
	}, 60_000);
	server.on("error", (err) => {
		if (err?.code === "EAFNOSUPPORT" && listenHost === "::") {
			console.warn("[worker] IPv6 listen failed; falling back to 0.0.0.0");
			const fallback = app.listen(config.port, "0.0.0.0", () => {
				console.log(`[worker] listening on 0.0.0.0:${config.port}`);
			});
			fallback.on("error", (e2) => {
				console.error("[worker] listen failed:", e2);
				process.exit(1);
			});
			return;
		}
		console.error("[worker] listen failed:", err);
		process.exit(1);
	});

	const sweep = setInterval(() => {
		pool.sweepIdle().catch((e) => console.warn("[worker] sweep error:", e?.message ?? e));
	}, config.idleSweepMs);

	// Watchdog: ping pages, recycle hung/crashed contexts, and restart the whole
	// container if Chrome is wedged (Salad relaunches a fresh instance). This is
	// the self-healing that keeps a headless-browser worker from silently hanging.
	const watchdog = setInterval(async () => {
		try {
			const r = await pool.runHealthCheck(config.healthPingTimeoutMs);
			if (r.reaped > 0) {
				console.warn(
					`[watchdog] reaped ${r.reaped} context(s) — healthy=${r.healthy} live=${r.live}`,
				);
			}
			if (r.consecutiveHealthFailures >= config.maxBrowserFailures) {
				if (getLivestreamMode() !== "off") {
					console.error(
						`[watchdog] browser wedged (${r.consecutiveHealthFailures} consecutive failures) but a stream is live — not exiting`,
					);
					return;
				}
				if (!exitRestartsBox()) {
					// Nothing starts this container again (a person's own Space): an
					// exit would leave it down, with its owner's jobs waiting on it.
					console.error(
						`[watchdog] browser wedged (${r.consecutiveHealthFailures} consecutive failures) — closing Chrome and carrying on (this host does not restart itself)`,
					);
					await pool.recoverInPlace().catch((e) => console.warn("[watchdog] recovery failed:", e?.message ?? e));
					return;
				}
				console.error(
					`[watchdog] browser wedged (${r.consecutiveHealthFailures} consecutive failures) — exiting for a fresh container restart`,
				);
				await pool.shutdown().catch(() => {});
				process.exit(1);
			}
		} catch (e) {
			console.warn("[watchdog] error:", e?.message ?? e);
		}
	}, config.healthCheckMs);

	// Platform-wide drain loop (opt-in). Requires the control token + app URL so
	// it can query and authorize on behalf of users.
	let drainLoop = null;
	let heartbeatLoop = null;
	if (config.globalDrain) {
		if (!config.controlToken) {
			console.warn("[worker] WORKER_GLOBAL_DRAIN set but SALAD_CONTROL_TOKEN missing — drain loop disabled");
		} else {
			console.log(
				`[worker] global drain loop on (every ${config.globalDrainIntervalMs}ms, heartbeat=${config.heartbeatMs}ms, background=${config.backgroundDrain})`,
			);
			// Track which users this instance is background-transcribing so we can
			// report background activity in the heartbeat (for the reserve).
			const bgUsers = new Set();
			heartbeatLoop = setInterval(() => {
				void fetchWorkerHeartbeat(pool, bgUsers).catch((e) =>
					console.warn("[heartbeat] fetch failed:", e?.message ?? e),
				);
			}, config.heartbeatMs);
			// The site's POST /control/wake (rest.mjs) pulls the next drain poll
			// forward. While the site leaves the box alone, a look at the box takes
			// the poll's place; the idle exit is counted there as in a drain tick.
			drainLoop = createQuietLoop({
				quiet,
				run: () => globalDrainTick(pool, bgUsers),
				delay: () => busyDrainIntervalMs(pool),
				look: async () => {
					await maybeIdleExit(pool);
					return lookAtBox(pool, await pendingQueryParams(pool, bgUsers));
				},
				lookMs: config.globalDrainIntervalMs,
				onError: (e) => console.warn("[worker] drain error:", e?.message ?? e),
			});
			onControlWake(() => drainLoop?.wake());
			drainLoop.start(config.globalDrainIntervalMs);
		}
	}

	const shutdown = async (signal) => {
		console.log(`[worker] ${signal} — shutting down`);
		clearInterval(sweep);
		clearInterval(watchdog);
		clearInterval(comfyHeal);
		drainLoop?.stop();
		if (heartbeatLoop) clearInterval(heartbeatLoop);
		stopComfyPrefetch();
		server.close();
		await stopStream(pool).catch(() => {});
		await stopComfy().catch(() => {});
		await stopLlm().catch(() => {});
		await pool.shutdown();
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("unhandledRejection", (r) =>
		console.error("[worker] unhandledRejection:", r),
	);
}

main().catch((e) => {
	console.error("[worker] fatal:", e);
	process.exit(1);
});
