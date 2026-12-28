/**
 * How a pipeline's post texts are written: tone, length and language (for every platform, and what one
 * platform's or account's card sets differently), required text, the call to action, the brand's voice and
 * the claim strength. The one place that reads them from the pipeline's saved settings, for every writer:
 * the review card's Regenerate, the export window, the clip panel, an AI app's tool and the server's job.
 *
 * Pure and client-safe.
 */

import { isPlanSteer } from "@/lib/business/plan";
import { pipelineRulesFromSettings } from "@/lib/clip/copy-context";
import { parseSteerChoice } from "@/lib/inspiration/clip-steer";
import { claimStrengthDirectiveFromAgent } from "@/lib/pipeline/agent/claim-strength";
import { accountGeneratesCopy, type PublishingPostTarget } from "@/lib/pipeline/agent/posting-accounts";
import { socialCopyHintsFromAgent } from "@/lib/pipeline/agent/social-copy-context";
import { formatBrandGuideForCopy, parseBrandGuide } from "@/lib/pipeline/brand-guide";
import { normalizePlatform } from "@/lib/posting/types";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";

type WritingSettings = NonNullable<GenerateSocialMetaOptions["aiSettings"]>;
type PlatformWriting = NonNullable<WritingSettings["platformOverrides"]>[string];
type AccountWriting = NonNullable<WritingSettings["accountOverrides"]>[number];

export type PipelineWriting = Pick<
	GenerateSocialMetaOptions,
	"aiSettings" | "requiredTextRules" | "agentCta" | "brandCopy" | "claimTone"
>;

/** A card of the pipeline's Publish settings (`generation_settings.publishingProfiles`), as far as writing goes. */
export interface WritingCard extends PublishingPostTarget {
	aiCopy?: PlatformWriting;
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Only what the card sets: an unset field is the one above's. */
function chosen(copy: unknown): PlatformWriting | null {
	if (!isObject(copy)) return null;
	const { tone, length, language, hashtagCount, minChars, maxChars, includeEmojis, includeCTA } = copy as PlatformWriting;
	const set = Object.entries({ tone, length, language, hashtagCount, minChars, maxChars, includeEmojis, includeCTA }).filter(
		([, v]) => v !== undefined && v !== null,
	);
	return set.length ? (Object.fromEntries(set) as PlatformWriting) : null;
}

/** What the platform and account cards set differently. An account whose Copy switch is off gets no text of its own. */
export function writingOverridesFromCards(cards: unknown): Pick<WritingSettings, "platformOverrides" | "accountOverrides"> {
	const platformOverrides: Record<string, PlatformWriting> = {};
	const accountOverrides: AccountWriting[] = [];
	for (const card of Array.isArray(cards) ? (cards as WritingCard[]).filter(isObject) : []) {
		const own = chosen(card.aiCopy);
		if (!own) continue;
		if (card.scope === "platform" && card.platform) platformOverrides[card.platform] = own;
		else if (card.accountId && accountGeneratesCopy(card)) {
			accountOverrides.push({ accountId: card.accountId, platform: card.platform, ...own });
		}
	}
	return {
		...(Object.keys(platformOverrides).length ? { platformOverrides } : {}),
		...(accountOverrides.length ? { accountOverrides } : {}),
	};
}

/**
 * `aiSettings` as it is saved with new cards: the card for every platform, or what was there when that says nothing
 * of writing. What one platform sets is left on its card.
 */
export function aiSettingsForCards(cards: unknown, before: unknown): WritingSettings {
	const all = Array.isArray(cards) ? (cards as WritingCard[]).find((card) => isObject(card) && card.scope === "all") : undefined;
	const { accountOverrides } = writingOverridesFromCards(cards);
	return { ...(chosen(all?.aiCopy) ?? chosen(before)), ...(accountOverrides ? { accountOverrides } : {}) };
}

/**
 * The cards as the pipeline's window shows them: with what an AI app has set in `aiSettings` since they were saved
 * (`defaults`: what an empty card for every platform stands for). Saving the window then keeps it.
 */
export function cardsWithSavedWriting<T extends WritingCard>(cards: readonly T[], aiSettings: unknown, defaults: PlatformWriting, blank: (platform: string | null) => T): T[] {
	const out = [...cards];
	const put = (platform: string | null, own: PlatformWriting | null) => {
		if (!own) return;
		const at = out.findIndex((card) => (platform ? card.scope === "platform" && card.platform === platform : card.scope === "all"));
		const card = out[at] ?? blank(platform);
		out.splice(at < 0 ? out.length : at, 1, { ...card, aiCopy: { ...card.aiCopy, ...own } });
	};
	const saved = isObject(aiSettings) ? (aiSettings as WritingSettings) : {};
	const shown = { ...defaults, ...chosen(out.find((card) => card.scope === "all")?.aiCopy) };
	put(null, chosen(Object.fromEntries(Object.entries(chosen(saved) ?? {}).filter(([key, value]) => shown[key as keyof PlatformWriting] !== value))));
	for (const [platform, own] of Object.entries(saved.platformOverrides ?? {})) put(platform, chosen(own));
	return out;
}

/**
 * The saved tone and lengths. `aiSettings` holds those for every platform; what one platform or account
 * sets is on its card, and in `aiSettings` too when an AI app set it, which wins as the later of the two
 * (saving the cards writes `aiSettings` anew).
 */
function savedWriting(gs: Record<string, unknown>): WritingSettings | undefined {
	const saved = isObject(gs.aiSettings) ? (gs.aiSettings as WritingSettings) : undefined;
	const cards = writingOverridesFromCards(gs.publishingProfiles);
	const platforms = { ...cards.platformOverrides };
	for (const [platform, own] of Object.entries(saved?.platformOverrides ?? {})) platforms[platform] = { ...platforms[platform], ...chosen(own) };
	const accounts = new Map((cards.accountOverrides ?? []).map((o) => [o.accountId, o]));
	for (const own of saved?.accountOverrides ?? []) {
		if (own?.accountId) accounts.set(own.accountId, { ...accounts.get(own.accountId), ...own, platform: own.platform ?? accounts.get(own.accountId)?.platform });
	}
	const all = {
		...saved,
		...(Object.keys(platforms).length ? { platformOverrides: platforms } : {}),
		...(accounts.size ? { accountOverrides: [...accounts.values()] } : {}),
	};
	return Object.keys(all).length ? all : undefined;
}

/** The pipeline's own call to action, or none: the stock line is the writer's to choose. */
export function agentCtaForCopy(agent: unknown): GenerateSocialMetaOptions["agentCta"] {
	const { cta } = socialCopyHintsFromAgent(agent);
	return cta.source !== "default" || cta.url ? { line: cta.line, url: cta.url, source: cta.source } : undefined;
}

/** Everything a pipeline says about how its texts are written, from its `generation_settings`. */
export function pipelineWriting(generationSettings: unknown): PipelineWriting {
	const gs = isObject(generationSettings) ? generationSettings : {};
	const rules = pipelineRulesFromSettings(gs);
	return {
		aiSettings: savedWriting(gs),
		requiredTextRules: rules.length ? (rules as PipelineWriting["requiredTextRules"]) : undefined,
		agentCta: agentCtaForCopy(gs.agent),
		brandCopy: formatBrandGuideForCopy(parseBrandGuide(gs.brandGuide)) || undefined,
		claimTone: claimStrengthDirectiveFromAgent(gs.agent) || undefined,
	};
}

/** The id of the content plan a pipeline is steered by (lib/business/plan.ts), or null. */
export function planOf(generationSettings: unknown): string | null {
	const agent = isObject(generationSettings) ? generationSettings.agent : null;
	const choice = parseSteerChoice(isObject(agent) ? agent.steerList : null);
	return choice && isPlanSteer(choice.listId) ? choice.listId : null;
}

/** The pipeline's brand text with its content plan's: who the posts are for and the rules to keep. `read` gives the plan's line. */
export async function brandWithPlan(brandCopy: string | undefined, generationSettings: unknown, read: (planId: string) => Promise<string>): Promise<string | undefined> {
	const id = planOf(generationSettings);
	return [brandCopy, id ? await read(id) : ""].filter(Boolean).join("\n") || undefined;
}

/**
 * The writing for one text that these platforms' accounts all post. On more than one platform, what a platform or
 * an account sets for itself (its tone, its language, its required line) stays out of it.
 */
export function writingShared(writing: PipelineWriting, platforms: readonly string[]): PipelineWriting {
	if (new Set(platforms.map(normalizePlatform)).size <= 1) return writing;
	const { platformOverrides: _platforms, accountOverrides: _accounts, ...everywhere } = writing.aiSettings ?? {};
	return {
		...writing,
		aiSettings: everywhere,
		requiredTextRules: writing.requiredTextRules?.filter((rule) => rule.scopeMode !== "account" && rule.platform === "all"),
	};
}
