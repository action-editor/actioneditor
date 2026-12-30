/**
 * How a pipeline's plan looks until the site's owner saves their own page at CLIENT_PLAN_PATH in
 * /admin → Pages: headings and the plan, with no offer of anyone's in it. A site's own words,
 * packages and prices are in its database, so a copy of this code does not carry them.
 */
import { publicSite } from "@/lib/site/public-site";
import { blockType } from "./blocks";
import { PLAN_COMMENTS } from "./sections";
import type { PageBlock, PageProps } from "./types";

type Words = (key: string, values?: Record<string, string>) => string;

const block = (id: string, type: string, props: PageProps): PageBlock => ({ id, type, props: { ...blockType(type)?.empty(), ...props } });

/** What a page about a pipeline shows of it, where its layout says nothing of that (plan-items.ts withPipelineBlocks). Without words, only which blocks. */
export const usualPipelineBlocks = (t: Words = () => ""): PageBlock[] => [
	block("clips", "plan-videos", { title: t("clips"), sub: t("clipsAbout") }),
	block("calendar", "plan-calendar", { title: t("calendar") }),
];

/** `t`: the messages at clientPlans.page. */
export function clientPlanSeed(t: Words): PageBlock[] {
	const part = (name: string, title: string, sub = "", max = 10) => block(name, "client-plan", { part: name, title, sub, max });
	return [
		block("top", "hero", { eyebrow: "", headline: t("title", { name: "{name}" }), lead: "", openLabel: "", signUpLabel: "", note: t("madeOn", { date: "{date}" }), shotAlt: "" }),
		...usualPipelineBlocks(t),
		block("numbers", "plan-numbers", { title: t("numbers.title"), sub: t("numbers.about") }),
		part("summary", ""),
		part("todo", t("todo")),
		part("accounts", t("accounts")),
		part("own", t("own"), t("ownAbout"), 6),
		part("kinds", t("kinds"), t("kindsAbout")),
		part("market", t("market"), t("marketAbout"), 6),
		part("watch", t("watch"), t("watchAbout"), 14),
		part("ideas", t("ideas"), t("ideasAbout", { site: publicSite().name })),
		part("rules", t("rules")),
		block("posts", "plan-platforms", {}),
		block("links", "plan-links", { title: t("links"), sub: t("linksAbout") }),
		block("estimate", "estimator", { title: t("estimate"), sub: t("estimateAbout") }),
		block("packages", "packages", { title: t("packages"), sub: t("packagesAbout") }),
		block("comments", PLAN_COMMENTS, {}),
		part("note", "", t("note", { date: "{date}" })),
	];
}

/** The page's words with this client's in them: {name} and {date}, wherever the owner wrote them. */
export function fillWords<T>(value: T, words: { name: string; date: string }): T {
	if (typeof value === "string") return value.replace(/\{(name|date)\}/g, (_, key: "name" | "date") => words[key]) as T;
	if (Array.isArray(value)) return value.map((v) => fillWords(v, words)) as T;
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillWords(v, words)])) as T;
	return value;
}
