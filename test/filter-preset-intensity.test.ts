import assert from "node:assert/strict";
import {
  FILTER_PRESETS,
  FILTER_PRESET_ID_PARAM,
  buildFilterPresetEffects,
  getFilterPresetEffectIds,
  matchFilterPreset,
  scaleFilterEffectParams,
  type FilterPreset,
} from "../packages/actioneditor-core/src/video/filter-presets";

type StackEntry = { id: string; type: string; params: Record<string, unknown> };

/**
 * Stands in for the effects bridge, which mints an id per effect and merges its
 * own defaults under the params it is handed — so a stack always carries keys
 * the preset never mentioned.
 */
function addToStack(
  stack: StackEntry[],
  effects: { type: string; params: Record<string, unknown> }[],
): StackEntry[] {
  effects.forEach((effect, index) => {
    stack.push({
      id: `effect-${stack.length}-${index}`,
      type: effect.type,
      params: { unrelatedDefault: 42, ...effect.params },
    });
  });
  return stack;
}

function presetStack(preset: FilterPreset, intensity = 1): StackEntry[] {
  return addToStack([], buildFilterPresetEffects(preset, intensity));
}

const noir = FILTER_PRESETS.find((p) => p.id === "cinematic-noir")!;
const vibrant = FILTER_PRESETS.find((p) => p.id === "color-vibrant")!;

// Intensity updates pair a stack entry to its preset effect by type, so a
// preset must never list the same effect twice.
for (const preset of FILTER_PRESETS) {
  const types = preset.effects.map((effect) => effect.type);
  assert.equal(
    new Set(types).size,
    types.length,
    `${preset.id} repeats an effect type`,
  );
}

// A freshly applied preset reads back as itself, at whatever strength.
for (const preset of FILTER_PRESETS) {
  for (const intensity of [1, 0.5, 0]) {
    const applied = matchFilterPreset(presetStack(preset, intensity));
    assert.ok(applied, `${preset.id} should match at ${intensity}`);
    assert.equal(applied.preset.id, preset.id);
    assert.equal(applied.intensity, intensity);
    assert.equal(applied.effectIds.length, preset.effects.length);
  }
}

// Zero intensity means every strength parameter sits at its no-op value.
const off = buildFilterPresetEffects(noir, 0);
assert.equal(off.find((e) => e.type === "contrast")!.params.value, 1);
assert.equal(off.find((e) => e.type === "saturation")!.params.value, 1);
assert.equal(off.find((e) => e.type === "brightness")!.params.value, 0);
assert.equal(off.find((e) => e.type === "vignette")!.params.amount, 0);
// Shape parameters are not strength and keep their authored value.
assert.equal(off.find((e) => e.type === "vignette")!.params.feather, 0.6);
assert.equal(off.find((e) => e.type === "grain")!.params.size, 1.5);

// Half intensity interpolates from the neutral value, not from zero.
const half = scaleFilterEffectParams(
  { type: "contrast", params: { value: 1.4 } },
  0.5,
);
assert.ok(Math.abs((half.value as number) - 1.2) < 1e-9);

// Hand-added effects sit alongside a preset without either one claiming the other.
const manualFirst = addToStack(
  [{ id: "manual-1", type: "sharpen", params: { amount: 0.4 } }],
  buildFilterPresetEffects(noir),
);
const withManual = matchFilterPreset(manualFirst);
assert.ok(withManual);
assert.equal(withManual.preset.id, noir.id);
assert.equal(withManual.effectIds.length, noir.effects.length);
assert.ok(!withManual.effectIds.includes("manual-1"));
assert.ok(!getFilterPresetEffectIds(manualFirst).includes("manual-1"));
assert.equal(
  getFilterPresetEffectIds(manualFirst).length,
  noir.effects.length,
  "removing a preset must leave the hand-added effect behind",
);

// Swapping presets replaces only the outgoing one, so the manual effect and the
// incoming preset are what remain.
const swapped = addToStack(
  manualFirst.filter((e) => !getFilterPresetEffectIds(manualFirst).includes(e.id)),
  buildFilterPresetEffects(vibrant),
);
const afterSwap = matchFilterPreset(swapped);
assert.ok(afterSwap);
assert.equal(afterSwap.preset.id, vibrant.id);
assert.equal(swapped.length, 1 + vibrant.effects.length);
assert.ok(swapped.some((e) => e.id === "manual-1"));

// Reordering the stack must not mis-target the per-effect intensity update.
const shuffled = [...presetStack(noir)].reverse();
const afterReorder = matchFilterPreset(shuffled);
assert.ok(afterReorder);
assert.deepEqual(
  afterReorder.effectIds.map(
    (id) => shuffled.find((e) => e.id === id)!.type,
  ),
  noir.effects.map((effect) => effect.type),
);

// Stacks that belong to no preset.
assert.equal(matchFilterPreset([]), null);
assert.equal(
  matchFilterPreset([{ id: "m", type: "contrast", params: { value: 1.4 } }]),
  null,
  "an untagged effect is the user's, not a preset's",
);

const twoPresets = addToStack(
  presetStack(noir),
  buildFilterPresetEffects(vibrant),
);
assert.equal(matchFilterPreset(twoPresets), null);

const unknownPreset = presetStack(noir).map((entry) => ({
  ...entry,
  params: { ...entry.params, [FILTER_PRESET_ID_PARAM]: "retired-preset" },
}));
assert.equal(matchFilterPreset(unknownPreset), null);
assert.equal(
  getFilterPresetEffectIds(unknownPreset).length,
  noir.effects.length,
  "a preset we no longer ship is still preset-owned and can be cleared",
);

// One of the preset's effects deleted by hand: no longer the preset, but the
// remnants are still preset-owned so re-applying cleans them up.
const partial = presetStack(noir).slice(1);
assert.equal(matchFilterPreset(partial), null);
assert.equal(getFilterPresetEffectIds(partial).length, noir.effects.length - 1);

console.log("filter preset tagging: all assertions passed");
