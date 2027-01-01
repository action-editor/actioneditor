/**
 * Finds what the people a plan's videos are for ask each other, and plans a video that answers each: more ideas for
 * whoever posts often. Nothing is to be sold where they talk. A question of its own, once the plan is there: writing
 * that takes about as long as one request may. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { type Asker, hostOf, isListing, line, list, object, pageKey, pagesSeen, perPage, rowsIn, saysThere, statesNumber, text, UNTRUSTED } from "./answers";
import type { ClientReport } from "./client-plan";
import { type AboutPlan, ideaIn, ideaParts, networksOf, ownedBy, type PlanThere, planTold, READERS } from "./plan-store";

/** Ideas in one plan, and of them those from one page. */
const MOST = 5;
const PER_PAGE = 2;

/** Each from a page Claude saw now; none is an answer. One whose page does not say what they ask comes without the question and its link. */
export async function askWhatPeopleAsk(db: SupabaseClient, askClaude: Asker, plan: PlanThere, a: AboutPlan): Promise<ClientReport["ideas"]> {
	const gone = new Set(plan.reviews.filter((r) => r.state === "gone").map((r) => r.url));
	const networks = networksOf(a.pages.filter((url) => !gone.has(url)));
	const { json, seen, opened, said } = await askClaude({
		system: `You find what people ask, and plan short videos that answer it, for one business, from the plan that was made for it. ${UNTRUSTED} Say only what the pages and the plan show, and never state a number, price, result or name that neither states. Leave out a private person's details. A name does not tell whether someone is a he or a she. Say nothing of yourself or of how you searched. ${READERS}`,
		prompt: [
			...(await planTold(db, plan, a)),
			plan.rules.length ? `Rules of its industry, which no video breaks:\n${plan.rules.map((r) => `- ${r.rule}`).join("\n")}` : "",
			`Write in ${a.language}, in plain words, except names and addresses.`,
			`ideas: up to ${MOST} more videos for the business's own pages, each the answer to something the people these videos are for really ask. First find where they talk with each other about the subject or the place: a forum, a group, a question-and-answer site, the comments under a post. Then search with that place's name and the words somebody with a question would type. Three searches do for this. What a search says of a page is enough to use the question asked on it, but it is shown as theirs, with a link, only where the page's title or address asks it or you opened the page and read it there: so prefer pages whose title asks it, and try to open up to three others. The other pages you open, and one or two more searches, are for the answers. What a public body, an association, a hospital or the like says it is asked most counts too, after what people ask each other. An article written around a question to be found, or to sell, does not. An old question is used only when it would still be asked today. Of what many want to know, what is closest to what this business does comes first. Leave out a question that an idea of the plan answers already, and one only a single person could have. Leave out one that a doctor, a lawyer or an adviser has to answer, unless a hospital, a public body or the like answers it in public for everybody: then that is the answer, with who says it. An empty list is better than a question nobody asked. url: the page it is asked on, as you were given it. words: at least 4 words in a row that ask it there, copied letter by letter with any mistakes, from that page's title or address or, where you opened it, from its text. They are looked up on that very page; empty where you saw them in none of these. question: what they ask there, made short in the words they use, one sentence under 20 words, with nothing in it that says who asked. where: what that forum, group or site calls itself. ${ideaParts(networks)} The opening takes up the question in the words of those who ask it. why: what shows that many want to know it, such as that it keeps coming up or how many answered, one short sentence, only as far as the page or the search shows it; otherwise empty. facts: the answer itself, in short sentences, under 60 words in all, with everything the video may state besides its opening. Each is in the plan, or on a page you opened now of somebody who stands by what it says, such as a maker, a school, an association or a public body, and is still so today; what one person wrote in a forum is an opinion, and is told as one or left out. Whoever writes the script sees nothing else and may state nothing else. The answer helps somebody who never buys, too: what the business offers is in it only where that is an honest part of it.`,
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: object({ ideas: list(object({ url: text, words: text, question: text, where: text, opening: text, style: text, format: text, platform: text, why: text, facts: text })) }),
		maxFetches: 8,
		maxSearches: 5,
		maxTokens: 8000,
		effort: "medium",
		pageTokens: 2500,
		timeoutMs: 180_000,
		fresh: true,
	});
	const [given, theirs, read] = [pagesSeen(seen), ownedBy(a), new Set(opened.map(pageKey))];
	const had = new Set(plan.ideas.map((i) => i.opening));
	const found = rowsIn(json, "ideas", 2 * MOST).flatMap((i) => {
		const [idea, question, url] = [ideaIn(i, networks), line(i.question, 200), line(i.url, 500)];
		if (!idea || !question || had.has(idea.opening) || !given(url) || theirs(url) || isListing(url)) return [];
		had.add(idea.opening);
		// Claude can take one page for another: what they ask, and how many do, is told only where that page asks it.
		if (!saysThere(said, url, line(i.words, 300))) return [{ ...idea, why: "", source_url: url }];
		const why = line(i.why, 300);
		// Of a page that did not open Claude saw what a search kept, at some time.
		return [{ ...idea, why: read.has(pageKey(url)) || !statesNumber(why, []) ? why : "", source_url: url, asked: { question, where: line(i.where, 100) || hostOf(url) } }];
	});
	return perPage(found, PER_PAGE, () => false).slice(0, MOST).map(({ source_url, facts, ...i }) => ({ ...i, sourceUrl: "asked" in i ? source_url : "", ...(facts ? { facts } : {}) }));
}

/** Pure: a plan's ideas with others among them: one right after the first, then one after every two more, so a page that shows only the first few shows both. */
export function mixed<I>(ideas: readonly I[], others: readonly I[]): I[] {
	const left = [...others];
	return [...ideas.flatMap((idea, i) => (i % 2 ? [idea] : [idea, ...left.splice(0, 1)])), ...left];
}
