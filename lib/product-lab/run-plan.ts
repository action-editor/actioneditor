import { Qwen9ChatUnavailableError } from "@/lib/fleet/qwen9-chat-run";
import { completeProductLabPlanner } from "./complete";
import { heuristicProductPlan } from "./heuristic";
import { applyMediaPreference } from "./media";
import { ensureCatalogAssets, extractJsonObject, parseProductPlan } from "./plan";
import { shapeOutline } from "./starter-outline";
import {
	plannerExpandPrompt,
	plannerSystemPrompt,
	plannerUserPrompt,
} from "./prompts";
import { ownerIsEntitled } from "./auth";
import { cloudPlannedBy } from "./planned-by";
import type { ProductLabIntake, ProductLabPlan } from "./types";

export async function runProductLabPlan(opts: {
	userId: string;
	intake: ProductLabIntake;
}): Promise<{ plan: ProductLabPlan; heuristic: boolean; message?: string }> {
	const entitled = await ownerIsEntitled(opts.userId);
	let plan = applyMediaPreference(heuristicProductPlan(opts.intake), opts.intake);
	let heuristic = true;
	const cloud = cloudPlannedBy();
	if (!entitled) {
		return {
			plan,
			heuristic: true,
			message: "Cloud planner unavailable — using a local outline you can edit.",
		};
	}
	try {
		const first = await completeProductLabPlanner({
			userId: opts.userId,
			messages: [
				{ role: "system", content: plannerSystemPrompt() },
				{ role: "user", content: plannerUserPrompt(opts.intake) },
			],
		});
		const parsed = parseProductPlan(extractJsonObject(first.text));
		if (parsed) {
			plan = applyMediaPreference(
				ensureCatalogAssets({ ...parsed, heuristic: false, plannedBy: cloud }, opts.intake),
				opts.intake,
			);
			heuristic = false;
			try {
				const second = await completeProductLabPlanner({
					userId: opts.userId,
					messages: [
						{ role: "system", content: plannerSystemPrompt() },
						{ role: "user", content: plannerExpandPrompt(JSON.stringify(plan)) },
					],
				});
				const expanded = parseProductPlan(extractJsonObject(second.text));
				if (expanded) {
					plan = applyMediaPreference(
						ensureCatalogAssets({ ...expanded, heuristic: false, plannedBy: cloud }, opts.intake),
						opts.intake,
					);
				}
			} catch (e) {
				if (!(e instanceof Qwen9ChatUnavailableError)) {
					console.warn("[product-lab/plan] expand pass", e);
				}
			}
		}
	} catch (e) {
		if (!(e instanceof Qwen9ChatUnavailableError)) {
			console.warn("[product-lab/plan]", e);
		}
	}
	return {
		plan: shapeOutline(plan, opts.intake),
		heuristic,
		message: heuristic ? "Cloud planner unavailable — using a local outline you can edit." : undefined,
	};
}
