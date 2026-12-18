import { Qwen9ChatUnavailableError } from "@/lib/fleet/qwen9-chat-run";
import { completeProductLabPlanner } from "./complete";
import { extractJsonObject } from "./plan";
import { listingRewriteSystemPrompt, listingRewriteUserPrompt } from "./prompts";
import { buildListingKit, type ListingKit } from "./listing";
import type { ProductLabPlan, ProductLabStackItem } from "./types";

export async function rewriteListingKit(opts: {
	userId: string;
	plan: ProductLabPlan;
	items?: ProductLabStackItem[];
}): Promise<{ kit: ListingKit; heuristic: boolean }> {
	const fallback = buildListingKit(opts.plan, opts.items);
	try {
		const out = await completeProductLabPlanner({
			userId: opts.userId,
			messages: [
				{ role: "system", content: listingRewriteSystemPrompt() },
				{
					role: "user",
					content: listingRewriteUserPrompt({
						name: opts.plan.name,
						promise: opts.plan.promise,
						priceUsd: opts.plan.priceUsd,
						whyItSells: opts.plan.whyItSells,
						titles: (opts.items ?? opts.plan.assets).map((a) => a.title),
					}),
				},
			],
		});
		const raw = extractJsonObject(out.text);
		if (!raw || typeof raw !== "object") return { kit: fallback, heuristic: true };
		const r = raw as Record<string, unknown>;
		const salesCopy = String(r.salesCopy ?? "").trim();
		const emailSwipe = String(r.emailSwipe ?? "").trim();
		const socialPosts = String(r.socialPosts ?? "").trim();
		if (!salesCopy) return { kit: fallback, heuristic: true };
		return {
			kit: {
				...fallback,
				salesCopy,
				emailSwipe: emailSwipe || fallback.emailSwipe,
				socialPosts: socialPosts || fallback.socialPosts,
			},
			heuristic: false,
		};
	} catch (e) {
		if (!(e instanceof Qwen9ChatUnavailableError)) {
			console.warn("[product-lab/listing-rewrite]", e);
		}
		return { kit: fallback, heuristic: true };
	}
}
