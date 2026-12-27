/**
 * Tools that run on the person's own GPU machine (Settings → My GPU).
 * Re-exported by ../mcp-editor-ops.ts.
 */
import { studioJobRunsBeside } from "@/lib/fleet/own-machine-studio";
import { WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { studioClipSeconds } from "@/lib/compute/hf-studio";
import { seedFrom } from "@/lib/image/seed";
import {
	generationKindForTool,
	ownMachinesBeforeSite,
	runOrderFor,
	withRowModel,
	type WorkRoutePreference,
} from "@/lib/compute/work-routes";
import {
	runnerForRunOn,
	runOnValueForRunner,
	takeNextJobPick,
} from "@/lib/compute/next-job-pick";
import { RUN_ON_ARG } from "@/lib/mcp/scheduled-run-on";
import { waitForEditorReady } from "@/lib/editor/automation";
import { num, requireStr, str } from "../mcp-arg-coercion";
import {
	type MediaEditorContext,
	type Report,
	extFromMime,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	setMediaOriginalUrl,
} from "./shared";
import {
	addGeneratedVideo,
	resolveInitImage,
	uploadLastFrame,
} from "./image-generation";
import { placeMediaClip } from "./media";

// ─── The person's own GPU machine (Settings → My GPU) ───────────────────────

/** The tools a connected GPU machine runs from this tab, and the machine job each becomes. */
export const MACHINE_TOOL_KINDS: Readonly<Record<string, string>> = {
	editor_generate_image: "txt2img",
	editor_compose_image: "image_edit",
	editor_animate_image: "i2v",
	// Wan 2.2 S2V in Local AI (desktop app): the tab speaks the script, the computer moves the still with it.
	// A silent backend "t2v" scene is Text to video instead (machineKindFor).
	editor_animate_scene: "talking_scene",
	// The box's street interview, run whole by the desktop's job host (stage 7). Only this computer's
	// Local AI, only once D19 is met (lib/desktop/comfy/fleet-job.ts tabRunsInterviewLocally).
	editor_interview: "interview",
};

/** `videoModel: "wan-5b"`: Wan 2.2 TI2V 5B instead of the 14B (silent clips only). */
function wantsWan5bModel(args: Record<string, unknown>): boolean {
	return str(args.videoModel).trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

/** A silent scene invented from its prompt (backend t2v, no script, cast or clip): Local AI's Text to video. */
function localTextToVideo(args: Record<string, unknown>): boolean {
	if (str(args.backend).trim().toLowerCase() !== "t2v") return false;
	if (!str(args.motionPrompt).trim() || str(args.script).trim()) return false;
	return !(args.videoUrl || args.continueFrom || args.endImage || (Array.isArray(args.cast) && args.cast.length));
}

/**
 * A silent Storyline scene from its start still (no script, cast, clip to carry on from or to
 * re-voice): the machine's Animate image, with the scene's end still when it has one.
 */
function silentSceneClip(args: Record<string, unknown>): boolean {
	if (str(args.script).trim() || !str(args.image).trim()) return false;
	if (str(args.backend).trim().toLowerCase() === "t2v") return false;
	return !(args.videoUrl || args.continueFrom || (Array.isArray(args.cast) && args.cast.length));
}

/** The machine job a tool call becomes, by its arguments where one tool has two. */
function machineKindFor(tool: string, args: Record<string, unknown>): string | undefined {
	if (tool === "editor_animate_scene" && localTextToVideo(args)) return "t2v";
	if (tool === "editor_animate_scene" && silentSceneClip(args)) return "i2v";
	return MACHINE_TOOL_KINDS[tool];
}

/**
 * A scene the desktop's Talking scene can take as it stands: one still, a
 * script, Wan S2V (no backend, auto or s2v), no clip to carry on from and none
 * to lip-sync. A cast, an end still or a chained hop stays with the cloud.
 */
function localTalkingScene(args: Record<string, unknown>): boolean {
	const backend = str(args.backend).trim().toLowerCase();
	if (backend && backend !== "auto" && backend !== "s2v") return false;
	if (!str(args.image).trim() || !str(args.script).trim()) return false;
	return !(args.videoUrl || args.continueFrom || args.endImage || (Array.isArray(args.cast) && args.cast.length));
}

/**
 * A silent clip's length on a machine: 1..5 s, or on the person's Hugging Face (our studio Space)
 * 5..60 s in whole 5 s pieces, which is what the Space makes (hf-studio.ts studioClipSeconds).
 */
function machineClipSeconds(args: Record<string, unknown>, onHf: boolean): number {
	const asked = num(args.durationSec, 3);
	if (onHf) return studioClipSeconds(asked);
	return Math.min(5, Math.max(1, Math.round(asked)));
}

/** The shape a scene was asked in, as the call gave it. Nothing when it named none: the clip then follows its still. */
function askedShape(args: Record<string, unknown>): { ratio?: string; orientation?: string; width?: number; height?: number } {
	const ratio = str(args.ratio).trim();
	const orientation = str(args.orientation).trim();
	return {
		...(ratio ? { ratio } : {}),
		...(orientation ? { orientation } : {}),
		...(args.width && args.height ? { width: num(args.width, 832), height: num(args.height, 480) } : {}),
	};
}

/** Sizes the editor's shapes name (the machine picks its nearest frame). */
const MACHINE_SHAPE_SIZE: Record<string, { width: number; height: number }> = {
	portrait: { width: 768, height: 1344 },
	landscape: { width: 1344, height: 768 },
	square: { width: 1024, height: 1024 },
};

/**
 * Whether this call goes to the person's own machine: one is connected in this
 * browser with "use it for AI images and video" on, the tool is one it runs, and
 * the call did not name another place (an animation asked for as a camera move
 * in the tab, provider "chrome").
 */
export async function machineTakesTool(tool: string, rawArgs: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
	if (!MACHINE_TOOL_KINDS[tool]) return false;
	const { workRoutePreference } = await import("../gpu-machine");
	const pref = await workRoutePreference();
	const args = withRowModel(tool, rawArgs, pref);
	if (tool === "editor_animate_image" && str(args.provider).toLowerCase() === "chrome") return false;
	// A HighLevel workflow's step: the agency's Hugging Face or nothing (runToolOnMachine says why),
	// never the site's cloud generation.
	if (args[WORKFLOW_MACHINE_ARG] !== undefined) return true;
	// "Run on…" for just this job (lib/compute/next-job-pick.ts): used up now and carried on the call
	// as `__runOn`, so runToolOnMachine routes it the same way. A call's own `runOn` (an MCP call,
	// lib/mcp/run-on-arg.ts) arrives as `__runOn` already.
	const gen = generationKindForTool(tool, args);
	if (gen && rawArgs[RUN_ON_ARG] === undefined) {
		const next = takeNextJobPick(gen);
		if (next) {
			rawArgs[RUN_ON_ARG] = runOnValueForRunner(next);
			args[RUN_ON_ARG] = rawArgs[RUN_ON_ARG];
		}
	}
	const pick = runnerForRunOn(args[RUN_ON_ARG]);
	if (pick === "site") return false;
	if (tool === "editor_animate_scene" && localTextToVideo(args)) {
		// Only this computer's Local AI: a GPU panel machine has no t2v kind.
		const { localMachineFor } = await import("../gpu-machine");
		if (pick && pick !== "desktop" && pick !== "machine") {
			throw new Error(`A silent scene made from text runs only on this computer's Local AI or this site, not where this job was set to run (${String(args[RUN_ON_ARG])}). Nothing was run.`);
		}
		// A silent scene is the video row: only when that row puts this computer ahead of the site.
		if (!pick && gen && !ownMachinesBeforeSite(runOrderFor(gen, pref)).includes("desktop")) return false;
		const local = await localMachineFor(machineKindFor(tool, args) as string);
		if (!local && pick) throw new Error("This job was set to run on this computer's Local AI, and it cannot take it now. Nothing was run.");
		return Boolean(local);
	}
	// A talking scene or a street interview: this computer's Local AI or the person's Hugging Face, in
	// the row's order (My GPU has neither kind: work-routes.ts ROW_RUNNERS).
	if (tool === "editor_animate_scene" && !localTalkingScene(args) && !silentSceneClip(args)) return false;
	return (await machineForTool(tool, args, pref, signal)) !== null;
}

/** This call's machine in its row's order ("Where work runs"), or null for the site. */
async function machineForTool(tool: string, args: Record<string, unknown>, pref?: WorkRoutePreference | null, signal?: AbortSignal) {
	const { routedMachine } = await import("../gpu-machine");
	const studioTakes = async () => {
		const kind = machineKindFor(tool, args);
		if (!kind || kind === "t2v") return false;
		const { hfStudioTakes } = await import("../hf-studio-runner");
		if (tool === "editor_interview") {
			const { hfStudioTakesInterview } = await import("@/lib/compute/hf-studio");
			return hfStudioTakesInterview(args);
		}
		return hfStudioTakes(kind, { endImage: Boolean(str(args.endImage).trim()) });
	};
	// A HighLevel workflow's step (signed for it, checked by our server on each call): our studio
	// Space with the agency's or location's Hugging Face, whatever this page's own settings say.
	const workflow = args[WORKFLOW_MACHINE_ARG];
	if (workflow !== undefined && workflow !== null) {
		// Only a Hugging Face Space's job goes to the studio. A Clore or SaladCloud pool's AI media is a ComfyUI
		// job its own boxes claim (lib/mcp/relay.ts stamps it), never a tab's: say so, never the site.
		const target = (workflow as { instance?: unknown }).instance;
		if (typeof target !== "string" || !target.startsWith("wf-hfspace-")) {
			throw new Error(`${tool} from a HighLevel workflow runs on that workflow's own ComfyUI machines, not in a tab. Nothing was run.`);
		}
		if (!(await studioTakes())) {
			throw new Error(
				`${tool} with these settings cannot run on your Hugging Face from a HighLevel workflow (a silent scene from text, or an end frame, needs a GPU machine). Nothing was run.`,
			);
		}
		const { HF_STUDIO_CONFIG } = await import("../hf-studio-runner");
		return { config: { ...HF_STUDIO_CONFIG, workflow }, local: false };
	}
	return routedMachine(generationKindForTool(tool, args), () => localMachineForTool(tool, args), pref, studioTakes, {
		signal,
		pick: runnerForRunOn(args[RUN_ON_ARG]),
		siteGpu: await (await import("../site-gpu-offer")).siteGpuForMe(),
	});
}

/**
 * This computer's Local AI for this call, or null. An Animate image with an end
 * frame needs the Wan 14B: a small Mac on the 5B (wan-5b.ts) passes it on to the
 * connected GPU machine or the cloud.
 */
async function localMachineForTool(tool: string, args: Record<string, unknown>) {
	const { localMachineFor } = await import("../gpu-machine");
	const kind = machineKindFor(tool, args);
	if (!kind) return null;
	if (tool === "editor_interview") {
		// Local AI's interview, only once D19 is met.
		const { tabRunsInterviewLocally } = await import("@/lib/desktop/comfy/fleet-job");
		if (!tabRunsInterviewLocally(args)) return null;
	}
	if (tool === "editor_animate_image" && str(args.endImage).trim() && !wantsWan5bModel(args)) {
		const { WAN_5B_KIND } = await import("@/lib/desktop/comfy/wan-5b");
		if (await localMachineFor(WAN_5B_KIND)) return null;
	}
	// The models a call may choose (2026-12-07): this computer only when that model's files are in.
	if (kind === "image_edit" && /2511/.test(str(args.editModel))) {
		const { EDIT_2511_KIND } = await import("@/lib/desktop/comfy/kinds");
		return localMachineFor(EDIT_2511_KIND);
	}
	if ((kind === "i2v" || kind === "t2v") && wantsWan5bModel(args)) {
		const { VIDEO_5B_KIND, WAN_5B_KIND } = await import("@/lib/desktop/comfy/wan-5b");
		if (!(await localMachineFor(VIDEO_5B_KIND)) && !(await localMachineFor(WAN_5B_KIND))) return null;
	}
	return localMachineFor(kind);
}

function imageFile(blob: Blob, name: string): File {
	const type = blob.type || "image/png";
	return new File([blob], `${name}.${extFromMime(type)}`, { type });
}

/**
 * editor_open_saved_job: the jobs the studio Space kept in the person's Hugging Face bucket ("Keep a
 * copy"), for a guest too (services/hf-saved-jobs.ts). op list: newest first, or the one with `id`.
 * op open (`folder` or `id`): its finished pictures and clips into the media library (every output
 * with all: true; a clip on the timeline only with add: true), with what it was asked, so it can be
 * made again.
 */
export async function editorOpenSavedJob(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report,
): Promise<Record<string, unknown>> {
	const { listHfSavedJobs, openHfSavedJob } = await import("../hf-saved-jobs");
	const { savedJobResults } = await import("@/lib/compute/hf-saved-jobs");
	const op = str(args.op, "list").trim().toLowerCase();
	const id = str(args.id).trim();
	if (op === "list") {
		report({ phase: "listing", message: "Reading your Hugging Face bucket…", progress: 20 });
		const { bucket, jobs } = await listHfSavedJobs(id || null);
		const limit = Math.min(200, Math.max(1, Math.round(num(args.limit, 20))));
		return {
			ok: true,
			bucket,
			total: jobs.length,
			jobs: jobs.slice(0, limit).map((j) => ({ folder: j.folder, id: j.id, kind: j.kind, startedAt: j.startedAt, results: savedJobResults(j).length, files: j.outputs.length })),
		};
	}
	if (op !== "open") throw new Error("op is list or open.");
	let folder = str(args.folder).trim();
	if (!folder) {
		if (!id) throw new Error("open needs folder or id (from op list).");
		const { jobs } = await listHfSavedJobs(id);
		if (jobs.length === 0) throw new Error(`No saved job ${id} in your Hugging Face bucket.`);
		folder = jobs[0].folder;
	}
	report({ phase: "download", message: "Bringing the job back from your Hugging Face bucket…", progress: 15 });
	const { bucket, job, details, files } = await openHfSavedJob(folder, { all: args.all === true });
	const store = await getStoreForMutation();
	await waitForEditorReady();
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const { videoSeconds } = await import("../hf-studio-runner");
	const media: Array<Record<string, unknown>> = [];
	for (const [index, file] of files.entries()) {
		report({ phase: "saving", message: `Adding ${file.name} to the media library…`, progress: 30 + Math.round((index / Math.max(1, files.length)) * 60) });
		if (file.type.startsWith("video/")) {
			const durationSec = (await videoSeconds(file)) || 5;
			const kind = job.kind === "talk" ? "animate-scene" : job.kind === "interview" ? "interview" : "animate-image";
			const placed = await addGeneratedVideo(context, store, { ...args, add: args.add === true }, { blob: file, kind, durationSec, report });
			media.push({ name: file.name, ...placed });
		} else if (file.type.startsWith("image/")) {
			const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-saved-job", context });
			const mediaId = await importAndGetMediaId(store, file);
			setMediaOriginalUrl(store, mediaId, url);
			media.push({ name: file.name, mediaId, url });
		}
	}
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		ok: true,
		bucket,
		folder: job.folder,
		id: job.id,
		kind: job.kind,
		startedAt: job.startedAt,
		title: details.title,
		state: details.state,
		...(details.gpuSeconds !== null ? { gpuSeconds: details.gpuSeconds } : {}),
		settings: details.settings,
		media,
		note:
			media.length > 0
				? "In the media library. To make it again, call the tool for its kind with these settings (the pictures it used are in the bucket's inputs/ folder)."
				: "This job kept no pictures or clips.",
	};
}

/**
 * editor_generate_image, editor_compose_image or editor_animate_image on the
 * person's own GPU machine, sent from this tab with its key: no plan or credit
 * is involved. Pictures land in the media library, and with `add: true` the
 * first of them on the timeline too; a clip goes on the timeline as
 * editor_animate_image always places it (add: false keeps it in the library).
 *
 * A job the page of the person's own cloud machine runs beside its others
 * (studioJobRunsBeside) has no project: a render or an edit may have the page's
 * one loaded. What it makes is saved in the person's files, and the result names
 * it by address.
 */
export async function runToolOnMachine(
	context: MediaEditorContext,
	tool: string,
	rawArgs: Record<string, unknown>,
	report: Report = noop,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const { runMachineJob, workRoutePreference } = await import("../gpu-machine");
	const args = withRowModel(tool, rawArgs, await workRoutePreference());
	const kind = machineKindFor(tool, args);
	if (!kind) throw new Error(`${tool} does not run on a GPU machine.`);
	// The row's order (Settings → AI Models → "Where work runs"): this computer's ComfyUI (Local AI)
	// and the connected machine, as the person put them.
	const picked = await machineForTool(tool, args, undefined, signal);
	if (!picked) throw new Error("No GPU machine is connected in this browser (Settings → My GPU).");
	const { config, local } = picked;
	const onHf = config.runner === "huggingface";
	const where = local ? "ComfyUI on this computer" : onHf ? "your Hugging Face" : "your GPU machine";
	const store = studioJobRunsBeside(tool, rawArgs) ? null : await getStoreForMutation();
	if (store) await waitForEditorReady();

	const values: Record<string, string | number | boolean | File | File[] | undefined> & { width?: number; height?: number } = {};
	if (tool === "editor_generate_image") {
		const prompt = requireStr(args.prompt, "prompt", tool);
		const style = str(args.style).trim();
		values.prompt = style ? `${prompt}, ${style}` : prompt;
		values.count = Math.min(16, Math.max(1, Math.round(num(args.count, 1))));
		const size = MACHINE_SHAPE_SIZE[str(args.shape, "square").toLowerCase()] ?? MACHINE_SHAPE_SIZE.square;
		values.width = num(args.width, size.width);
		values.height = num(args.height, size.height);
	} else if (tool === "editor_compose_image") {
		values.prompt = requireStr(args.prompt, "prompt", tool);
		const refs = [str(args.backgroundImage), ...(Array.isArray(args.images) ? args.images.map((v) => str(v)) : [])].filter(Boolean);
		if (refs.length === 0) throw new Error("editor_compose_image needs images.");
		report({ phase: "prepare", message: "Reading the pictures…", progress: 5 });
		const files: File[] = [];
		for (const [index, ref] of refs.slice(0, 3).entries()) {
			files.push(imageFile((await resolveInitImage(store, ref)).blob, `compose-${index + 1}`));
		}
		values.image = files[0];
		if (files.length > 1) values.images = files.slice(1);
		// Qwen Image Edit 2511 when asked (2026-12-07); the machine's default is klein.
		if (/2511/.test(str(args.editModel))) values.model = "qwen-edit-2511";
		if (args.width && args.height) {
			values.width = num(args.width, 1024);
			values.height = num(args.height, 1024);
		}
	} else if (kind === "interview") {
		// The whole call: the desktop runs the box's own job with it (desktop/src/comfy.ts submitInterview).
		values.args = JSON.stringify(args);
	} else if (kind === "t2v") {
		values.motionPrompt = requireStr(args.motionPrompt, "motionPrompt", tool);
		values.durationSec = machineClipSeconds(args, onHf);
		if (onHf && str(args.resolution) === "720p") values.resolution = "720p";
		if (wantsWan5bModel(args)) values.model = "wan-5b";
		Object.assign(values, askedShape(args));
	} else if (tool === "editor_animate_scene" && kind === "talking_scene") {
		const ref = requireStr(args.image, "image", tool);
		const script = requireStr(args.script, "script", tool);
		report({ phase: "prepare", message: "Reading the still…", progress: 3 });
		values.image = imageFile((await resolveInitImage(store, ref)).blob, "scene");
		report({ phase: "tts", message: "Speaking the script…", progress: 5 });
		const { ensureTTSLoaded, generateTTS } = await import("@/lib/editor/service-bridge");
		await ensureTTSLoaded();
		const speech = await generateTTS(script, { voiceId: str(args.voiceId) || undefined, speed: num(args.speed, 1), signal });
		const type = speech.blob.type || "audio/wav";
		values.audio = new File([speech.blob], `speech.${extFromMime(type) || "wav"}`, { type });
		values.durationSec = speech.duration;
		const motion = str(args.motionPrompt || args.prompt).trim();
		if (motion) values.motionPrompt = motion;
		Object.assign(values, askedShape(args));
	} else {
		const ref = requireStr(args.image, "image", tool);
		report({ phase: "prepare", message: "Reading the source image…", progress: 5 });
		values.image = imageFile((await resolveInitImage(store, ref)).blob, "animate");
		// Wan 2.2 TI2V 5B when asked (2026-12-07): it has no end frame.
		const fiveB = wantsWan5bModel(args);
		if (fiveB) values.model = "wan-5b";
		// The frame the clip ends on: Local AI's first-last graph (14B) and the GPU panel both take it.
		const end = fiveB ? "" : str(args.endImage).trim();
		if (end) values.endImage = imageFile((await resolveInitImage(store, end)).blob, "animate-end");
		const motion = str(args.motionPrompt).trim();
		if (motion) values.motionPrompt = motion;
		values.durationSec = machineClipSeconds(args, onHf);
		if (onHf && str(args.resolution) === "720p") values.resolution = "720p";
		Object.assign(values, askedShape(args));
	}

	const seed = seedFrom(args.seed);
	if (seed) values.seed = seed;
	report({ phase: "generating", message: `Sending to ${where}…`, progress: 10 });
	const { job, files } = await runMachineJob(config, kind, values, {
		signal,
		onlyHere: runnerForRunOn(args[RUN_ON_ARG]) !== null,
		onUpdate: (next) => {
			const pct = next.progress?.max ? Math.round((next.progress.value / next.progress.max) * 100) : null;
			report({
				phase: "generating",
				message:
					next.status === "running"
						? `Running on ${where}${pct !== null ? ` ${pct}%` : ""}…`
						: next.status === "waking"
							? "Your Hugging Face studio is waking up. It takes a few minutes after a quiet spell…"
							: `Waiting for ${where}…`,
				progress: pct !== null ? 10 + Math.round(pct * 0.6) : 15,
			});
		},
	});
	if (files.length === 0) throw new Error(`${local ? "ComfyUI on this computer" : onHf ? "Your Hugging Face" : "Your GPU machine"} finished without a file.`);
	// No nudity check on the person's own computer (the desktop ComfyUI plan, D3).
	const ranOn = local
		? { ranOn: "this computer", machineJobId: job.id, ...(seed ? { seed } : {}) }
		: onHf
			? {
					ranOn: "your Hugging Face (ZeroGPU minutes on your account)",
					machine: config.url,
					machineJobId: job.id,
					// What it drew with: pass `seed` back for the same result, or a new one for another.
					...(Number(job.result?.seed) > 0 ? { seed: Number(job.result?.seed) } : {}),
					...(Array.isArray(job.result?.seeds) && job.result.seeds.length > 1 ? { seeds: job.result.seeds } : {}),
					...(job.result?.stoppedBecause ? { asked: job.result.asked, stoppedBecause: job.result.stoppedBecause } : {}),
					...(typeof job.result?.savedTo === "string" ? { keptInHuggingFaceBucket: `https://huggingface.co/buckets/${job.result.savedTo}` } : {}),
				}
			: { ranOn: "your own GPU machine", machine: config.url, machineJobId: job.id, ...(seed ? { seed } : {}) };

	if (kind === "interview") {
		// In the media library, as a cloud interview lands in My Files; on the timeline only with add: true.
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const result = job.result ?? {};
		const durationSec = Number(result.durationSec) || 0;
		const placed = await addGeneratedVideo(context, store, { ...args, add: args.add === true }, {
			blob: video,
			kind: "interview",
			durationSec: durationSec || 30,
			report,
		});
		const srt = files.find((file) => /\.srt$/i.test(file.name) || file.type.includes("subrip"));
		return {
			ok: true,
			mode: "interview",
			...ranOn,
			...placed,
			...(durationSec ? { durationSec } : {}),
			...(Number(result.width) > 0 ? { width: result.width, height: result.height } : {}),
			...(Number(result.fps) > 0 ? { fps: result.fps } : {}),
			...(Array.isArray(result.lines) ? { lines: result.lines } : {}),
			...(srt ? { captionsSrt: await srt.text() } : {}),
			note: `Made by ${onHf ? "the studio on your Hugging Face" : "Local AI on this computer"} and kept in ${store ? "the media library" : "the person's files"} (not in My Files' saved interviews). Put it on the timeline with editor_add_media${store ? "" : " { src: url }"}.`,
		};
	}
	// The video window's Prompts list keeps a clip made here with its prompt and seed (cloud clips are
	// read from their jobs). Never holds the clip up.
	const noteVideoPrompt = (videoKind: "scene" | "i2v" | "t2v" | "talking", placed: Record<string, unknown>) => {
		const prompt = str(args.motionPrompt || args.prompt).trim();
		if (!prompt) return;
		void import("../machine-prompt-history").then(({ recordMachineVideoPrompt }) =>
			recordMachineVideoPrompt({
				prompt,
				kind: videoKind,
				seed: Number(job.result?.seed) || seed || null,
				ratio: str(args.ratio).trim() || undefined,
				durationSec: Number(values.durationSec) || undefined,
				outputUrl: typeof placed.url === "string" ? placed.url : null,
				ranOn: local ? "local" : onHf ? "huggingface" : "machine",
			}),
		);
	};
	if (kind === "t2v") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-scene",
			durationSec: Number(values.durationSec) || 3,
			report,
		});
		noteVideoPrompt(tool === "editor_animate_scene" ? "scene" : "t2v", placed);
		return { ok: true, mode: "t2v", backend: "t2v", ...ranOn, ...placed };
	}
	if (tool === "editor_animate_scene") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const talking = kind === "talking_scene";
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-scene",
			durationSec: Number(job.result?.durationSec) || (Number(values.durationSec) || (talking ? 4 : 3)) + (talking ? 0.3 : 0),
			report,
		});
		noteVideoPrompt(talking ? "talking" : "scene", placed);
		// A Storyline scene's next one starts from this one's last frame, as a cloud scene's does.
		const lastFrameUrl = await uploadLastFrame(context, video).catch(() => null);
		return {
			ok: true,
			mode: talking ? "talking_scene" : "i2v",
			backend: talking ? "s2v" : "auto",
			...ranOn,
			...placed,
			...(lastFrameUrl ? { lastFrameUrl } : {}),
		};
	}
	if (tool === "editor_animate_image") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-image",
			durationSec: Number(values.durationSec) || 3,
			report,
		});
		noteVideoPrompt("i2v", placed);
		return { ok: true, mode: "machine", ...ranOn, ...placed };
	}

	report({ phase: "saving", message: store ? "Adding to the media library…" : "Saving to your files…", progress: 80 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const stills: { mediaId?: string; url: string }[] = [];
	for (const file of files) {
		if (!file.type.startsWith("image/")) continue;
		const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-machine", context });
		if (!store) {
			stills.push({ url });
			continue;
		}
		const mediaId = await importAndGetMediaId(store, file);
		setMediaOriginalUrl(store, mediaId, url);
		stills.push({ mediaId, url });
	}
	if (stills.length === 0) throw new Error("Your GPU machine finished without a picture.");
	if (!store) {
		report({ phase: "done", message: "Saved to your files", progress: 100 });
		return {
			ok: true,
			...ranOn,
			url: stills[0].url,
			kept: stills,
			note: "Made on the person's own Hugging Face and saved in their files; no project was open for it. Put it in one with editor_add_media { src: url, sessionId }.",
		};
	}
	const result = { ok: true, ...ranOn, mediaId: stills[0].mediaId, url: stills[0].url, kept: stills };
	let notPlaced = "";
	if (args.add === true && stills[0].mediaId) {
		report({ phase: "adding", message: "Adding the clip to the timeline…", progress: 90 });
		const history = store.getState().actionHistory;
		history.beginGroup("Add generated picture");
		try {
			const placed = await placeMediaClip(store, args, {
				kind: "image",
				mediaId: stills[0].mediaId,
				start: Math.max(0, num(args.start, 0)),
				duration: Math.max(0.1, num(args.duration, 5)),
				trimStart: 0,
			});
			markMcpOwnsStore();
			report({ phase: "done", message: "Clip added", progress: 100 });
			return { ...result, ...placed, added: true };
		} catch (err) {
			// The picture is made and saved: a job that failed here would draw it again.
			notPlaced = ` It could not be put on the timeline: ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			history.endGroup();
		}
	}
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		...result,
		added: false,
		note: `Made on the person's own GPU machine and added to the media library.${notPlaced} Put one on the timeline with editor_add_media.`,
	};
}
