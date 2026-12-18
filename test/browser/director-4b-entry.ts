/**
 * Browser bundle entry for the Director evals.
 *
 * Exposes the production router, writer, and patch path on `window`, plus a
 * thin model loader over the real wllama backend, so the spec measures what a
 * user's tab would do with Qwen3.5-4B and not a reimplementation of it.
 */

import { detectIntentHeuristic, detectIntent } from "../../lib/ai-director/intent";
import {
	deckBudget,
	deckTargetSeconds,
	deckLengthFromAnswer,
	heuristicReview,
	wantsSlideDeck,
	writeSlideDeck,
	type DeckProfile,
	type DeckTextSource,
	type SlideDeck,
} from "../../lib/ai-director/slide-deck";
import { buildPatchPrompt } from "../../lib/ai-director/storyboard-flow";
import {
	applyPatch,
	PATCH_SCHEMA,
	validatePatch,
	type Patch,
} from "../../lib/ai-director/storyboard-schema";
import { completeStructuredWith, type StructuredCompleteOpts } from "../../lib/ai-director/structured";
import { WllamaBackend, wllamaGpuWasmSupported } from "../../lib/llm/backends/wllama-backend";
import type { SlidePlanItem } from "../../lib/template/components/slide-plan";

export interface DirectorEvalModel {
	modelId: string;
	tier: "gpu" | "cpu";
	loadMs: number;
	notice: string | null;
}

export interface DirectorEvalWrite {
	deck: SlideDeck;
	ms: number;
	calls: number;
}

let backend: WllamaBackend | null = null;
let calls = 0;

async function loadModel(modelId: string): Promise<DirectorEvalModel> {
	const started = performance.now();
	backend = new WllamaBackend();
	await backend.initialize(modelId, (p, msg) => {
		(window as unknown as { __directorProgress?: string }).__directorProgress = `${Math.round(p * 100)}% ${msg}`;
	});
	const gpu = wllamaGpuWasmSupported() && !backend.notice && "gpu" in navigator;
	return { modelId, tier: gpu ? "gpu" : "cpu", loadMs: Math.round(performance.now() - started), notice: backend.notice };
}

const complete = async (step: StructuredCompleteOpts): Promise<string> => {
	if (!backend) throw new Error("load a model first");
	calls++;
	return backend.complete(step.prompt, {
		systemPrompt: step.systemPrompt,
		maxTokens: step.maxTokens ?? 480,
		temperature: step.temperature ?? 0.4,
		schema: step.schema,
		thinking: false,
	});
};

async function write(opts: {
	request: string;
	targetSeconds: number;
	texts?: DeckTextSource[];
	profile: DeckProfile;
}): Promise<DirectorEvalWrite> {
	const started = performance.now();
	const before = calls;
	const deck = await writeSlideDeck({
		request: opts.request,
		targetSeconds: opts.targetSeconds,
		texts: opts.texts,
		complete: (step) =>
			complete({
				prompt: step.prompt,
				systemPrompt: step.systemPrompt,
				maxTokens: step.maxTokens,
				temperature: step.temperature,
				schema: step.schema,
			}),
		loadTranscript: async () => null,
		profile: opts.profile,
	});
	return { deck, ms: Math.round(performance.now() - started), calls: calls - before };
}

async function intent(request: string, ctx: { hasFiles?: boolean; hasTextSources?: boolean }) {
	return detectIntent(request, ctx, complete);
}

async function patch(slides: SlidePlanItem[], request: string): Promise<{ patch: Patch; applied: SlidePlanItem[] }> {
	const out = await completeStructuredWith(complete, {
		prompt: buildPatchPrompt(slides, request),
		systemPrompt:
			"You edit a slideshow plan from the user's words. Reply with JSON only: a list of small, typed changes. Change only what they asked.",
		maxTokens: 500,
		temperature: 0.2,
		schema: PATCH_SCHEMA,
		validate: validatePatch,
	});
	return { patch: out, applied: applyPatch(slides, out).slides };
}

declare global {
	interface Window {
		__director: {
			loadModel: typeof loadModel;
			write: typeof write;
			intent: typeof intent;
			patch: typeof patch;
			detectIntentHeuristic: typeof detectIntentHeuristic;
			deckTargetSeconds: typeof deckTargetSeconds;
			deckLengthFromAnswer: typeof deckLengthFromAnswer;
			deckBudget: typeof deckBudget;
			heuristicReview: typeof heuristicReview;
			wantsSlideDeck: typeof wantsSlideDeck;
			gpuWasm: typeof wllamaGpuWasmSupported;
			calls: () => number;
		};
	}
}

window.__director = {
	loadModel,
	write,
	intent,
	patch,
	detectIntentHeuristic,
	deckTargetSeconds,
	deckLengthFromAnswer,
	deckBudget,
	heuristicReview,
	wantsSlideDeck,
	gpuWasm: wllamaGpuWasmSupported,
	calls: () => calls,
};
