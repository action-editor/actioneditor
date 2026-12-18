import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	PRODUCT_TYPES,
	PRODUCT_LAB_MAX_TOKENS,
	ensureCatalogAssets,
	extractJsonObject,
	heuristicProductPlan,
	parseProductPlan,
	pickProductType,
	TYPE_CATALOG,
	type ProductLabIntake,
} from "../lib/product-lab";
import { QWEN9_CHAT_MAX_TOKENS } from "../lib/fleet/qwen9-chat";

const baseIntake: ProductLabIntake = {
	niche: "clipping coaches",
	problem: "new clippers freeze on their first 10 posts",
	audience: "new clippers",
	priceUsd: 17,
	productType: "auto",
};

{
	assert.equal(pickProductType({ ...baseIntake, productType: "journal" }), "journal");
	assert.equal(
		pickProductType({
			niche: "habits",
			problem: "track a streak",
			audience: "beginners",
			priceUsd: 7,
			productType: "auto",
		}),
		"tracker",
	);
}

for (const type of PRODUCT_TYPES) {
	const plan = heuristicProductPlan({ ...baseIntake, productType: type });
	assert.equal(plan.productType, type);
	assert.ok(plan.heuristic);
	assert.ok(plan.name);
	assert.ok(plan.promise);
	assert.ok(plan.assets.length >= TYPE_CATALOG[type].slots.length, type);
	assert.ok(plan.assets.some((a) => a.kind === "images" && /cover/i.test(a.title)), `${type} cover`);
	assert.ok(plan.assets.some((a) => a.role === "core"), type);
	assert.equal(
		plan.offerStack.totalValueUsd,
		plan.assets.reduce((s, a) => s + a.valueUsd, 0),
	);
	const parsed = parseProductPlan(plan);
	assert.ok(parsed, `roundtrip ${type}`);
	assert.equal(parsed?.productType, type);
}

{
	assert.equal(parseProductPlan(null), null);
	assert.equal(parseProductPlan({ productType: "checklist" }), null);
	assert.equal(extractJsonObject("sorry"), null);
	const obj = extractJsonObject('Here\n{"productType":"checklist","name":"A","promise":"B","assets":[]}\n');
	assert.ok(obj && typeof obj === "object");
}

{
	const thin = parseProductPlan({
		productType: "checklist",
		name: "Thin",
		promise: "Do the thing",
		priceUsd: 7,
		assets: [
			{
				id: "item_1",
				role: "core",
				kind: "pdf",
				source: "generated",
				title: "Thin checklist",
				brief: "Steps",
				valueUsd: 27,
				status: "draft",
				sortOrder: 0,
			},
		],
	});
	assert.ok(thin);
	const filled = ensureCatalogAssets(thin!, { ...baseIntake, productType: "checklist" });
	assert.ok(filled.assets.length >= TYPE_CATALOG.checklist.slots.length);
}

{
	const mini = heuristicProductPlan({ ...baseIntake, productType: "mini_membership" });
	assert.ok(mini.assets.some((a) => /30-day|how to run/i.test(a.title) || /how to run/i.test(a.brief)));
	assert.ok(mini.outline.length >= 4);
}

{
	assert.equal(PRODUCT_LAB_MAX_TOKENS, 4096);
	assert.equal(QWEN9_CHAT_MAX_TOKENS, 1024);
	const complete = readFileSync(
		join(process.cwd(), "lib/product-lab/complete.ts"),
		"utf8",
	);
	assert.match(complete, /pickQwen9ChromeBox/);
	assert.match(complete, /completeChromeQwen9/);
	assert.doesNotMatch(complete, /completeMachineLlm/);
	assert.doesNotMatch(complete, /pickWarmLlmBox/);
}

console.log("product-lab-plan: ok");
