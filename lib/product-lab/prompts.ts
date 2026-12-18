import { TYPE_CATALOG } from "./templates";
import { TYPE_GUIDE } from "./type-guide";
import { WEEKDAY_LABELS, calendarLayout, calendarLengthLabel, calendarSpecOf, outlineRowTarget } from "./starter-outline";
import {
	PRICE_SWEET_SPOT,
	PRODUCT_TYPES,
	type ProductLabIntake,
	type ProductLabStackItem,
	type ProductType,
} from "./types";

export const PRODUCT_LAB_MAX_TOKENS = 4096;
export const PRODUCT_LAB_TEMPERATURE = 0.3;

export function plannerSystemPrompt(): string {
	const types = PRODUCT_TYPES.join("|");
	const slots = (Object.keys(TYPE_CATALOG) as Array<keyof typeof TYPE_CATALOG>)
		.map((k) => `${k}: ${TYPE_CATALOG[k].slots.map((s) => `${s.role}/${s.kind}`).join(", ")}`)
		.join("\n");
	const outlineShapes = PRODUCT_TYPES.map((k) => `${k}: ${TYPE_GUIDE[k].outlineShape}`).join("\n");
	return `You plan low-ticket digital products (usually $${PRICE_SWEET_SPOT.min}–$${PRICE_SWEET_SPOT.max}). Reply with one JSON object, no markdown.
{"productType":"${types}","name":string,"promise":string,"priceUsd":number,"whyItSells":string,"whereToSell":string[],"outline":[{"title":string,"body":string}],"offerStack":{"core":{"name":string,"valueUsd":number},"bonuses":[{"name":string,"valueUsd":number,"assetKind":"pdf|worksheet|images|slideshow|talking_avatar|t2v|i2v"}],"nextOffer":string},"assets":[{"id":string,"role":"core|bonus|extra","kind":"pdf|worksheet|images|slideshow|talking_avatar|t2v|i2v","source":"generated","title":string,"brief":string,"valueUsd":number,"status":"draft","sortOrder":number,"prompts":string[]}]}
Rules:
- Stay on the buyer's problem. Do not invent client or campaign names.
- Include every default slot for the type:
${slots}
- Mini membership is a 4-week content pack + how-to, NOT a paywall or SKU.
- priceUsd is the PRICE given.
- whereToSell is advice (their own store or community, email, Gumroad). We do not checkout.
- The outline follows the shape for the type:
${outlineShapes}
- prompts are short image/video briefs, no logos, no real people names.
- Keep briefs under 400 characters.`;
}

export function plannerExpandPrompt(planJson: string): string {
	return `Pass 2: expand this offer. Keep the same productType, name, price, and asset ids/roles/kinds. Lengthen outline bodies and each asset brief (still under 400 chars). Add 1–2 image/video prompts per asset that needs them. Reply with the same JSON shape only.\n${planJson}`;
}

export function listingRewriteSystemPrompt(): string {
	return `You rewrite listing copy for a low-ticket digital product. Reply with one JSON object, no markdown.
{"salesCopy":string,"emailSwipe":string,"socialPosts":string}
Rules:
- salesCopy: headline, promise, 5 bullets, stack + listed value, CTA. They list it themselves on their own store or Gumroad.
- emailSwipe: subject line + short broadcast.
- socialPosts: three short posts separated by blank lines.
- Do not invent a checkout URL. Do not invent client names.`;
}

export function listingRewriteUserPrompt(opts: {
	name: string;
	promise: string;
	priceUsd: number;
	whyItSells: string;
	titles: string[];
}): string {
	return [
		`NAME: ${opts.name}`,
		`PROMISE: ${opts.promise}`,
		`PRICE: $${opts.priceUsd}`,
		`WHY: ${opts.whyItSells}`,
		`STACK: ${opts.titles.join(" | ")}`,
	].join("\n");
}

export function plannerUserPrompt(intake: ProductLabIntake): string {
	return [
		`NICHE: ${intake.niche || "(none)"}`,
		`PROBLEM: ${intake.problem || "(none)"}`,
		`AUDIENCE: ${intake.audience || "(none)"}`,
		`PRICE: $${intake.priceUsd}`,
		`TYPE: ${intake.productType && intake.productType !== "auto" ? intake.productType : "choose the best fit"}`,
		intake.media?.length ? `PREFERRED_MEDIA: ${intake.media.join(", ")}` : "",
		intake.presenterId ? `PRESENTER_ID: ${intake.presenterId}` : "",
		templateGroupLine(intake),
	]
		.filter(Boolean)
		.join("\n");
}

function templateGroupLine(intake: ProductLabIntake): string {
	const names = (intake.templateGroups ?? []).map((g) => g.name).filter(Boolean);
	if (!names.length) return "";
	return `VIDEO_TEMPLATES_TO_USE: ${names.join(" | ")}`;
}

// ─── In-tab planner (the content-writing model social copy uses) ────────────

/** Small models write a short JSON; the stack shape comes from the type catalog. */
export const TAB_PLANNER_MAX_TOKENS = 2200;

export function tabTypePickPrompt(intake: ProductLabIntake): { system: string; prompt: string } {
	const options = PRODUCT_TYPES.map((k) => `${k}: ${TYPE_CATALOG[k].summary}`).join("\n");
	return {
		system: "You pick the best low-ticket digital product type. Reply with the type id only.",
		prompt: [
			`Niche: ${intake.niche || "(none)"}`,
			`Problem: ${intake.problem || "(none)"}`,
			`Buyer: ${intake.audience || "(none)"}`,
			"",
			"Types:",
			options,
			"",
			"Type id:",
		].join("\n"),
	};
}

export function tabPlannerPrompts(opts: {
	intake: ProductLabIntake;
	productType: ProductType;
	assets: ProductLabStackItem[];
}): { system: string; prompt: string } {
	const { intake, productType, assets } = opts;
	const guide = TYPE_GUIDE[productType];
	const label = TYPE_CATALOG[productType].label;
	const files = assets.map((a, i) => `${i + 1}. ${a.role} ${a.kind}: ${a.title}`).join("\n");
	const groups = templateGroupLine(intake);
	const rows = outlineRowTarget(productType, intake);
	const rowCount = rows.min === rows.max ? `exactly ${rows.min}` : `${rows.min}-${rows.max}`;
	const layout = productType === "calendar" ? calendarLayout(calendarSpecOf(intake)) : null;
	const calendarLine = !layout
		? ""
		: layout.theme
			? ` This is "${calendarLengthLabel(layout)}"${layout.start ? `, starting ${layout.start}` : ""}: a countdown where each row is one day's surprise, building to the last day. Keep the days in order.`
			: ` Row 1 is day 1, a ${WEEKDAY_LABELS[layout.startWeekday]}; keep the days in order.`;
	const system = `You outline a low-ticket digital product: a ${label.toLowerCase()}. Reply with one JSON object and nothing else:
{"name":string,"promise":string,"whyItSells":string,"outline":[{"title":string,"body":string}],"briefs":[string]}
- name: a short product name a buyer would click, under 60 characters.
- promise: one sentence on the result the buyer gets.
- whyItSells: one sentence on why someone pays $${intake.priceUsd} for it.
- outline: ${rowCount} rows. ${guide.outlineShape}${calendarLine}
- briefs: one brief per file, in the same order as FILES, each under 300 characters, saying what that file contains.
- Write about the buyer's problem only. Use plain words. No client names, no logos, no real people.`;
	const prompt = [
		`NICHE: ${intake.niche || "(none)"}`,
		`PROBLEM: ${intake.problem || "(none)"}`,
		`BUYER: ${intake.audience || "(none)"}`,
		`PRICE: $${intake.priceUsd}`,
		groups,
		"FILES:",
		files,
		"",
		"JSON:",
	]
		.filter((line) => line !== "")
		.join("\n");
	return { system, prompt };
}
