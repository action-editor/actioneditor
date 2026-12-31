"use client";

/**
 * worker-bridge.ts — Direct-invocation bridge for the SaladCloud REST shim.
 *
 * The container's REST surface (workers/ai-image-video/src/rest.mjs) calls these via
 * `page.evaluate(window.__worker.*)` to run raw AI ops without going through the
 * relay job queue. Everything reuses the exact in-browser engines the app uses:
 * Kokoro TTS, Whisper STT, the local LLM (wllama/WebLLM), and the SVG generator.
 *
 * Return values are always JSON-serializable (Blobs are base64-encoded) so they
 * cross the page.evaluate boundary cleanly.
 */

import { isOwnMachineLanguageJob, OWN_MACHINE_LANGUAGE_MODEL } from "@/lib/fleet/own-machine-language";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import type { McpProgress, McpRelayHandler } from "@/packages/actioneditor-editor/services/mcp-relay-client";

type RelayLookup = (name: string) => McpRelayHandler | undefined;

const LLM_TASKS = ["clipping", "contentWriting", "svgGraphics"] as const;
type LlmTask = (typeof LLM_TASKS)[number];
export type WarmTask =
	| LlmTask
	| "talkingPortrait"
	| "voiceClone"
	| "renderExport";

function isLlmTask(task: WarmTask): task is LlmTask {
	return (LLM_TASKS as readonly string[]).includes(task);
}

async function blobToBase64(blob: Blob): Promise<string> {
	const buf = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < buf.length; i += chunk) {
		binary += String.fromCharCode(...buf.subarray(i, i + chunk));
	}
	return btoa(binary);
}

function base64ToBlob(base64: string, mime: string): Blob {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return new Blob([bytes], { type: mime });
}

export interface WorkerBridge {
	tts(
		text: string,
		opts?: {
			voiceId?: string;
			speed?: number;
			referenceAudioUrl?: string;
			exaggeration?: number;
		},
	): Promise<{ audioBase64: string; mime: string; duration: number }>;
	stt(input: {
		url?: string;
		audioBase64?: string;
		mime?: string;
	}): Promise<{ words: Array<{ text: string; start: number; end: number }> }>;
	llm(
		prompt: string,
		opts?: {
			task?: "clipping" | "contentWriting" | "svgGraphics";
			systemPrompt?: string;
			maxTokens?: number;
			temperature?: number;
			json?: boolean;
			/** JSON Schema the reply must satisfy. */
			schema?: Record<string, unknown>;
			thinking?: boolean;
		},
	): Promise<{
		text: string;
		/** The model that answered, so a fallback cannot pass for the tier's Qwen. */
		modelId?: string;
		backendId?: string;
		fellBack?: boolean;
	}>;
	svg(opts: Record<string, unknown>): Promise<{ svg: string }>;
	/**
	 * Warm a model into this profile's caches. The generative categories go
	 * through the same path `ai_load_model` uses, so a prewarm that reports ready
	 * is reporting the thing a real job will find — and reports `missing` when the
	 * deployment would fall back instead.
	 */
	warm(
		task: WarmTask,
	): Promise<{ ok: boolean; ready?: boolean; missing?: string[] }>;
	runTool(tool: string, args: Record<string, unknown>): Promise<unknown>;
	/**
	 * Run a queued job this box's controller claimed, as the relay runs a job
	 * the page claims: the handler knows its job (relay-job-context.ts) and an
	 * own AI key comes as a one-job pass (lib/llm/own-keys/job-key.ts). Clip
	 * ideas and social copy (workers/ai-image-video/src/page-language-job.mjs).
	 */
	runJob(job: { jobId: string; tool: string; args: Record<string, unknown>; ownKey?: unknown }): Promise<unknown>;
	/** The row of a job `runJob` has under way was cancelled: its work stops here too. False when it is not running. */
	cancelJob(jobId: string): boolean;
}

declare global {
	interface Window {
		__worker?: WorkerBridge;
		__workerBridgeReady?: boolean;
	}
}

/** How often a job whose model is at work says so (`runJob`). */
const WORKING_EVERY_MS = 20_000;

/** Install `window.__worker`. Idempotent. */
export function installWorkerBridge({
	getRelayHandler,
	loadRelayHandlers,
}: {
	getRelayHandler: RelayLookup;
	/** Loads the page's tools; called again, the same load. */
	loadRelayHandlers: () => Promise<void>;
}): void {
	if (typeof window === "undefined" || window.__workerBridgeReady) return;

	/**
	 * A tool's handler, once the page's tools are loaded. The bridge is up a moment before they are,
	 * and the machine hands a page it just opened its job as soon as the bridge is: looked up at
	 * once, the first job of a machine that had just woken failed with "No relay handler
	 * registered", and three of those in a row held a person's own Space off its writing
	 * (lib/fleet/lane-holds.ts, 2026-12-23).
	 */
	const relayHandler = async (tool: string): Promise<McpRelayHandler> => {
		const ready = getRelayHandler(tool);
		if (ready) return ready;
		await loadRelayHandlers();
		const loaded = getRelayHandler(tool);
		if (!loaded) throw new Error(`No relay handler registered for "${tool}"`);
		return loaded;
	};

	/** The jobs `runJob` has under way, by id: what `cancelJob` stops. */
	const running = new Map<string, AbortController>();

	const bridge: WorkerBridge = {
		async tts(text, opts) {
			const { ensureTTSLoaded, generateTTS } = await import(
				"@/lib/editor/service-bridge"
			);
			const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
			// Clones use Chatterbox — skip Kokoro bootstrap.
			if (!isClonedVoiceId(opts?.voiceId)) {
				await ensureTTSLoaded();
			}
			const { blob, duration } = await generateTTS(text, {
				voiceId: opts?.voiceId,
				speed: opts?.speed,
				referenceAudioUrl: opts?.referenceAudioUrl,
				exaggeration: opts?.exaggeration,
			});
			return {
				audioBase64: await blobToBase64(blob),
				mime: blob.type || "audio/wav",
				duration,
			};
		},

		async stt(input) {
			const { ensureSTTLoaded, generateSTT } = await import(
				"@/lib/editor/service-bridge"
			);
			await ensureSTTLoaded();
			let blob: Blob;
			if (input.audioBase64) {
				blob = base64ToBlob(input.audioBase64, input.mime || "audio/wav");
			} else if (input.url) {
				const res = await fetch(input.url);
				blob = await res.blob();
			} else {
				throw new Error("stt requires `url` or `audioBase64`");
			}
			return generateSTT(blob);
		},

		async llm(prompt, opts) {
			const { withLlm } = await import("@/lib/browser-ai/llm-session");
			return withLlm(
				{ task: opts?.task ?? "contentWriting", reason: "worker bridge" },
				async ({ engine, modelId, backendId, fellBack }) => ({
					text: await engine.complete(prompt, {
						systemPrompt: opts?.systemPrompt,
						maxTokens: opts?.maxTokens,
						temperature: opts?.temperature,
						json: opts?.json,
						schema: opts?.schema,
						thinking: opts?.thinking,
					}),
					modelId,
					backendId,
					fellBack,
				}),
			);
		},

		async svg(opts) {
			const { generateSvg } = await import("@/lib/video-template/svg-generator");
			// Passthrough — caller supplies { concept, settings, theme, ... }.
			const svg = await generateSvg(
				opts as unknown as Parameters<typeof generateSvg>[0],
			);
			return { svg };
		},

		async warm(task) {
			if (isLlmTask(task)) {
				const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
				const lease = await acquireLlm({ task, reason: "worker warm", priority: "background" });
				lease.release();
				return { ok: true };
			}
			if (task === "voiceClone") {
				const { generateTTS } = await import("@/lib/editor/service-bridge");
				try {
					await generateTTS("probe", { voiceId: "af_heart" });
					return { ok: true, ready: true };
				} catch (e) {
					return { ok: false, ready: false, missing: [String(e)] };
				}
			}
			if (task === "renderExport") {
				const canvas = document.createElement("canvas");
				canvas.width = 32;
				canvas.height = 32;
				const ctx = canvas.getContext("2d");
				if (!ctx) return { ok: false, ready: false, missing: ["no 2d context"] };
				ctx.fillStyle = "#e11d48";
				ctx.fillRect(0, 0, 32, 32);
				const pix = ctx.getImageData(4, 4, 1, 1).data;
				const notBlack = pix[0] > 80;
				return { ok: notBlack, ready: notBlack, missing: notBlack ? [] : ["black-frame"] };
			}
			const handler = await relayHandler("ai_load_model");
			const out = (await handler({ category: task }, () => {})) as {
				ok?: boolean;
				ready?: boolean;
				missing?: string[];
			};
			return {
				ok: out?.ok !== false,
				...(typeof out?.ready === "boolean" ? { ready: out.ready } : {}),
				...(out?.missing ? { missing: out.missing } : {}),
			};
		},

		async runTool(tool, args) {
			const handler = await relayHandler(tool);
			const { withJobSave } = await import("@/lib/storage/workflow-save-context");
			return withJobSave(args, async () => handler(args, () => {}));
		},

		async runJob(job) {
			const handler = await relayHandler(job.tool);
			const { withRelayJob } = await import("@/packages/actioneditor-editor/services/relay-job-context");
			const { withActiveRelayJob } = await import("@/packages/actioneditor-editor/services/mcp-relay-client");
			const { workflowJobWithoutKey } = await import("@/lib/llm/own-keys/job-key");
			const { withJobKeyRoute } = await import("@/lib/browser-ai/own-key-route");
			const { withJobSave } = await import("@/lib/storage/workflow-save-context");
			// A HighLevel workflow's job runs only through its key's pass; without one it fails (W2).
			const keyless = workflowJobWithoutKey(job.args ?? {}, job.ownKey ?? null);
			if (keyless) throw new Error(keyless);
			// The machine's controller reads this line every few seconds and writes it on the job
			// (workers/ai-image-video/src/page-language-job.mjs). A step that names no number
			// keeps the last one, and the number never goes back.
			const lines = ((window as unknown as { __workerJobProgress?: Record<string, unknown> }).__workerJobProgress ??= {});
			let shown = 0;
			let step: { phase?: string; message?: string } = {};
			// One answer can take minutes with no step of its own. This count goes on the line while the
			// model works, and only then: it is how the app tells a slow job from a stuck one
			// (lib/mcp/job-progress.ts stepAtFor). People are shown nothing of it.
			let worked = 0;
			let workedAt = Date.now();
			const write = () => {
				lines[job.jobId] = { ...step, progress: shown, ...(worked > 0 ? { value: worked } : {}) };
			};
			const report: McpProgress = (p) => {
				if (typeof p.progress === "number" && Number.isFinite(p.progress)) shown = Math.max(shown, Math.round(p.progress));
				step = { ...(p.phase ? { phase: p.phase } : {}), ...(p.message ? { message: p.message } : {}) };
				write();
			};
			const onWork = () => {
				if (Date.now() - workedAt < WORKING_EVERY_MS) return;
				workedAt = Date.now();
				worked++;
				write();
			};
			const stop = new AbortController();
			running.set(job.jobId, stop);
			let restore = () => {};
			let writer: ReturnType<typeof import("@/lib/llm/workflow-writer").modelThatMustAnswer> | null = null;
			// Clip ideas or social copy sent to the person's own machine with no key (lib/fleet/
			// own-machine-language.ts): this page answers with the 4B on the processor, for this job
			// only, and then has its own choices back. No smaller model stands in, as its writing is
			// not usable: when the 4B will not load, social copy fails with the reason, and clip ideas
			// are cut at the pauses and say so (lib/clip/segment-detection-llm.ts clipIdeasProvenance).
			if (!job.ownKey && isOwnMachineLanguageJob(job.tool, job.args ?? {})) {
				const { forceWorkerTaskModel, getWorkerTaskModel } = await import("@/lib/llm/engine");
				const onProcessor = { modelId: OWN_MACHINE_LANGUAGE_MODEL, backendId: "wllama" as const };
				let model: Parameters<typeof forceWorkerTaskModel>[1] = onProcessor;
				// A HighLevel workflow's: a machine with a graphics card writes with the model its page keeps
				// there (worker-boot.tsx), and the job ends when no model answers (workflow-writer.ts).
				if (hasWorkflowMachineArg(job.args)) {
					const kept = getWorkerTaskModel("contentWriting");
					if (kept?.backendId === "webllm") {
						model = { modelId: kept.modelId, backendId: kept.backendId, fallbackModelId: onProcessor.modelId, fallbackBackendId: onProcessor.backendId };
					}
					const [{ modelThatMustAnswer }, { machineWriterNote }] = await Promise.all([import("@/lib/llm/workflow-writer"), import("@/lib/llm/own-keys/job-tools")]);
					writer = modelThatMustAnswer(machineWriterNote(job.args));
				}
				restore = forceWorkerTaskModel(["clipping", "contentWriting"], { ...model, noFallback: true, signal: stop.signal, onWork, ...writer });
				report({
					phase: "model",
					message:
						model === onProcessor
							? "Loading the 4B language model on this machine's processor (about 2.7 GB the first time)…"
							: "Loading the language model on this machine's graphics card…",
				});
			}
			const run = () => withRelayJob(job.jobId, () => withJobKeyRoute(job.ownKey ?? null, () => handler(job.args ?? {}, report, stop.signal)));
			try {
				// A HighLevel workflow job's save stamp rides on this page's uploads while its handler runs (lib/storage/workflow-save.ts).
				return await withActiveRelayJob(() => withJobSave(job.args, run));
			} catch (err) {
				const noModel = stop.signal.aborted ? null : writer?.mustStop();
				if (!noModel) throw err;
				console.warn(`[worker] ${job.tool} ${job.jobId}: the writing model failed`, err);
				throw noModel;
			} finally {
				restore();
				running.delete(job.jobId);
				delete lines[job.jobId];
			}
		},

		cancelJob(jobId) {
			const stop = running.get(jobId);
			stop?.abort();
			return stop !== undefined;
		},
	};

	window.__worker = bridge;
	window.__workerBridgeReady = true;
}
