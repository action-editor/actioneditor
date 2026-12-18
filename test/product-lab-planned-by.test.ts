import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { heuristicProductPlan, parseProductPlan, type ProductLabIntake } from "../lib/product-lab";
import { cloudPlannedBy, modelLabelFor, parsePlannedBy, plannedBy, providerLabel } from "../lib/product-lab/planned-by";

const intake: ProductLabIntake = {
	niche: "New",
	problem: "starting something new",
	audience: "beginners",
	priceUsd: 17,
	productType: "planner",
};

// Model names read the way people know them.
assert.equal(modelLabelFor("claude-opus-5-5"), "Claude Opus 5.5");
assert.equal(modelLabelFor("claude-haiku-5-5-20261001"), "Claude Haiku 5.5");
assert.equal(modelLabelFor("gpt-unknown"), "gpt-unknown");
assert.equal(providerLabel("anthropic"), "Claude");

// The starter outline says no model wrote it.
const outline = heuristicProductPlan(intake);
assert.equal(outline.plannedBy?.where, "outline");

// The record survives a save and a load (parseProductPlan runs on both).
const own = { ...outline, heuristic: false, plannedBy: plannedBy("own_key", { model: "claude-opus-5-5", provider: "anthropic" }) };
const back = parseProductPlan(JSON.parse(JSON.stringify(own)));
assert.equal(back?.plannedBy?.where, "own_key");
assert.equal(back?.plannedBy?.modelLabel, "Claude Opus 5.5");
assert.equal(back?.plannedBy?.provider, "anthropic");

// Cloud planner names its model.
assert.equal(cloudPlannedBy().modelLabel, "Qwen 3.5 9B");

// Junk is dropped, and an old plan without a record stays without one.
assert.equal(parsePlannedBy({ where: "someone" }), undefined);
assert.equal(parsePlannedBy("opus"), undefined);
const { plannedBy: _drop, ...old } = own;
assert.equal(parseProductPlan(old)?.plannedBy, undefined);

// Every language has the five notes.
for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
	const raw = JSON.parse(readFileSync(join(process.cwd(), `lib/i18n/messages/${lang}/editorPanelsB.json`), "utf8"));
	const panel = raw.editorPanelsB?.productLabPanel ?? raw.productLabPanel;
	for (const k of ["own_key", "tab", "cloud", "outline", "agent"]) {
		assert.ok(panel?.plannedBy?.[k], `${lang} plannedBy.${k}`);
	}
	assert.ok(panel.plannedBy.own_key.includes("{model}") && panel.plannedBy.own_key.includes("{provider}"), lang);
}

console.log("product-lab-planned-by: ok");
