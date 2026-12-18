"use client";

import { useTranslations } from "use-intl";
import { TEAM_PRODUCT_ID } from "@/lib/plan/grants";

/**
 * Plan names, taglines, prices and feature lines in the reader's language.
 * lib/plan/tiers.ts keeps the English (the server and billing read it); this
 * looks each one up by product id or feature key in the `plans` messages and
 * falls back to the tier's English when a key is missing.
 */

/** A feature line's English (lib/plan/tiers.ts, FREE_PLAN_CARD) → its key under `plans.features`. */
const FEATURE_KEYS: Readonly<Record<string, string>> = {
	// Free card
	"Edit, render, transcribe, and voice in your browser": "freeEdit",
	"Post and store through your own HighLevel": "freeOwnStorage",
	"500 MB of storage with us": "freeStorage",
	"Run AI on compute you connect: your own Hugging Face Space or GPU machine": "freeOwnCompute",
	// Action Editor, no longer sold: shown only to an account that holds it
	"Unmetered cloud processing: transcription, vision search, director videos, and rendering": "cloudProcessing",
	"Unmetered AI image, video, and 3D generation": "aiGeneration",
	"Pipelines and agents keep running with the tab closed": "keepsRunning",
	"Up to 3 social accounts on each platform": "social3",
	"20 GB of storage": "storage20",
	// Team, no longer sold: shown only to an account that holds it
	"Up to 10 people": "upTo10People",
	"Everything in Action Editor, for every person": "everythingForEveryone",
	"Up to 20 social accounts on each platform, shared by the team": "teamSocial",
	"100 GB of storage shared by the team": "teamStorage",
	"Share pipelines with the whole team": "sharePipelines",
	// Plans no longer sold
	"One workspace": "oneWorkspace",
	"Connect social profiles and publish": "connectSocial",
	"Local AI in the browser": "localAi",
	"Pipelines, captions, and export in this tab": "pipelinesInTab",
	"1–5 people on one purchase": "teamLifetimeSeats",
	"Each person has their own workspace and social connections": "ownWorkspaces",
	"Share a project or file when you choose": "shareProjectOrFile",
	"Same editor, pipelines, and publishing as Individual": "sameAsIndividual",
	"Pay once. Keep it.": "payOnce",
	"Everything in Action Editor": "everythingInActionEditor",
	"Unlimited social accounts": "unlimitedSocial",
	"250 GB storage": "storage250",
};

export interface PlanPrice {
	/** "$20", as the tier has it. */
	amount: string;
	/** "/ month", "one-time", translated; null when the label has no period. */
	period: string | null;
}

export function usePlanText() {
	const t = useTranslations("plans");
	const has = (key: string) => t.has(key as never);
	const get = (key: string) => t(key as never);

	return {
		/** A plan's display name by product id. */
		name: (productId: string, english: string) => {
			if (productId === "free") return has("free.name") ? get("free.name") : english;
			const key = `tiers.${productId}.name`;
			return has(key) ? get(key) : english;
		},
		/** The upgrade prompt's name for a plan ("Team (1–10)" for Team). */
		offerName: (productId: string, english: string) => {
			if (productId === TEAM_PRODUCT_ID && has("teamOfferName")) return get("teamOfferName");
			const key = `tiers.${productId}.name`;
			return has(key) ? get(key) : english;
		},
		tagline: (productId: string, english: string) => {
			const key = productId === "free" ? "free.tagline" : `tiers.${productId}.tagline`;
			return has(key) ? get(key) : english;
		},
		feature: (english: string) => {
			const id = FEATURE_KEYS[english];
			return id && has(`features.${id}`) ? get(`features.${id}`) : english;
		},
		/** "$20 / month" → { amount: "$20", period: "/ mes" }; the amount stays as it is. */
		price: (label: string): PlanPrice => {
			const monthly = /^(.+) \/ month$/.exec(label);
			if (monthly) return { amount: monthly[1], period: t("price.perMonth") };
			const once = /^(.+) one-time$/.exec(label);
			if (once) return { amount: once[1], period: t("price.oneTime") };
			if (label === "Lifetime") return { amount: t("price.lifetime"), period: null };
			return { amount: label, period: null };
		},
	};
}

/** A {@link PlanPrice} as one line: "$20 / mes". */
export function priceLine(p: PlanPrice): string {
	return p.period ? `${p.amount} ${p.period}` : p.amount;
}
