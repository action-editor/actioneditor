/**
 * The clip DSP chain, and the fact that both render paths run it.
 *
 * EQ, compression, reverb and delay were implemented twice: `RealtimeAudioGraph`
 * built a correct chain for the preview, and the offline export had its own node
 * factory with no reverb case and a "delay" that was a bare `DelayNode` — no
 * feedback, no wet/dry mix, so it moved the signal later instead of echoing it.
 * Worse, `createClipRenderInfo` never copied `clip.audioEffects` at all, so every
 * one of these was audible while editing and simply absent from the rendered file.
 *
 * The graph is built from Web Audio nodes, which Node doesn't have, so the wiring
 * is asserted against a recording fake context. That's enough to pin the two
 * things that were actually wrong: the shape of the graph, and which of the two
 * paths reads which field.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	buildAudioEffectChain,
	CHAINED_AUDIO_EFFECT_TYPES,
	isChainedAudioEffect,
} from "../packages/actioneditor-core/src/audio/audio-effect-chain";
import type { Effect } from "../packages/actioneditor-core/src/types/timeline";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

// ── a fake BaseAudioContext that records the graph ───────────────────────────

interface FakeNode {
	kind: string;
	id: number;
	outputs: FakeNode[];
	params: Record<string, number>;
	buffer?: unknown;
	type?: string;
}

function makeContext() {
	let nextId = 0;
	const created: FakeNode[] = [];

	const node = (
		kind: string,
		params: Record<string, number> = {},
	): FakeNode => {
		const n: FakeNode = { kind, id: nextId++, outputs: [], params };
		created.push(n);
		return n;
	};

	// AudioParams are objects with a `.value`; the fake mirrors that so the
	// production code assigning `gain.gain.value = x` works unchanged.
	const withParams = (n: FakeNode, names: string[]) => {
		for (const name of names) {
			Object.defineProperty(n, name, {
				value: {
					get value() {
						return n.params[name];
					},
					set value(v: number) {
						n.params[name] = v;
					},
				},
				enumerable: false,
			});
		}
		return n;
	};

	const connect = function (this: FakeNode, target: FakeNode) {
		this.outputs.push(target);
		return target;
	};

	const build = (kind: string, paramNames: string[]) => {
		const n = withParams(node(kind), paramNames);
		(n as unknown as { connect: typeof connect }).connect = connect;
		return n;
	};

	const context = {
		sampleRate: 48000,
		createGain: () => build("gain", ["gain"]),
		createStereoPanner: () => build("panner", ["pan"]),
		createDynamicsCompressor: () =>
			build("compressor", ["threshold", "ratio", "attack", "release", "knee"]),
		createBiquadFilter: () => build("filter", ["frequency", "gain", "Q"]),
		createDelay: (max: number) => {
			const n = build("delay", ["delayTime"]);
			n.params.maxDelay = max;
			return n;
		},
		createConvolver: () => build("convolver", []),
		createBuffer: (channels: number, length: number, sampleRate: number) => ({
			numberOfChannels: channels,
			length,
			sampleRate,
			duration: length / sampleRate,
			getChannelData: () => new Float32Array(length),
		}),
		created,
	};

	return context as unknown as BaseAudioContext & { created: FakeNode[] };
}

const fx = (
	type: string,
	params: Record<string, unknown> = {},
	enabled = true,
): Effect => ({ id: `${type}-1`, type, params, enabled }) as unknown as Effect;

/** Every node reachable from `start` by following connections. */
function reachable(start: FakeNode): FakeNode[] {
	const seen = new Set<FakeNode>();
	const stack = [start];
	while (stack.length > 0) {
		const n = stack.pop()!;
		if (seen.has(n)) continue;
		seen.add(n);
		stack.push(...n.outputs);
	}
	return [...seen];
}

// ── an empty chain is a usable pass-through ──────────────────────────────────

{
	// Callers connect source -> input and output -> destination unconditionally, so
	// "no effects" has to be a working chain rather than a null they must handle.
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, []);
	assert.equal(
		chain.input,
		chain.output,
		"an empty chain's ends are the same node",
	);
	assert.equal(chain.compressor, null);
	assert.deepEqual(chain.eqFilters, []);
	assert.equal(chain.reverb, null);
	assert.equal(chain.delay, null);
}

{
	// A disabled effect must not be built — the preview hides it, so the render has
	// to as well, which was the whole point of the `enabled` flag.
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("compressor", { ratio: 8 }, false),
	]);
	assert.equal(chain.compressor, null, "a disabled effect is skipped");
	assert.equal(chain.input, chain.output, "and leaves a pass-through behind");
}

// ── compressor ───────────────────────────────────────────────────────────────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("compressor", {
			threshold: -18,
			ratio: 6,
			attack: 0.01,
			release: 0.4,
			knee: 12,
		}),
	]);
	const comp = chain.compressor as unknown as FakeNode;
	assert.ok(comp, "the compressor node is returned for live retuning");
	assert.equal(comp.params.threshold, -18);
	assert.equal(comp.params.ratio, 6);
	assert.equal(comp.params.knee, 12);
	assert.equal(chain.output, chain.compressor, "it is the chain's tail");

	// Out-of-range values throw on a real AudioParam and would abort the render.
	const clamped = buildAudioEffectChain(makeContext(), [
		fx("compressor", { ratio: 999, threshold: 50, attack: -1 }),
	]).compressor as unknown as FakeNode;
	assert.equal(clamped.params.ratio, 20, "ratio clamps to the node's ceiling");
	assert.equal(clamped.params.threshold, 0, "threshold clamps to 0 dB");
	assert.equal(clamped.params.attack, 0, "attack cannot be negative");
}

// ── EQ ───────────────────────────────────────────────────────────────────────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("eq", {
			bands: [
				{ type: "lowshelf", frequency: 100, gain: 3, q: 0.7 },
				{ type: "peaking", frequency: 2500, gain: -4, q: 1.2 },
				{ type: "highshelf", frequency: 8000, gain: 2, q: 0.7 },
			],
		}),
	]);
	assert.equal(chain.eqFilters.length, 3, "one filter per band");

	// Bands must run in series; in parallel they'd sum into a very different curve.
	const filters = chain.eqFilters as unknown as FakeNode[];
	assert.ok(filters[0].outputs.includes(filters[1]), "band 1 feeds band 2");
	assert.ok(filters[1].outputs.includes(filters[2]), "band 2 feeds band 3");
	assert.equal(
		chain.output,
		chain.eqFilters[2],
		"the last band is the chain's tail",
	);

	const clamped = buildAudioEffectChain(makeContext(), [
		// A Q of 0 throws on a real BiquadFilterNode, taking the render with it.
		fx("eq", {
			bands: [{ type: "peaking", frequency: 99999, gain: 99, q: 0 }],
		}),
	]).eqFilters as unknown as FakeNode[];
	assert.equal(
		clamped[0].params.frequency,
		20000,
		"frequency clamps to Nyquist-ish",
	);
	assert.equal(clamped[0].params.gain, 24, "gain clamps to +-24 dB");
	assert.equal(clamped[0].params.Q, 0.1, "Q is held above zero");

	// An EQ with no bands is a no-op, not a broken chain.
	const empty = buildAudioEffectChain(makeContext(), [fx("eq", { bands: [] })]);
	assert.equal(
		empty.input,
		empty.output,
		"a bandless EQ leaves the chain intact",
	);
}

// ── reverb: wet and dry are mixed, not swapped ───────────────────────────────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("reverb", { roomSize: 0.8, damping: 0.3, wetLevel: 0.4, dryLevel: 0.9 }),
	]);
	const reverb = chain.reverb!;
	const input = reverb.inputGain as unknown as FakeNode;
	const dry = reverb.dryGain as unknown as FakeNode;
	const wet = reverb.wetGain as unknown as FakeNode;
	const conv = reverb.convolver as unknown as FakeNode;
	const out = reverb.outputGain as unknown as FakeNode;

	assert.equal(dry.params.gain, 0.9, "dry level is set");
	assert.equal(wet.params.gain, 0.4, "wet level is set");

	// Both legs must exist. With only the wet leg the signal is all tail and no
	// source, which is what a missing dry path sounds like.
	assert.ok(input.outputs.includes(dry), "the input splits to the dry leg");
	assert.ok(input.outputs.includes(conv), "and to the convolver");
	assert.ok(dry.outputs.includes(out), "dry rejoins at the output");
	assert.ok(
		conv.outputs.includes(wet) && wet.outputs.includes(out),
		"wet rejoins too",
	);

	assert.ok(conv.buffer, "the convolver gets an impulse response");
	const ir = conv.buffer as { duration: number };
	// Duration is 0.5 + roomSize * 3.5, so a large room has a long tail.
	assert.ok(
		ir.duration > 3,
		`a roomSize of 0.8 gives a long tail (got ${ir.duration}s)`,
	);

	const small = buildAudioEffectChain(makeContext(), [
		fx("reverb", { roomSize: 0 }),
	]).reverb!.convolver as unknown as FakeNode;
	assert.ok(
		(small.buffer as { duration: number }).duration < 1,
		"a roomSize of 0 gives a short one",
	);
}

{
	// The cache exists so a slider drag doesn't regenerate seconds of noise per
	// frame; identical settings have to hit it.
	const cache = new Map<string, AudioBuffer>();
	const ctx = makeContext();
	buildAudioEffectChain(
		ctx,
		[fx("reverb", { roomSize: 0.5, damping: 0.5 })],
		cache,
	);
	assert.equal(cache.size, 1, "the impulse response is cached");
	const first = cache.get("0.50_0.50");

	buildAudioEffectChain(
		ctx,
		[fx("reverb", { roomSize: 0.5, damping: 0.5 })],
		cache,
	);
	assert.equal(cache.size, 1, "the same settings reuse it");
	assert.equal(cache.get("0.50_0.50"), first, "and get the identical buffer");

	buildAudioEffectChain(
		ctx,
		[fx("reverb", { roomSize: 0.9, damping: 0.5 })],
		cache,
	);
	assert.equal(cache.size, 2, "different settings get their own entry");
}

// ── delay: this is the one the export got wrong ──────────────────────────────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("delay", { time: 0.25, feedback: 0.5, wetLevel: 0.35 }),
	]);
	const delay = chain.delay!;
	const input = delay.inputGain as unknown as FakeNode;
	const node = delay.delayNode as unknown as FakeNode;
	const feedback = delay.feedbackGain as unknown as FakeNode;
	const wet = delay.wetGain as unknown as FakeNode;
	const dry = delay.dryGain as unknown as FakeNode;
	const out = delay.outputGain as unknown as FakeNode;

	assert.equal(node.params.delayTime, 0.25);
	assert.equal(feedback.params.gain, 0.5, "feedback is what makes it repeat");
	assert.equal(wet.params.gain, 0.35);
	assert.equal(dry.params.gain, 0.65, "dry is the wet level's complement");

	// The dry leg is the difference between an echo and the whole signal simply
	// arriving late, which is what the export's bare DelayNode did.
	assert.ok(
		input.outputs.includes(dry) && dry.outputs.includes(out),
		"dry passes through",
	);
	assert.ok(
		input.outputs.includes(node),
		"the input also feeds the delay line",
	);
	assert.ok(
		node.outputs.includes(feedback),
		"the delay feeds the feedback gain",
	);
	assert.ok(
		feedback.outputs.includes(node),
		"which loops back — this is the repeat",
	);
	assert.ok(
		node.outputs.includes(wet) && wet.outputs.includes(out),
		"and taps to the output",
	);

	const clamped = buildAudioEffectChain(makeContext(), [
		fx("delay", { time: 99, feedback: 1.5 }),
	]).delay!;
	assert.equal(
		(clamped.delayNode as unknown as FakeNode).params.delayTime,
		2,
		"time clamps to 2s",
	);
	assert.equal(
		(clamped.feedbackGain as unknown as FakeNode).params.gain,
		0.95,
		"feedback is held below 1, or the loop grows without bound and clips to noise",
	);
}

// ── order is preserved, because these don't commute ──────────────────────────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("compressor", { ratio: 4 }),
		fx("eq", { bands: [{ type: "peaking", frequency: 1000, gain: 3, q: 1 }] }),
		fx("delay", { time: 0.2 }),
	]);

	const comp = chain.compressor as unknown as FakeNode;
	const filter = chain.eqFilters[0] as unknown as FakeNode;
	const delayIn = chain.delay!.inputGain as unknown as FakeNode;

	assert.ok(
		comp.outputs.includes(filter),
		"the compressor feeds the EQ, in the order given",
	);
	assert.ok(filter.outputs.includes(delayIn), "the EQ feeds the delay");
	assert.equal(
		chain.output,
		chain.delay!.outputGain,
		"the last effect is the tail",
	);

	// Reversing the list has to produce a genuinely different graph, or order isn't
	// being honoured at all.
	const reversed = buildAudioEffectChain(makeContext(), [
		fx("delay", { time: 0.2 }),
		fx("eq", { bands: [{ type: "peaking", frequency: 1000, gain: 3, q: 1 }] }),
		fx("compressor", { ratio: 4 }),
	]);
	assert.equal(
		reversed.output,
		reversed.compressor,
		"reversed, the compressor is last",
	);

	// Input to output must be one connected run; a break means silence downstream.
	const nodes = reachable(chain.input as unknown as FakeNode);
	assert.ok(
		nodes.includes(chain.output as unknown as FakeNode),
		"the output is reachable from the input",
	);
}

// ── which types are advertised ───────────────────────────────────────────────

{
	// The AudioEffectType union is wider than what this builder renders: gain
	// lives only in the offline buffer processor, and fadeIn/fadeOut/pan/ducking
	// are names for state stored elsewhere on the clip. Advertising any of them
	// here would add a control that does nothing.
	assert.deepEqual(
		[...CHAINED_AUDIO_EFFECT_TYPES],
		["eq", "compressor", "reverb", "delay", "noiseReduction"],
	);
	for (const type of CHAINED_AUDIO_EFFECT_TYPES) {
		assert.ok(isChainedAudioEffect(type), `${type} is chained`);
		const chain = buildAudioEffectChain(makeContext(), [
			fx(type, {
				bands: [{ type: "peaking", frequency: 1000, gain: 3, q: 1 }],
			}),
		]);
		assert.notEqual(
			chain.input,
			chain.output,
			`${type} actually inserts a node rather than being silently ignored`,
		);
	}
	for (const type of ["gain", "pan", "fadeIn", "fadeOut", "ducking"]) {
		assert.equal(
			isChainedAudioEffect(type),
			false,
			`${type} is not advertised as chained`,
		);
	}
}

// ── noise reduction: attenuation in series, not nine summed unity paths ───────

{
	const ctx = makeContext();
	const chain = buildAudioEffectChain(ctx, [
		fx("noiseReduction", { threshold: -10, reduction: 1 }),
	]);
	const filters = chain.noiseFilters as unknown as FakeNode[];
	assert.equal(filters.length, 9, "one filter per octave band");

	// Every band cuts. The engine's own version of this effect splits into
	// parallel peaking filters and sums them, and a peaking filter at 0 dB is
	// unity — so that graph multiplies the signal by about nine instead of
	// reducing it. Series composition is what makes it a reduction.
	for (const filter of filters) {
		assert.ok(
			filter.params.gain < 0,
			`band at ${filter.params.frequency}Hz attenuates (got ${filter.params.gain} dB)`,
		);
		assert.ok(filter.params.gain >= -24, "and stays inside the node's range");
	}
	for (let i = 1; i < filters.length; i++) {
		assert.ok(
			filters[i - 1].outputs.includes(filters[i]),
			`band ${i - 1} feeds band ${i} rather than fanning out in parallel`,
		);
	}
	assert.equal(
		chain.output,
		filters[filters.length - 1],
		"the last band is the tail",
	);

	// Low bands are cut hardest, which is where rumble and hum live.
	assert.ok(
		filters[0].params.gain < filters[filters.length - 1].params.gain,
		"the low band is cut harder than the top one",
	);

	// A gentler setting has to be audibly gentler, or the slider does nothing.
	const gentle = buildAudioEffectChain(makeContext(), [
		fx("noiseReduction", { threshold: -10, reduction: 0.2 }),
	]).noiseFilters as unknown as FakeNode[];
	assert.ok(
		gentle[0].params.gain > filters[0].params.gain,
		"a lower reduction cuts less",
	);

	// Zero reduction is a no-op rather than a chain of unity filters.
	const off = buildAudioEffectChain(makeContext(), [
		fx("noiseReduction", { reduction: 0 }),
	]);
	assert.deepEqual(off.noiseFilters, [], "reduction 0 builds nothing");
	assert.equal(off.input, off.output, "and leaves a pass-through");
}

// ── both render paths run this builder ───────────────────────────────────────

{
	const engine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/audio/audio-engine.ts"),
		"utf8",
	);
	const realtime = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/audio/realtime-audio-graph.ts"),
		"utf8",
	);

	// The export path is the one that was silently dropping the whole chain.
	assert.ok(
		/audioEffects: clip\.audioEffects/.test(engine),
		"createClipRenderInfo carries clip.audioEffects into the export",
	);
	assert.ok(
		/buildAudioEffectChain\(context, clipInfo\.audioEffects/.test(engine),
		"the export builds a chain from them",
	);
	assert.ok(
		realtime.includes("buildAudioEffectChain("),
		"the preview uses the same builder rather than its own copy",
	);

	// The duplicate factory is what disagreed with the preview; it should be gone.
	assert.ok(
		!/private createEffectNode\(/.test(engine),
		"audio-engine no longer carries its own node factory",
	);
	assert.ok(
		!/private createReverbNodes\(|private createDelayNodes\(/.test(realtime),
		"realtime-audio-graph no longer carries its own either",
	);

	// A delay or reverb tail runs past the source, so a one-off bake has to make
	// room for it rather than cutting the decay off mid-air.
	assert.ok(
		/effectTailSeconds\(effect\)/.test(engine),
		"applyEffect lengthens its render for the tail",
	);
}

{
	// The preview had the mirror-image bug: it pushed a clip's chain onto the
	// TRACK, so one clip's EQ was applied to every clip sharing the track, and the
	// track's node graph was torn down and rebuilt mid-playback for each clip whose
	// chain differed.
	const realtime = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/audio/realtime-audio-graph.ts"),
		"utf8",
	);
	const scheduleStart = realtime.indexOf(
		"scheduleClip(schedule: AudioClipSchedule)",
	);
	assert.ok(scheduleStart > 0, "scheduleClip exists");
	const scheduleBody = realtime.slice(
		scheduleStart,
		realtime.indexOf("private scheduleClipAutomation", scheduleStart),
	);

	assert.ok(
		/buildAudioEffectChain\(\s*this\.audioContext,\s*schedule\.effects/.test(
			scheduleBody,
		),
		"the clip scheduler builds a per-clip chain",
	);
	assert.ok(
		!scheduleBody.includes("updateTrackEffects("),
		"and no longer pushes the clip's chain onto the track",
	);
	assert.ok(
		/effects: \[\]/.test(scheduleBody),
		"an implicitly created track starts with an empty chain of its own",
	);

	// schedule.pan reached this method and was then dropped, so a panned clip was
	// centred in the preview and off-centre in the exported file.
	assert.ok(
		/createStereoPanner\(\)/.test(scheduleBody) &&
			/schedule\.pan/.test(scheduleBody),
		"the clip's pan is applied in the preview too",
	);

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.ok(
		!preview.includes("updateTrackEffects("),
		"Preview no longer routes clip effects through the track chain",
	);
	assert.ok(
		/effects: enabledEffects/.test(preview),
		"Preview still puts the clip's chain on the schedule",
	);
}

{
	// Types the clip carries must reach the export. The pan-in-clip.effects and
	// fade-in-clip.fade quirks are load-bearing and easy to lose in a refactor.
	const types = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/audio/types.ts"),
		"utf8",
	);
	assert.ok(
		/readonly audioEffects\?: readonly Effect\[\]/.test(types),
		"AudioClipRenderInfo declares the DSP chain",
	);
	for (const field of [
		"volumeAutomation",
		"fadeIn",
		"fadeOut",
		"pan",
		"volume",
	]) {
		assert.ok(
			types.includes(field),
			`AudioClipRenderInfo still carries ${field}`,
		);
	}
}

console.log("audio-effect-chain: all assertions passed");
