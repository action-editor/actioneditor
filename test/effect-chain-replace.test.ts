/**
 * editor_set_effects on a clip whose chain came from the saved template saved
 * the old entries followed by the new ones. The replace removed what the effects
 * bridge listed, and nothing loads a saved chain into the bridge, so it removed
 * nothing while addVideoEffect appended to clip.effects.
 *
 * This replays the store's semantics (removeVideoEffect needs the bridge to
 * hold the id; addVideoEffect appends to clip.effects) around the real
 * adoptClipEffectChain.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { adoptClipEffectChain, type EffectLike } from "../packages/actioneditor-editor/services/effect-chain-adopt";

class FakeBridge {
	chains = new Map<string, EffectLike[]>();
	getEffects(clipId: string) {
		return this.chains.get(clipId) ?? [];
	}
	replaceEffects(clipId: string, effects: readonly EffectLike[]) {
		this.chains.set(clipId, effects.map((e) => ({ ...e })));
	}
	remove(clipId: string, id: string): boolean {
		const chain = this.getEffects(clipId);
		if (!chain.some((e) => e.id === id)) return false;
		this.chains.set(clipId, chain.filter((e) => e.id !== id));
		return true;
	}
}

let n = 0;
/** editorSetEffects' replace path against the store's add/remove semantics. */
function setEffects(bridge: FakeBridge, clip: { id: string; effects: EffectLike[] }, types: string[], adopt: boolean) {
	if (adopt) adoptClipEffectChain(bridge, clip.id, clip.effects);
	for (const existing of [...bridge.getEffects(clip.id)]) {
		if (bridge.remove(clip.id, existing.id)) clip.effects = clip.effects.filter((e) => e.id !== existing.id);
	}
	for (const type of types) {
		const e = { id: `fx-${++n}`, type, enabled: true, params: {} };
		bridge.chains.set(clip.id, [...bridge.getEffects(clip.id), e]);
		clip.effects = [...clip.effects, e];
	}
}

const loaded = () => ({
	id: "clip-b",
	effects: [
		{ id: "saved-1", type: "blur", enabled: true, params: { radius: 8 } },
		{ id: "saved-2", type: "vignette", enabled: true, params: {} },
	],
});

test("without adopting, the saved chain survives a replace (the bug)", () => {
	const clip = loaded();
	setEffects(new FakeBridge(), clip, ["sharpen"], false);
	assert.deepEqual(clip.effects.map((e) => e.type), ["blur", "vignette", "sharpen"]);
});

test("adopting the clip's chain first makes set_effects replace it", () => {
	const clip = loaded();
	const bridge = new FakeBridge();
	setEffects(bridge, clip, ["sharpen"], true);
	assert.deepEqual(clip.effects.map((e) => e.type), ["sharpen"]);
	assert.deepEqual(bridge.getEffects(clip.id).map((e) => e.type), ["sharpen"]);
	// A retry with the same chain is idempotent.
	setEffects(bridge, clip, ["sharpen"], true);
	assert.deepEqual(clip.effects.map((e) => e.type), ["sharpen"]);
});

test("a bridge already in step with the clip is left alone", () => {
	const bridge = new FakeBridge();
	const clip = loaded();
	bridge.replaceEffects(clip.id, clip.effects);
	let replaced = 0;
	const spy = { getEffects: (id: string) => bridge.getEffects(id), replaceEffects: () => void replaced++ };
	assert.equal(adoptClipEffectChain(spy, clip.id, clip.effects), false);
	assert.equal(replaced, 0);
});

test("a bridge chain in a different order is replaced by the clip's", () => {
	const bridge = new FakeBridge();
	const clip = loaded();
	bridge.replaceEffects(clip.id, [...clip.effects].reverse());
	assert.equal(adoptClipEffectChain(bridge, clip.id, clip.effects), true);
	assert.deepEqual(bridge.getEffects(clip.id).map((e) => e.id), ["saved-1", "saved-2"]);
});
