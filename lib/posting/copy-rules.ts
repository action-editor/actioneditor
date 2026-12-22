/**
 * Required text on layered copy: each layer with
 * text of its own gets the rules that reach every account it covers.
 * General gets the "all platforms" rules, a platform layer its platform's,
 * an account layer its platform's and its own. Posting applies them again
 * per account as the final guarantee (lib/posting/resolve-post.ts).
 */

import { applyRulesToPost, type RequiredTextRule } from "@/lib/posting/required-text-rules";
import { type CopyLayer, hasOwnText, type PostCopy } from "./copy";

function applyToLayer(
	layer: CopyLayer,
	platform: string,
	accountId: string | undefined,
	rules: readonly RequiredTextRule[],
	where: string,
	readded: Array<{ where: string; text: string }>,
): CopyLayer {
	if (!hasOwnText(layer)) return layer;
	const applied = applyRulesToPost({
		caption: layer.caption ?? "",
		hashtags: layer.hashtags ?? [],
		title: layer.title ?? "",
		platform,
		accountId,
		rules,
	});
	for (const text of applied.readded) readded.push({ where, text });
	return {
		...layer,
		caption: applied.caption,
		hashtags: applied.hashtags,
		...(layer.title?.trim() ? { title: applied.title } : {}),
	};
}

export function applyRulesToCopy(
	copy: PostCopy,
	rules: readonly RequiredTextRule[],
	/** Account id → platform, for account layers. */
	accountPlatforms: Record<string, string> = {},
): { copy: PostCopy; readded: Array<{ where: string; text: string }> } {
	if (rules.length === 0) return { copy, readded: [] };
	const readded: Array<{ where: string; text: string }> = [];
	const next: PostCopy = { general: applyToLayer(copy.general, "all", undefined, rules, "general", readded) };
	if (copy.platforms) {
		next.platforms = {};
		for (const [id, layer] of Object.entries(copy.platforms)) next.platforms[id] = applyToLayer(layer, id, undefined, rules, id, readded);
	}
	if (copy.accounts) {
		next.accounts = {};
		for (const [id, layer] of Object.entries(copy.accounts)) {
			next.accounts[id] = applyToLayer(layer, accountPlatforms[id] ?? "", id, rules, `account ${id}`, readded);
		}
	}
	return { copy: next, readded };
}
