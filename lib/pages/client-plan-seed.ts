/**
 * How a client's plan looks until the site's owner saves their own page at CLIENT_PLAN_PATH in
 * /admin → Pages: headings and the plan, with no offer of anyone's in it. A site's own words,
 * packages and prices are in its database, so a copy of this code does not carry them.
 */
import { blockType } from "./blocks";
import { PLAN_COMMENTS } from "./sections";
import type { PageBlock, PageProps } from "./types";

/** `t`: the messages at clientPlans.page. */
export function clientPlanSeed(t: (key: string, values?: Record<string, string>) => string): PageBlock[] {
	const block = (id: string, type: string, props: PageProps): PageBlock => ({ id, type, props: { ...blockType(type)?.empty(), ...props } });
	const part = (name: string, title: string, sub = "", max = 10) => block(name, "client-plan", { part: name, title, sub, max });
	return [
		block("top", "hero", { eyebrow: "", headline: t("title", { name: "{name}" }), lead: "", openLabel: "", signUpLabel: "", note: t("madeOn", { date: "{date}" }), shotAlt: "" }),
		part("summary", ""),
		part("accounts", t("accounts")),
		part("own", t("own"), t("ownAbout"), 6),
		part("market", t("market"), t("marketAbout"), 6),
		part("watch", t("watch"), t("watchAbout"), 14),
		part("ideas", t("ideas"), t("ideasAbout")),
		part("rules", t("rules")),
		block("posts", "plan-platforms", {}),
		block("packages", "packages", { title: t("packages"), sub: t("packagesAbout") }),
		block("comments", PLAN_COMMENTS, {}),
		block("note", "text", { text: t("note") }),
	];
}

/** The page's words with this client's in them: {name} and {date}, wherever the owner wrote them. */
export function fillWords<T>(value: T, words: { name: string; date: string }): T {
	if (typeof value === "string") return value.replace(/\{(name|date)\}/g, (_, key: "name" | "date") => words[key]) as T;
	if (Array.isArray(value)) return value.map((v) => fillWords(v, words)) as T;
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillWords(v, words)])) as T;
	return value;
}
