/**
 * Finds communities for a plan page: where the people its videos are for already talk with each other, and how
 * the business takes part there. A question of its own, once the plan is there: writing that takes about as
 * long as one request may. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { type Asker, line, list, object, pageKey, pagesSeen, rowsIn, text, UNTRUSTED } from "./answers";
import type { Community } from "./client-plan";
import { type AboutPlan, ownedBy, type PlanThere, planTold, READERS } from "./plan-store";

const MOST = 4;

/** Each of them a page Claude saw now; none is an answer. */
export async function askForCommunities(db: SupabaseClient, askClaude: Asker, plan: PlanThere, a: AboutPlan): Promise<Community[]> {
	const { json, seen } = await askClaude({
		system: `You find communities a business can take part in, from the plan that was made for it. ${UNTRUSTED} Say only what the pages show, state no number that none of them states, and say nothing of yourself or of how you searched. ${READERS}`,
		prompt: [
			...(await planTold(db, plan, a)),
			`Write in ${a.language}, in plain words, except names and addresses.`,
			`communities: up to ${MOST} places where the people this plan's videos are for already talk with each other: a forum, a group that meets in a room or online, a club or an association with meetings or a newsletter, an event that comes back. Members, a nonprofit, a city or a hospital may run it. For a business that serves one place, its neighbors count as much as people who share the subject. Two or three searches find them: the subject, or the place, with a word such as forum, support group, community, association, club or meetup. Open the page of each you mean to name; where a site refuses, what the search says of that page is enough, but a page that is gone is not named. Name only those this shows to be active: a meeting, a post or a newsletter with a date of these months or ahead. A schedule without a date can be years old, so one that has nothing else comes last, and about says that its page gives no date. An empty list is better than one that looks left behind. One for this very subject or place comes before a large general one, and one that anybody interested can join before one that costs money. Leave out the business's own, one run by somebody who sells the same, and one where only people of the same trade talk with each other, unless the videos are for them. name: what it calls itself. url: the page that tells of it, its own where it has one, as you were given it. about: who is there and what they talk about, with how often they meet and what joining costs where that is said, in one or two short sentences. how: what the business can do there so that its members are glad of it, said to its owner as "you", in two or three short sentences: one small thing to begin with, then what to offer. Helping comes before selling, and they say openly whose business it is. Where the members are patients or others who need looking after, or nothing says who may join, the first thing is to ask whoever runs it. Say nothing of what the rules there allow unless you read them.`,
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: object({ communities: list(object({ name: text, url: text, about: text, how: text })) }),
		maxFetches: 6,
		maxSearches: 4,
		maxTokens: 6000,
		effort: "medium",
		pageTokens: 2500,
		timeoutMs: 180_000,
		fresh: true,
	});
	const [given, theirs] = [pagesSeen(seen), ownedBy(a)];
	const found = rowsIn(json, "communities", 2 * MOST).flatMap((c): Community[] => {
		const [name, url] = [line(c.name, 100), line(c.url, 500)];
		return name && given(url) && !theirs(url) ? [{ name, url, about: line(c.about, 320), how: line(c.how, 320) }] : [];
	});
	return [...new Map(found.map((c) => [pageKey(c.url), c])).values()].slice(0, MOST);
}
