/**
 * Product Lab planning in the tab, on the content-writing model social copy
 * uses (the same task slot, the same 3B floor). Browser only. The caller
 * falls back to the server planner, then the catalog outline.
 */

import { resolveLlmChoice } from "@/lib/browser-ai/browser-ai-preference";
import { ownKeyAnswers } from "@/lib/browser-ai/own-key-route";
import { socialBrowserModelOk } from "@/lib/llm/backends/model-catalog";
import { TAB_PLANNER_MAX_TOKENS, tabPlannerPrompts, tabTypePickPrompt } from "./prompts";
import { basePlanFor, mergeTabOutline, parseTypePick, resolvePlanType } from "./tab-plan";
import { plannedBy } from "./planned-by";
import type { ProductLabIntake, ProductLabPlan } from "./types";

const OUTLINE_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		name: { type: "string" },
		promise: { type: "string" },
		whyItSells: { type: "string" },
		outline: {
			type: "array",
			items: {
				type: "object",
				properties: { title: { type: "string" }, body: { type: "string" } },
				required: ["title", "body"],
			},
		},
		briefs: { type: "array", items: { type: "string" } },
	},
	required: ["name", "promise", "whyItSells", "outline", "briefs"],
};

/** The tab's content-writing model is big enough to plan (the social copy floor), or the account's own key writes. */
export async function tabPlannerReady(): Promise<boolean> {
	if (typeof window === "undefined") return false;
	if (ownKeyAnswers("contentWriting")) return true;
	// Claude writes in the artifact (claude-plan-backend.ts): no model here has to be big enough.
	if ((await import("@/lib/llm/backends/claude-plan-backend")).claudePlan()) return true;
	const { useSettingsStore } = await import("@/packages/actioneditor-editor/stores/settings-store");
	const state = useSettingsStore.getState();
	const { modelId } = resolveLlmChoice("contentWriting", {
		pref: state.browserAi,
		taskModelPreferences: state.taskModelPreferences,
	});
	return socialBrowserModelOk(modelId);
}

/** Plan with the tab model. Throws when the model cannot load or the reply is unusable. */
export async function planInTab(intake: ProductLabIntake): Promise<ProductLabPlan> {
	const { withLlm } = await import("@/lib/browser-ai/llm-session");
	return withLlm({ task: "contentWriting", reason: "product lab plan", priority: "interactive" }, async (lease) => {
		let pick = null;
		if (!intake.productType || intake.productType === "auto") {
			const q = tabTypePickPrompt(intake);
			const reply = await lease.complete(q.prompt, { systemPrompt: q.system, temperature: 0.1, maxTokens: 16 });
			pick = parseTypePick(reply);
		}
		const productType = resolvePlanType(intake, pick);
		const base = basePlanFor(intake, productType);
		const { system, prompt } = tabPlannerPrompts({ intake, productType, assets: base.assets });
		const reply = await lease.complete(prompt, {
			systemPrompt: system,
			temperature: 0.4,
			maxTokens: TAB_PLANNER_MAX_TOKENS,
			schema: OUTLINE_SCHEMA,
		});
		const merged = mergeTabOutline(base, reply, intake);
		if (!merged) throw new Error("The model's outline was empty.");
		return {
			...merged,
			plannedBy: lease.ownKey
				? plannedBy("own_key", { model: lease.ownKey.model, provider: lease.ownKey.provider })
				: plannedBy("tab", { model: lease.modelId }),
		};
	});
}
