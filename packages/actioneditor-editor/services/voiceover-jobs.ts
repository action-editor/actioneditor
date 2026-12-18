"use client";

/**
 * voiceover-jobs.ts — running text-to-speech renders, keyed by the audio clip
 * they fill.
 *
 * Speaking a paragraph is quick; getting the voice ready is not. Kokoro's weights
 * and a Chatterbox clone's model are both downloaded on first use, which is
 * minutes on a cold cache, and the download is charged to whoever pressed
 * Generate first. So the job cannot belong to the inspector section that started
 * it — selecting another clip unmounts that section, and a job that died with it
 * would leave a pending block that nothing will ever fill. Keeping it here lets
 * the inspector come and go and re-attach to whatever is still running.
 *
 * Mirrors `talking-portrait-jobs.ts`, for the same reason and with the same shape.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { sttLanguageForVoice } from "@/lib/transcript/stt-model";
import { useCallback, useSyncExternalStore } from "react";
import { getEditorHost } from "@/packages/editor-host";
import type { VoiceoverExt } from "@/lib/editor/extensions";
import { phoneNeedsCloud, phoneRefusedMessage } from "@/lib/device/phone-local-ai";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";
import { resolveSpoken } from "@/lib/speech/spoken-script";
import { toast } from "../stores/notification-store";
import { useProjectStore } from "../stores/project-store";
import { landVoiceoverMedia, patchVoiceover } from "./ai-scene-actions";
import { addScriptCaptions } from "./script-captions";

export interface VoiceoverJob {
	clipId: string;
	message: string;
	/** 0–100, or null while the phase has no measurable progress. */
	pct: number | null;
}

type Listener = () => void;

const jobs = new Map<string, VoiceoverJob>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<Listener>();

function emit(): void {
	for (const listener of listeners) listener();
}

function setJob(clipId: string, job: VoiceoverJob): void {
	jobs.set(clipId, job);
	emit();
}

export function getVoiceoverJob(clipId: string): VoiceoverJob | undefined {
	return jobs.get(clipId);
}

/**
 * Speak `clipId`'s script and land the audio on it.
 *
 * Resolves when the job is over either way; the caller needs nothing back,
 * because everything it produces is written to the clip and the recipe.
 */
export async function startVoiceoverJob(
	clipId: string,
	recipe: VoiceoverExt,
): Promise<void> {
	if (jobs.has(clipId)) return;
	const script = recipe.script.trim();
	if (!script) return;
	// Where it is spoken: the person's order (AI Models → Where work runs →
	// Narration, lib/node-link/router.ts), this device and their Spaces. A voice
	// clone speaks through Chatterbox here only.
	const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
	const steps = await narrationSteps(isClonedVoiceId(recipe.voiceId));
	if (!steps.some((s) => s.place === "space")) {
		// A guest on a phone whose browser cannot hold the voice model is told so,
		// with the cloud as an option.
		if (!getEditorHost().compute.cloud && phoneNeedsCloud("kokoro")) return;
	}

	const controller = new AbortController();
	controllers.set(clipId, controller);
	setJob(clipId, { clipId, message: "Loading voice…", pct: null });
	patchVoiceover(clipId, { status: "pending" });

	try {
		const spoken = await resolveSpoken(
			script,
			recipe.voiceId,
			recipe.translation,
		);
		if (spoken !== script) patchVoiceover(clipId, { translation: spoken });
		const speakHere = async () => {
		const { ensureTTSLoaded, generateTTS } = await import(
			"@/lib/editor/service-bridge"
		);
		// A clone speaks through Chatterbox, which loads itself — booting Kokoro
		// for it would download a second model that never gets used.
		if (!isClonedVoiceId(recipe.voiceId)) await ensureTTSLoaded();
		if (controller.signal.aborted)
			throw new DOMException("Aborted", "AbortError");

		return generateTTS(spoken, {
			voiceId: recipe.voiceId,
			speed: recipe.speed,
			exaggeration: isClonedVoiceId(recipe.voiceId)
				? recipe.exaggeration
				: undefined,
			signal: controller.signal,
			onChunkProgress: (current, total) => {
				setJob(clipId, {
					clipId,
					message:
						total > 1
							? `Speaking part ${current} of ${total}…`
							: "Speaking the script…",
					pct: total > 1 ? Math.round((current / total) * 100) : null,
				});
			},
			onModelProgress: (p) => {
				const pct =
					p.loaded != null && p.total
						? Math.round((p.loaded / p.total) * 100)
						: null;
				setJob(clipId, {
					clipId,
					message: p.file
						? `Loading voice model ${p.file}…`
						: `Loading voice model… ${p.status ?? ""}`.trim(),
					pct,
				});
			},
		});
		};
		const { blob, duration } = await speakInOrder(steps, {
			here: speakHere,
			onSpace: async (space) => {
				const { narrateOnSpace } = await import("./peer-work");
				return narrateOnSpace({
					space,
					script: spoken,
					voiceId: recipe.voiceId || "af_heart",
					speed: recipe.speed,
					signal: controller.signal,
					onStatus: (message) => setJob(clipId, { clipId, message, pct: null }),
				});
			},
			onNext: (space, err) =>
				toast.warning(
					libraryTextText("voiceover.triedNext", { name: space.name || space.url }),
					err instanceof Error ? err.message : String(err),
				),
			signal: controller.signal,
		});

		setJob(clipId, { clipId, message: "Placing the audio…", pct: null });
		const landed = await landVoiceoverMedia({
			clipId,
			blob,
			fallbackDurationSec: duration,
		});

		if (recipe.captions && landed) {
			setJob(clipId, {
				clipId,
				message: "Adding karaoke captions…",
				pct: null,
			});
			try {
				await addScriptCaptions({
					blob,
					script: spoken,
					language: sttLanguageForVoice(recipe.voiceId),
					startTime: landed.startTime,
					durationSec: landed.durationSec,
					source: "voiceover",
				});
			} catch (captionErr) {
				// The speech is on the timeline; losing its captions is not a reason
				// to report the take as failed.
				toast.warning(
					libraryTextText("voiceover.captionsSkipped"),
					captionErr instanceof Error ? captionErr.message : String(captionErr),
				);
			}
		}

		toast.success(
			libraryTextText("voiceover.ready"),
			libraryTextText("voiceover.readyBody", { seconds: (landed?.durationSec ?? duration).toFixed(1) }),
		);
	} catch (err) {
		// An abort is a decision, not a failure: leave the block pending and the
		// recipe editable rather than marking it broken.
		if (err instanceof DOMException && err.name === "AbortError") {
			patchVoiceover(clipId, { status: "idle" });
		} else {
			patchVoiceover(clipId, { status: "error" });
			toast.error(
				libraryTextText("voiceover.failed"),
				err instanceof Error ? err.message : String(err),
			);
		}
	} finally {
		jobs.delete(clipId);
		controllers.delete(clipId);
		emit();
	}
}

/** Stop the take filling `clipId`, leaving the clip and recipe in place. */
export function abortVoiceoverJob(clipId: string): void {
	controllers.get(clipId)?.abort();
}

/** Every running job, for the work list (packages/actioneditor-editor/services/local-work.ts). */
export function listVoiceoverJobs(): VoiceoverJob[] {
	return [...jobs.values()];
}

export function subscribeVoiceoverJobs(listener: Listener): () => void {
	return subscribe(listener);
}

function subscribe(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * The job filling `clipId`, or undefined.
 *
 * The snapshot is the stored object, which is replaced rather than mutated on
 * every update, so identity is a safe change signal.
 */
export function useVoiceoverJob(
	clipId: string | null | undefined,
): VoiceoverJob | undefined {
	const getSnapshot = useCallback(
		() => (clipId ? jobs.get(clipId) : undefined),
		[clipId],
	);
	return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}

type NarrationStep = { place: "device" | "cloud" | "space"; space?: LinkedSpace };

/** The places to speak a script, in the person's order: this device (when its browser may hold the voice) and their Spaces. */
async function narrationSteps(clone: boolean): Promise<NarrationStep[]> {
	if (clone || typeof window === "undefined") return [{ place: "device" }];
	const { workPlan } = await import("@/lib/node-link/browser-spaces");
	return workPlan("narration", { deviceCan: !phoneRefusedMessage("kokoro"), cloud: false });
}

/**
 * The first place in `steps` that speaks the script; one that fails hands it
 * to the next (`onNext` says so). A stop (abort) ends it at once.
 */
export async function speakInOrder<T>(
	steps: readonly NarrationStep[],
	run: {
		here: () => Promise<T>;
		onSpace: (space: LinkedSpace) => Promise<T>;
		onNext?: (space: LinkedSpace, err: unknown) => void;
		signal?: AbortSignal;
	},
): Promise<T> {
	let lastErr: unknown = null;
	for (const [i, step] of steps.entries()) {
		if (step.place === "device") return run.here();
		if (step.place !== "space" || !step.space) continue;
		try {
			return await run.onSpace(step.space);
		} catch (err) {
			if (run.signal?.aborted) throw err;
			lastErr = err;
			if (i < steps.length - 1) run.onNext?.(step.space, err);
		}
	}
	throw lastErr ?? new Error(libraryTextText("voiceover.nowhere"));
}
