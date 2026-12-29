/**
 * What a pipeline's Publish settings say an account posts with: privacy, post
 * type, who may comment… Where they stand among a post's other settings is in
 * ./copy.ts (`resolveSettings`).
 *
 * Publish keeps one card per platform or account in
 * `generation_settings.publishingProfiles`; a pipeline saved before that has
 * only the two lists derived from the cards. Left out here: a title, which is
 * text and written for each post, and a field nobody filled in yet, which a new
 * card holds as "".
 *
 * `accountPublishSettings` is pure, and both posting and the review card ask
 * it, so the card shows what goes out.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { appNames } from "./copy";
import { normalizePlatform } from "./types";

type Settings = Record<string, unknown>;

/** The part of a pipeline's `generation_settings` that says how its accounts post, and what every post must say. */
export interface PublishSettings {
	publishingProfiles?: unknown;
	defaultPublishingProfiles?: unknown;
	platformPublishingDefaults?: unknown;
	requiredText?: unknown;
}

interface Card {
	scope?: string;
	accountId?: string;
	platform?: string;
	settings?: Settings;
}

const isObject = (value: unknown): value is Settings => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const cardList = (value: unknown): Card[] => (Array.isArray(value) ? value.filter(isObject) : []);

function cardsOf(pipeline: PublishSettings): Card[] {
	if (Array.isArray(pipeline.publishingProfiles)) return cardList(pipeline.publishingProfiles);
	const platforms = isObject(pipeline.platformPublishingDefaults) ? pipeline.platformPublishingDefaults : {};
	return [
		...Object.entries(platforms).map(([platform, settings]): Card => ({ scope: "platform", platform, settings: settings as Settings })),
		...cardList(pipeline.defaultPublishingProfiles).map((card): Card => ({ ...card, scope: "account" })),
	];
}

/** The accounts the pipeline has settings for, as connection ids. */
export const pipelineAccountIds = (pipeline: PublishSettings): string[] => [...new Set(cardsOf(pipeline).flatMap((card) => (card.scope === "account" && card.accountId ? [card.accountId] : [])))];

/** The settings of the account's platform, with the account's own on top. `accountId` is a connection id. */
export function accountPublishSettings(
	pipeline: PublishSettings | null | undefined,
	platform: string,
	accountId?: string | null,
): Settings {
	const p = normalizePlatform(platform);
	const cards = cardsOf(pipeline ?? {});
	const forPlatform = cards.filter((card) => card.scope === "platform" && normalizePlatform(card.platform) === p);
	const forAccount = cards.filter((card) => card.scope === "account" && Boolean(accountId) && card.accountId === accountId);
	const out: Settings = {};
	for (const card of [...forPlatform, ...forAccount]) {
		for (const [key, value] of Object.entries(appNames(p, isObject(card.settings) ? card.settings : {}))) {
			if (key === "title" || value === "" || value == null) continue;
			out[key] = value;
		}
	}
	return out;
}

export const PUBLISH_SETTINGS_UNREAD =
	"The pipeline's posting settings (privacy, post type, required text) could not be read, so nothing was sent. Try again.";

/**
 * The Publish settings of the pipeline a post belongs to, or null for a post
 * without one. Throws when they cannot be read: a post sent without them could
 * go out public on an account set to private, or without its required text.
 */
export async function loadPublishSettings(
	supabase: SupabaseClient,
	item: { pipeline_id?: string | null },
): Promise<PublishSettings | null> {
	if (!item.pipeline_id) return null;
	const { data, error } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", item.pipeline_id)
		.maybeSingle();
	if (error) {
		console.error(`[posting] could not read the settings of pipeline ${item.pipeline_id}:`, error.message);
		throw new Error(PUBLISH_SETTINGS_UNREAD);
	}
	return (data?.generation_settings as PublishSettings | null | undefined) ?? null;
}
