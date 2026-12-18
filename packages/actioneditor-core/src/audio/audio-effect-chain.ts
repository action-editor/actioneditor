/**
 * audio-effect-chain.ts — build a clip's DSP chain, for both render paths.
 *
 * EQ, compression, reverb and delay were implemented twice and only worked once.
 * `RealtimeAudioGraph` built a correct chain for the preview, while the offline
 * export had a separate `createEffectNode` that had no reverb case at all and a
 * "delay" that was a bare `DelayNode` — no feedback, no wet/dry mix, so it just
 * shifted the whole signal later instead of echoing it. On top of that, the export
 * never looked at `clip.audioEffects` in the first place, so every one of these
 * was audible in the preview and silent in the rendered file.
 *
 * A `BaseAudioContext` is enough to build any of these nodes, and both an
 * `AudioContext` and an `OfflineAudioContext` are one, so a single builder serves
 * both. The node handles come back with the chain because the realtime graph
 * retunes them live while the user drags a slider; the export builds once and
 * throws them away.
 */

import type { Effect } from "../types/timeline";

/** Wet/dry convolution reverb. */
export interface ReverbNodes {
	inputGain: GainNode;
	dryGain: GainNode;
	wetGain: GainNode;
	convolver: ConvolverNode;
	outputGain: GainNode;
}

/** Feedback delay with a wet/dry mix. */
export interface DelayNodes {
	inputGain: GainNode;
	delayNode: DelayNode;
	feedbackGain: GainNode;
	wetGain: GainNode;
	dryGain: GainNode;
	outputGain: GainNode;
}

/**
 * A built chain: connect a source into `input` and `output` to a destination.
 *
 * When the chain is empty both are the same pass-through gain node, so callers
 * never need to special-case "no effects".
 */
export interface AudioEffectChain {
	input: AudioNode;
	output: AudioNode;
	compressor: DynamicsCompressorNode | null;
	eqFilters: BiquadFilterNode[];
	reverb: ReverbNodes | null;
	delay: DelayNodes | null;
	/** Per-band cuts from a noise-reduction effect, in series like the EQ's. */
	noiseFilters: BiquadFilterNode[];
}

/**
 * Audio effect types this builder renders.
 *
 * The `AudioEffectType` union is wider than this: `gain` only exists in the offline
 * buffer processor, and `fadeIn`/`fadeOut`/`pan`/`ducking` are names for things
 * stored elsewhere on the clip (`clip.fade`, a `pan` entry in `clip.effects`, and
 * `clip.automation.volume` respectively). Exposing any of them as a chain effect
 * would add a control that does nothing.
 */
export const CHAINED_AUDIO_EFFECT_TYPES = [
	"eq",
	"compressor",
	"reverb",
	"delay",
	"noiseReduction",
] as const;

export type ChainedAudioEffectType =
	(typeof CHAINED_AUDIO_EFFECT_TYPES)[number];

/** Whether {@link buildAudioEffectChain} will render this effect. */
export function isChainedAudioEffect(
	type: string,
): type is ChainedAudioEffectType {
	return (CHAINED_AUDIO_EFFECT_TYPES as readonly string[]).includes(type);
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, value));
}

/**
 * Chain `effects` in order and return its ends.
 *
 * Disabled effects are skipped, and order is preserved because these don't
 * commute — compressing a signal and then EQing it does not sound like the
 * reverse.
 *
 * `impulseResponseCache` is optional and keyed by room size and damping. The
 * realtime graph passes one because a user sweeping the room-size slider would
 * otherwise regenerate seconds of noise per frame; an export renders each chain
 * once and has nothing to reuse.
 */
export function buildAudioEffectChain(
	context: BaseAudioContext,
	effects: readonly Effect[],
	impulseResponseCache?: Map<string, AudioBuffer>,
): AudioEffectChain {
	const passthrough = context.createGain();
	const chain: AudioEffectChain = {
		input: passthrough,
		output: passthrough,
		compressor: null,
		eqFilters: [],
		reverb: null,
		delay: null,
		noiseFilters: [],
	};

	let current: AudioNode = passthrough;

	for (const effect of effects) {
		if (!effect.enabled) continue;

		switch (effect.type) {
			case "compressor": {
				const compressor = createCompressorNode(context, effect);
				current.connect(compressor);
				current = compressor;
				chain.compressor = compressor;
				break;
			}
			case "eq": {
				const filters = createEQFilters(context, effect);
				if (filters.length > 0) {
					current.connect(filters[0]);
					for (let i = 1; i < filters.length; i++) {
						filters[i - 1].connect(filters[i]);
					}
					current = filters[filters.length - 1];
					chain.eqFilters.push(...filters);
				}
				break;
			}
			case "reverb": {
				const reverb = createReverbNodes(context, effect, impulseResponseCache);
				current.connect(reverb.inputGain);
				current = reverb.outputGain;
				chain.reverb = reverb;
				break;
			}
			case "delay": {
				const delay = createDelayNodes(context, effect);
				current.connect(delay.inputGain);
				current = delay.outputGain;
				chain.delay = delay;
				break;
			}
			case "noiseReduction": {
				const filters = createNoiseReductionFilters(context, effect);
				if (filters.length > 0) {
					current.connect(filters[0]);
					for (let i = 1; i < filters.length; i++) {
						filters[i - 1].connect(filters[i]);
					}
					current = filters[filters.length - 1];
					chain.noiseFilters.push(...filters);
				}
				break;
			}
			// Everything else is stored elsewhere on the clip, or has no node
			// implementation; see CHAINED_AUDIO_EFFECT_TYPES.
		}
	}

	chain.output = current;
	return chain;
}

export function createCompressorNode(
	context: BaseAudioContext,
	effect: Effect,
): DynamicsCompressorNode {
	const params = effect.params as Record<string, number>;
	const compressor = context.createDynamicsCompressor();
	compressor.threshold.value = clamp(params.threshold ?? -24, -100, 0);
	compressor.ratio.value = clamp(params.ratio ?? 4, 1, 20);
	compressor.attack.value = clamp(params.attack ?? 0.003, 0, 1);
	compressor.release.value = clamp(params.release ?? 0.25, 0, 1);
	compressor.knee.value = clamp(params.knee ?? 30, 0, 40);
	return compressor;
}

export function createEQFilters(
	context: BaseAudioContext,
	effect: Effect,
): BiquadFilterNode[] {
	const params = effect.params as {
		bands?: Array<{ type: string; frequency: number; gain: number; q: number }>;
	};
	const filters: BiquadFilterNode[] = [];

	for (const band of params.bands ?? []) {
		const filter = context.createBiquadFilter();
		filter.type = band.type as BiquadFilterType;
		filter.frequency.value = clamp(band.frequency, 20, 20000);
		filter.gain.value = clamp(band.gain, -24, 24);
		// Q of 0 is invalid and throws; the floor keeps a malformed band from
		// aborting the whole render.
		filter.Q.value = clamp(band.q, 0.1, 18);
		filters.push(filter);
	}

	return filters;
}

/**
 * Broadband noise reduction as a series of octave-band cuts.
 *
 * Deliberately not the shape `AudioEffectsEngine` uses for the same effect: that
 * one splits into nine parallel peaking filters and sums them, and a peaking
 * filter at 0 dB is unity, so the sum is roughly nine times the input — a
 * "reduction" that is really a 19 dB boost. In series the filters compose the way
 * an EQ curve does, so the only thing that happens is attenuation.
 *
 * `reduction` scales the depth of the cuts (1 = about -18 dB in the noisiest
 * band), `threshold` scales how much of it is applied, and the low bands are cut
 * hardest because that is where room rumble and hum live. Note this is a static
 * curve, not a gate: the panel's attack/release cannot apply, and a broadband cut
 * is what the preview and the export can agree on.
 */
export function createNoiseReductionFilters(
	context: BaseAudioContext,
	effect: Effect,
): BiquadFilterNode[] {
	const params = effect.params as Record<string, number>;
	const reduction = clamp(params.reduction ?? 0.5, 0, 1);
	if (reduction === 0) return [];

	// Matches the sensitivity curve the Inspector's slider was tuned against:
	// full strength from about -20 dBFS up, tapering off below it.
	const threshold = clamp(params.threshold ?? -40, -80, 0);
	const sensitivity = Math.min(1, 10 ** (threshold / 20) * 10);
	if (sensitivity === 0) return [];

	const frequencies = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
	const maxCutDb = 18;

	return frequencies.map((frequency, index) => {
		const filter = context.createBiquadFilter();
		filter.type = "peaking";
		filter.frequency.value = clamp(frequency, 20, 20000);
		// ~1 octave wide, so nine bands cover the spectrum without deep notches.
		filter.Q.value = 1.4;
		const bandWeight = 1 - (index / frequencies.length) * 0.3;
		filter.gain.value = clamp(
			-maxCutDb * reduction * sensitivity * bandWeight,
			-24,
			24,
		);
		return filter;
	});
}

export function createReverbNodes(
	context: BaseAudioContext,
	effect: Effect,
	impulseResponseCache?: Map<string, AudioBuffer>,
): ReverbNodes {
	const params = effect.params as Record<string, number>;
	const roomSize = clamp(params.roomSize ?? 0.5, 0, 1);
	const damping = clamp(params.damping ?? 0.5, 0, 1);

	const inputGain = context.createGain();
	const dryGain = context.createGain();
	const wetGain = context.createGain();
	const convolver = context.createConvolver();
	const outputGain = context.createGain();

	dryGain.gain.value = clamp(params.dryLevel ?? 0.7, 0, 1);
	wetGain.gain.value = clamp(params.wetLevel ?? 0.5, 0, 1);
	convolver.buffer = getImpulseResponse(
		context,
		roomSize,
		damping,
		impulseResponseCache,
	);

	inputGain.connect(dryGain);
	dryGain.connect(outputGain);
	inputGain.connect(convolver);
	convolver.connect(wetGain);
	wetGain.connect(outputGain);

	return { inputGain, dryGain, wetGain, convolver, outputGain };
}

export function createDelayNodes(
	context: BaseAudioContext,
	effect: Effect,
): DelayNodes {
	const params = effect.params as Record<string, number>;
	const wetLevel = clamp(params.wetLevel ?? 0.5, 0, 1);

	const inputGain = context.createGain();
	// 2s is the node's maximum delay, and also the parameter's documented ceiling.
	const delayNode = context.createDelay(2);
	const feedbackGain = context.createGain();
	const wetGain = context.createGain();
	const dryGain = context.createGain();
	const outputGain = context.createGain();

	delayNode.delayTime.value = clamp(params.time ?? 0.5, 0, 2);
	// Held below 1 so the feedback loop decays; at or above 1 it grows without
	// bound and the render clips into noise.
	feedbackGain.gain.value = clamp(params.feedback ?? 0.3, 0, 0.95);
	wetGain.gain.value = wetLevel;
	dryGain.gain.value = 1 - wetLevel;

	inputGain.connect(dryGain);
	dryGain.connect(outputGain);
	inputGain.connect(delayNode);
	delayNode.connect(feedbackGain);
	feedbackGain.connect(delayNode);
	delayNode.connect(wetGain);
	wetGain.connect(outputGain);

	return { inputGain, delayNode, feedbackGain, wetGain, dryGain, outputGain };
}

/**
 * A synthetic impulse response for the convolution reverb.
 *
 * Exponentially decaying noise rather than a sampled room: it needs no asset to
 * ship or fetch, and it's what the preview has always used, so keeping it means
 * the export sounds like what the user auditioned.
 */
export function getImpulseResponse(
	context: BaseAudioContext,
	roomSize: number,
	damping: number,
	cache?: Map<string, AudioBuffer>,
): AudioBuffer {
	const key = `${roomSize.toFixed(2)}_${damping.toFixed(2)}`;
	const cached = cache?.get(key);
	if (cached) return cached;

	const sampleRate = context.sampleRate;
	const duration = 0.5 + roomSize * 3.5;
	const length = Math.floor(sampleRate * duration);
	const channels = 2;

	const impulse = context.createBuffer(channels, length, sampleRate);
	for (let channel = 0; channel < channels; channel++) {
		const data = impulse.getChannelData(channel);
		for (let i = 0; i < length; i++) {
			const t = i / sampleRate;
			const decay = Math.exp((-3 * t) / duration);
			const noise = (Math.random() * 2 - 1) * decay;
			const dampingFactor = 1 - (damping * t) / duration;
			data[i] = noise * dampingFactor;
		}
	}

	cache?.set(key, impulse);
	return impulse;
}
