import type { AssetKind, ProductLabIntake, ProductLabPlan } from "./types";
import { recalcTotalValue } from "./stack";

const ALWAYS = new Set<AssetKind>(["pdf", "worksheet", "file"]);

/** Drop unselected video/image extras. Core docs and the cover still stay. */
export function applyMediaPreference(plan: ProductLabPlan, intake: ProductLabIntake): ProductLabPlan {
	const media = intake.media;
	if (!media?.length) return plan;
	const allow = new Set<AssetKind>([...ALWAYS, ...media]);
	const assets = plan.assets.filter((a) => {
		if (allow.has(a.kind)) return true;
		if (a.kind === "images" && /cover/i.test(a.title)) return true;
		if (a.role === "core" && (a.kind === "pdf" || a.kind === "worksheet")) return true;
		return false;
	});
	if (assets.length === plan.assets.length) return plan;
	return {
		...plan,
		assets: assets.map((a, i) => ({ ...a, sortOrder: i })),
		offerStack: {
			...plan.offerStack,
			totalValueUsd: recalcTotalValue(assets),
		},
	};
}
