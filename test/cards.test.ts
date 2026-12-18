import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCards, type CardWord, cardsOfGroups, guessRole, placeName, sequenceLinks, speechCards, speechGroups, uncovered } from "../lib/cards/chunk";
import { buildCardGraph, cardAt, cardNodeId, graphSignposts, neighbourhood, postNodeId, searchCards } from "../lib/cards/graph";
import { cardMentions, mentionsOf } from "../lib/cards/mentions";
import { nameMatch, nameTokens, selfIntroduction } from "../lib/cards/people-match";
import { applySeamAnswers, refineSpeechGroups, SEAM_WINDOW, seamAnswersFromReply, seamPrompt, seamsToCheck } from "../lib/cards/refine";
import { cardCandidates, heuristicCardPicks, ideasFromCards } from "../lib/cards/ideas";
import { cardLabelsFromReply, heuristicLabels, labelCards } from "../lib/cards/label";
import { buildStamps, wordsFromTranscriptJson } from "../lib/cards/store";
import { aliasSignpost, avatarSignpostKey, type Card, cardKey, signpost } from "../lib/cards/types";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";

const FILE = { provider: "HighLevel", fileId: "f1" };

/** Words at 0.4 s each from `at`; returns the words and where they end. */
function say(text: string, at: number): { words: CardWord[]; end: number } {
	const words = text.split(/\s+/).map((w, i) => ({ text: w, start: at + i * 0.4, end: at + i * 0.4 + 0.35 }));
	return { words, end: at + words.length * 0.4 };
}

function interview() {
	const lines: Array<[number, string]> = [
		[0, "So how did you find your first ten customers for the product?"],
		[1, "We went door to door in the neighbourhood for three weeks. Nobody wanted to talk at first but by the end we had ten paying customers."],
		[0, "And what would you tell a founder who is starting today?"],
		[1, "You should talk to customers before you write any code. That one habit saved us about six months of wasted work."],
	];
	const words: CardWord[] = [];
	const turns: Array<[number, number, number]> = [];
	let at = 0;
	for (const [speaker, text] of lines) {
		const said = say(text, at);
		words.push(...said.words);
		turns.push([speaker, at, said.end]);
		at = said.end + 0.6;
	}
	return { words, turns, end: at };
}

test("speech cards break where the speaker changes and cover every word", () => {
	const { words, turns } = interview();
	const cards = speechCards(words, turns);
	assert.ok(cards.length >= 4, `got ${cards.length}`);
	assert.deepEqual([...new Set(cards.map((c) => c.speaker))].sort(), [0, 1]);
	for (const w of words) assert.ok(cards.some((c) => c.t0 <= w.start + 0.01 && c.t1 >= w.end - 0.01), `word at ${w.start} is in no card`);
	for (let i = 1; i < cards.length; i++) assert.ok(cards[i].t0 >= cards[i - 1].t1 - 0.01, "speech cards do not overlap each other");
	assert.equal(cards[0].role, "question");
});

test("word times that jump back never make a card that ends before it starts", () => {
	// A transcript joined from pieces: the second sentence is timed before the first.
	const say = (text: string, from: number): CardWord[] => text.split(" ").map((t, i) => ({ text: t, start: from + i * 0.4, end: from + i * 0.4 + 0.3 }));
	const words = [...say("We opened the first shop in spring.", 10), ...say("It was a small room near the station.", 4), ...say("Nobody came for a week.", 13)];
	const cards = speechCards(words);
	assert.ok(cards.length >= 1);
	for (const c of cards) assert.ok(c.t1 >= c.t0, `card from ${c.t0} to ${c.t1}`);
	for (const w of words) assert.ok(cards.some((c) => c.t0 <= w.start + 0.01 && c.t1 >= w.end - 0.01), `word at ${w.start} is in no card`);
	for (const l of sequenceLinks({ provider: "p", fileId: "f" }, cards)) assert.ok(l.a.t1 >= l.a.t0 && l.b.t1 >= l.b.t0);
});

test("a long monologue is cut into cards no longer than the limit", () => {
	const long = say(Array.from({ length: 40 }, (_, i) => `Sentence number ${i} goes on for a little while here.`).join(" "), 0);
	const cards = speechCards(long.words, []);
	assert.ok(cards.length > 3);
	for (const c of cards) assert.ok(c.t1 - c.t0 <= 46, `card of ${c.t1 - c.t0}s`);
});

test("a reply is linked to what it answers, and a speaker picking up again is linked too", () => {
	const { words, turns } = interview();
	const cards = speechCards(words, turns);
	const links = sequenceLinks(FILE, cards);
	const responses = links.filter((l) => l.kind === "response");
	assert.ok(responses.length >= 2);
	const first = responses[0];
	assert.equal(first.a.t0, cards[0].t0);
	assert.ok(first.why.length > 0);
	assert.ok(links.every((l) => l.kind === "response" || l.kind === "continues"));
});

test("roles are guessed from the words when no model has read the card", () => {
	assert.equal(guessRole("What made you leave the job?"), "question");
	assert.equal(guessRole("We grew 40 percent in 2023 and added 300 customers."), "number");
	assert.equal(guessRole("Follow us and subscribe to the channel for more."), "cta");
});

test("every second of the file is in a card, and cards of different kinds overlap", () => {
	const { words, turns, end } = interview();
	const overview = {
		durationSec: end + 20,
		stepSec: 2,
		turns,
		captions: [
			{ t: 0, end: 30, caption: "Two people talk at a desk", setting: "office" },
			{ t: 30, end: end + 20, caption: "A street with shop fronts", setting: "street" },
		],
		labels: [{ label: "Acme", kind: "logo", times: [4, 6, 8] }],
		text: [],
	};
	const build = buildCards(FILE, words, overview as never);
	assert.deepEqual(uncovered(build.cards, build.durationSec, 1), []);
	const kinds = new Set(build.cards.map((c) => c.kind));
	assert.ok(kinds.has("speech") && kinds.has("scene") && kinds.has("appearance"));
	const logo = build.cards.find((c) => c.kind === "appearance");
	assert.ok(logo);
	const under = build.cards.filter((c) => c.kind === "speech" && c.t0 < (logo?.t1 ?? 0) && c.t1 > (logo?.t0 ?? 0));
	assert.ok(under.length > 0, "a speech card overlaps the logo card");
	assert.ok(under[0].signposts.some((s) => s.kind === "logo" && s.label === "Acme"), "and is filed under the logo");
	assert.ok(under[0].signposts.some((s) => s.kind === "person"), "and under who is talking");
});

test("a file with speech and no vision index has gap cards for the silence", () => {
	const a = say("Hello there this is the start.", 0);
	const b = say("And this is said much later on.", 60);
	const build = buildCards(FILE, [...a.words, ...b.words], null);
	assert.ok(build.cards.some((c) => c.kind === "gap" && c.t0 < 30 && c.t1 > 30));
	assert.deepEqual(uncovered(build.cards, build.durationSec, 1), []);
});

test("topic signposts meet across wording, and a card key holds its edges", () => {
	assert.equal(signpost("topic", "Pricing pages")?.key, signpost("topic", "the pricing page")?.key);
	assert.ok(signpost("topic", "Pricing pages")?.key);
	assert.notEqual(signpost("topic", "pricing")?.key, signpost("topic", "hiring")?.key);
	const card: Card = { kind: "speech", t0: 1.2, t1: 9.87, signposts: [] };
	assert.equal(cardKey(card), "speech:1200-9870:");
});

test("a label reply is read by position and bad entries are dropped", () => {
	const reply = cardLabelsFromReply(
		{
			cards: [
				{ n: 1, summary: "Asks how the first customers were found", role: "question", topics: ["first customers"] },
				{ n: 2, summary: "Went door to door for three weeks", role: "story", topics: ["first customers", "door to door"] },
				{ n: 9, summary: "out of range", role: "story", topics: [] },
			],
			links: [
				{ from: 1, to: 2, kind: "question_answer" },
				{ from: 2, to: 2, kind: "question_answer" },
				{ from: 1, to: 2, kind: "nonsense" },
			],
		},
		2,
	);
	assert.equal(reply.labels.filter(Boolean).length, 2);
	assert.equal(reply.labels[0]?.role, "question");
	assert.equal(reply.links.length, 1);
	assert.deepEqual([reply.links[0].from, reply.links[0].to], [0, 1]);
});

test("labelling writes summaries, topics and links, and falls back when the model answers badly", async () => {
	const { words, turns } = interview();
	const good = buildCards(FILE, words, { turns } as never).cards;
	const speech = good.filter((c) => c.kind === "speech");
	const result = await labelCards(FILE, good, async () =>
		JSON.stringify({
			cards: speech.map((_, i) => ({ n: i + 1, summary: `Card ${i + 1} in short`, role: i % 2 ? "story" : "question", topics: ["first customers"] })),
			links: [{ from: 1, to: 2, kind: "question_answer" }],
		}),
	);
	assert.equal(result.labelled, speech.length);
	assert.ok(speech.every((c) => c.labelled && c.summary && c.signposts.some((s) => s.kind === "topic")));
	assert.equal(result.links[0].kind, "question_answer");

	const bad = buildCards(FILE, words, { turns } as never).cards;
	const fell = await labelCards(FILE, bad, async () => "not json at all");
	assert.equal(fell.labelled, 0);
	const badSpeech = bad.filter((c) => c.kind === "speech");
	assert.equal(fell.fallback, badSpeech.length);
	assert.ok(badSpeech.every((c) => c.summary && !c.labelled), "no card is left without a summary, and none is marked read");
	assert.equal(heuristicLabels(badSpeech).filter(Boolean).length, badSpeech.length);
});

test("candidates follow the links: a question with its answer is one candidate", () => {
	const { words, turns } = interview();
	const cards = speechCards(words, turns);
	const links = sequenceLinks(FILE, cards);
	const found = cardCandidates(cards, links, { minSec: 8, maxSec: 60 });
	assert.ok(found.length > 0);
	assert.ok(found.some((c) => c.cards.length >= 2 && c.cards[0] === 0), "the opening question leads a candidate");
	for (const c of found) {
		const len = c.spans.reduce((sum, s) => sum + (s.t1 - s.t0), 0);
		assert.ok(len >= 8 - 0.01 && len <= 60 + 0.01, `candidate of ${len}s`);
	}
	const taken = cardCandidates(cards, links, { minSec: 8, maxSec: 60, taken: [{ start_sec: 0, end_sec: 1000 }] });
	assert.equal(taken.length, 0, "stretches already made into clips are left out");
});

test("ideas from cards come back in the shape clip ideas are saved in, with or without the model", async () => {
	const { words, turns } = interview();
	const cards = speechCards(words, turns);
	const links = sequenceLinks(FILE, cards);
	const opts = { minSec: 8, maxSec: 60 };
	const candidates = cardCandidates(cards, links, opts);
	const byModel = await ideasFromCards(
		cards,
		links,
		2,
		async () => JSON.stringify({ picks: [{ candidate: candidates[0].id, title: "Ten customers, door to door", reason: "A question and its full answer.", score: 8, hook: 7 }] }),
		opts,
	);
	assert.equal(byModel.review, "model");
	assert.equal(byModel.ideas.length, 1);
	const idea = byModel.ideas[0];
	assert.equal(idea.madeFrom, "cards");
	assert.equal(idea.detection_method, "llm");
	assert.ok(idea.end_sec > idea.start_sec && idea.text.length > 20 && idea.word_count > 5);
	assert.ok(idea.score > 0 && idea.score <= 1);

	const noModel = await ideasFromCards(cards, links, 2, async () => "{", opts);
	assert.equal(noModel.review, "heuristic");
	assert.ok(noModel.ideas.length > 0);
	assert.equal(noModel.ideas[0].detection_method, "heuristic");
	assert.ok(heuristicCardPicks(cards, candidates, 2).length <= 2);
});

test("a transcript is read the way it is stored, and a build stamp changes when the words do", () => {
	const words = wordsFromTranscriptJson({ words: [{ word: "Hi", start: 0, end: 0.3 }, { text: "there", start: 0.4, end: 0.7 }, { text: "x", start: "no", end: 1 }] });
	assert.equal(words.length, 2);
	const a = buildStamps(words, null);
	const b = buildStamps([...words, { text: "again", start: 1, end: 1.4 }], null);
	assert.notEqual(a.transcript, b.transcript);
	assert.equal(a.vision, "");
	assert.notEqual(buildStamps(words, { captions: [{ t: 0, end: 2, caption: "x" }] } as never).vision, "");
});

test("ideas from cards is off unless a pipeline turns it on", () => {
	assert.equal(normalizePipelineAgent({}).cardIdeas, false);
	assert.equal(normalizePipelineAgent({ cardIdeas: true }).cardIdeas, true);
});

test("a place signpost is the place a setting names, not the whole sentence", () => {
	assert.equal(placeName("Indoor, likely a home office with a 'come home' sign visible behind one man."), "home office");
	assert.equal(placeName("Indoor, likely home offices"), "home offices");
	assert.equal(placeName("Outdoors"), "");
	assert.equal(placeName("A factory floor"), "factory floor");
	assert.equal(placeName("Indoor, a very long description that never names one short place at all"), "");
});

// ─── Cuts ────────────────────────────────────────────────────────────────────

function monologue() {
	// One voice, no pauses: the rules can only cut by length.
	const lines = [
		"We started the company in a garage with two people.",
		"The first product was a folding house that ships on a truck.",
		"Nobody believed it could be built in a factory.",
		"So we built one by hand to prove the idea.",
		"And that's why the first order mattered so much to us.",
		"After that the factory came together quickly.",
		"Today the line builds a house every ninety minutes.",
		"Because every step is the same, the cost keeps falling.",
		"That is the whole plan in one sentence.",
		"Next we want to open a second factory.",
	];
	const words: CardWord[] = [];
	let at = 0;
	for (const line of lines) {
		const said = say(line, at);
		words.push(...said.words);
		at = said.end + 0.1;
	}
	return { words, lines };
}

test("a long say is not cut before a sentence that carries on", () => {
	const { words } = monologue();
	const groups = speechGroups(words, [], { maxSec: 14, minSec: 3 });
	assert.ok(groups.starts.length >= 3, `cut into ${groups.starts.length}`);
	const firstWord = (i: number) => groups.words[groups.sentences[i].i0].text.toLowerCase();
	for (const start of groups.starts.slice(1)) {
		assert.ok(!["so", "and", "because"].includes(firstWord(start)), `a card starts with "${firstWord(start)}"`);
	}
	const cards = cardsOfGroups(groups);
	for (const w of words) assert.ok(cards.some((c) => c.t0 <= w.start + 0.01 && c.t1 >= w.end - 0.01));
});

test("a seam shows the sentences on both sides, and only inside one voice", () => {
	const { words } = monologue();
	const groups = speechGroups(words, [], { maxSec: 14, minSec: 3 });
	const seams = seamsToCheck(groups);
	assert.equal(seams.length, groups.starts.length - 1);
	assert.ok(seams[0].lines.length >= 2 && seams[0].lines.length <= SEAM_WINDOW * 2);
	assert.equal(seams[0].shown[seams[0].cut], groups.starts[1]);
	assert.match(seamPrompt(seams), /--- cut ---/);
	const talk = interview();
	const twoVoices = speechGroups(talk.words, talk.turns);
	for (const seam of seamsToCheck(twoVoices)) {
		const s = twoVoices.sentences;
		assert.equal(s[twoVoices.starts[seam.group] - 1].voice, s[twoVoices.starts[seam.group]].voice, "a change of voice is never a seam");
	}
});

test("a question and its reply stay two cards when the first word is timed far from the rest", () => {
	// Word times as Whisper gave them for a clip on the live site (2026-12-17): "What" ends 1.09 s before "brings",
	// which closes a sentence after it. The cut check then moved the cut to line 2 and left a card that said "What".
	const timed: Array<[string, number, number]> = [["What",0,0.57],["brings",1.66,1.94],["you",1.94,2.08],["downtown",2.08,2.44],["today?",2.44,3],["Lunch",3.5,3.94],["with",3.94,4.12],["an",4.12,4.22],["old",4.22,4.34],["friend.",4.34,4.68],["And",5.5,6],["then",6.28,6.44],["I",6.44,6.72],["am",6.72,6.86],["off",6.86,7.06],["to",7.06,7.2],["the",7.2,7.28],["market",7.28,7.52],["for",7.52,7.78],["flowers.",7.78,8.28]];
	const words: CardWord[] = timed.map(([text, start, end]) => ({ text, start, end }));
	const groups = speechGroups(words);
	assert.deepEqual(cardsOfGroups(groups).map((c) => c.text), ["What brings you downtown today?", "Lunch with an old friend. And then I am off to the market for flowers."]);
	// No voices are known, so the cut after the question is not put to the model.
	assert.deepEqual(seamsToCheck(groups), []);
	// An answer that reaches the server anyway (an older page) moves nothing: the seam as it was asked before.
	const asked = [{ group: 1, shown: [0, 1, 2, 3], cut: 2, lines: [] }];
	for (const start of [1, 2]) {
		const out = applySeamAnswers(groups, asked, [{ seam: 1, start }]);
		assert.equal(out.moved, 0, `line ${start} is not taken`);
		assert.deepEqual(out.groups.starts, groups.starts);
	}

	// With voices known and one speaker asking and answering, the seam is asked, and still cannot move back across the question.
	const oneVoice = speechGroups(words, [[0, 0, 8.3]]);
	const seams = seamsToCheck(oneVoice);
	assert.equal(seams.length, 1);
	assert.equal(applySeamAnswers(oneVoice, seams, [{ seam: 1, start: 2 }]).moved, 0);
	assert.equal(applySeamAnswers(oneVoice, seams, [{ seam: 1, start: 4 }]).moved, 1, "a move forward is still taken");
	assert.equal(applySeamAnswers(oneVoice, seams, [{ seam: 1, start: 0 }]).joined, 1, "one speaker's question and reply can still be joined");
});

test("a move back never leaves a card that is a few words ending at a pause", () => {
	// "So" is timed a second before the rest; the cut sits before "That changed everything."
	const words: CardWord[] = [
		{ text: "So", start: 0, end: 0.3 },
		...say("we rebuilt the whole onboarding flow in a single week.", 1.4).words,
		...say("That changed everything for the team.", 6).words,
	];
	const groups = { ...speechGroups(words), starts: [0, 2] };
	const seams = seamsToCheck(groups);
	assert.equal(seams.length, 1);
	assert.deepEqual(seams[0].shown, [0, 1, 2]);
	assert.equal(applySeamAnswers(groups, seams, [{ seam: 1, start: 2 }]).moved, 0, 'the first card is not left as "So"');
});

test("answers move a cut, join two cards, and are ignored when they cannot be right", () => {
	const { words } = monologue();
	const groups = speechGroups(words, [], { maxSec: 14, minSec: 3 });
	const seams = seamsToCheck(groups);
	const first = seams[0];
	// Move the first cut one sentence earlier.
	const moved = applySeamAnswers(groups, seams, [{ seam: 1, start: first.cut }]);
	assert.equal(moved.moved, 1);
	assert.equal(moved.groups.starts[1], groups.starts[1] - 1);
	assert.equal(moved.groups.starts.length, groups.starts.length);
	// The same line as now changes nothing; a line that is not shown is ignored.
	assert.equal(applySeamAnswers(groups, seams, [{ seam: 1, start: first.cut + 1 }]).moved, 0);
	assert.equal(applySeamAnswers(groups, seams, [{ seam: 1, start: 99 }]).moved, 0);
	// Join the first two cards; too long a join is refused.
	const joined = applySeamAnswers(groups, seams, [{ seam: 1, start: 0 }]);
	assert.equal(joined.joined, 1);
	assert.equal(joined.groups.starts.length, groups.starts.length - 1);
	assert.equal(applySeamAnswers(groups, seams, [{ seam: 1, start: 0 }], 5).joined, 0);
	// Every word is still in a card whatever the answers were.
	const all = applySeamAnswers(groups, seams, seams.map((_, i) => ({ seam: i + 1, start: i % 2 ? 0 : 1 })));
	const cards = cardsOfGroups(all.groups);
	assert.ok(cards.length >= 1);
	for (const w of words) assert.ok(cards.some((c) => c.t0 <= w.start + 0.01 && c.t1 >= w.end - 0.01));
	for (let i = 1; i < all.groups.starts.length; i++) assert.ok(all.groups.starts[i] > all.groups.starts[i - 1]);
});

test("the cut check asks in batches and keeps the rule cuts when the model answers badly", async () => {
	const { words } = monologue();
	const groups = speechGroups(words, [], { maxSec: 14, minSec: 3 });
	const seams = seamsToCheck(groups);
	let calls = 0;
	const good = await refineSpeechGroups(groups, async () => {
		calls += 1;
		return JSON.stringify({ seams: seams.map((s, i) => ({ seam: i + 1, start: s.cut + 1 })) });
	});
	assert.equal(calls, 1);
	assert.equal(good.checked, seams.length);
	assert.equal(good.moved + good.joined, 0);
	assert.deepEqual(good.groups.starts, groups.starts);
	const bad = await refineSpeechGroups(groups, async () => "no");
	assert.equal(bad.skipped, seams.length);
	assert.deepEqual(bad.groups.starts, groups.starts);
	assert.throws(() => seamAnswersFromReply({ seams: [] }, 2));
	assert.equal(seamAnswersFromReply({ seams: [{ seam: 1, start: 2 }, { seam: 7, start: 1 }] }, 2).length, 1);
});

test("checked speech cards are kept as given when the other cards are rebuilt", () => {
	const { words, turns } = interview();
	const checked = speechCards(words, turns).slice(0, 2);
	checked[0].summary = "Asks about the first customers";
	checked[0].signposts.push({ kind: "topic", key: "customer first", label: "first customers" });
	const build = buildCards(FILE, words, { turns } as never, { speech: checked });
	const speech = build.cards.filter((c) => c.kind === "speech");
	assert.equal(speech.length, 2);
	assert.equal(speech[0].summary, "Asks about the first customers");
	assert.ok(speech[0].signposts.some((s) => s.kind === "topic"));
	assert.ok(speech[0].signposts.some((s) => s.kind === "person"), "voice signposts are put back");
	assert.ok(build.cards.some((c) => c.kind === "gap"), "what the kept cards leave is still covered");
});

// ─── People ──────────────────────────────────────────────────────────────────

test("a name read off a video is matched to an avatar's name, and other names are not", () => {
	assert.ok(nameMatch("Marco Bellini", "Marco") > 0);
	assert.ok(nameMatch("Marco Bellini", "Marco from Foldhome.com") > 0);
	assert.equal(nameMatch("Marco Bellini", "Marco Bellini"), 1);
	assert.ok(nameMatch("Marco", "Marco Bellini") > 0);
	assert.equal(nameMatch("Marco Bellini", "Owen Pratt"), 0);
	assert.equal(nameMatch("Marco Bellini", "Speaker 2"), 0);
	assert.equal(nameMatch("", "Marco"), 0);
	assert.deepEqual(nameTokens("Dr. Ana María López, CEO of Acme"), ["ana", "maría", "lópez"]);
});

test("a voice that gives the avatar's name as its own is told from one that names someone else", () => {
	assert.ok(selfIntroduction("Thank you for having me. As you said, my name is Marco and I run the factory.", "Marco Bellini"));
	assert.equal(selfIntroduction("Hello, this is Owen Pratt. I am here with Marco Bellini.", "Marco Bellini"), null);
	assert.equal(selfIntroduction("We talked about houses.", "Marco Bellini"), null);
});

test("names and voices linked to one avatar read as that one person", () => {
	const aliases = new Map([
		["marco", { avatarId: "a1", name: "Marco Bellini" }],
		["voice:HighLevel:f1:0", { avatarId: "a1", name: "Marco Bellini" }],
	]);
	const a = aliasSignpost({ kind: "person", key: "marco", label: "Marco" }, aliases);
	const b = aliasSignpost({ kind: "person", key: "voice:HighLevel:f1:0", label: "Speaker 1" }, aliases);
	assert.equal(a.key, b.key);
	assert.equal(a.key, avatarSignpostKey("a1"));
	assert.equal(b.label, "Marco Bellini");
	const other = { kind: "person" as const, key: "owen pratt", label: "Owen Pratt" };
	assert.equal(aliasSignpost(other, aliases), other);
	const logo = { kind: "logo" as const, key: "marco", label: "Marco" };
	assert.equal(aliasSignpost(logo, aliases), logo, "only people are aliased");
});

// ─── Graph and search ────────────────────────────────────────────────────────

function talkGraph() {
	const { words, turns } = interview();
	const build = buildCards(FILE, words, { turns, labels: [{ label: "Acme", kind: "logo", times: [4, 6, 8] }], captions: [], text: [] } as never);
	const speech = build.cards.filter((c) => c.kind === "speech");
	speech[0].signposts.push({ kind: "topic", key: "customer first", label: "first customers" });
	speech[1].signposts.push({ kind: "topic", key: "customer first", label: "first customers" });
	return { build, speech, graph: buildCardGraph(build.cards, build.links) };
}

test("the graph has a node per speech card and per signpost, and an edge for every way on", () => {
	const { speech, graph } = talkGraph();
	assert.equal(graph.speech.length, speech.length);
	for (const card of speech) assert.ok(graph.nodes.has(cardNodeId(card)));
	const topic = graph.nodes.get(postNodeId({ kind: "topic", key: "customer first" }));
	assert.ok(topic?.type === "signpost" && topic.cards === 2);
	assert.ok(graph.edges.some((e) => e.kind === "response"));
	// Every card but the last leads somewhere in time, by a link or by "next".
	for (let i = 0; i + 1 < speech.length; i++) {
		const from = cardNodeId(speech[i]);
		assert.ok(graph.edges.some((e) => e.from === from && e.to === cardNodeId(speech[i + 1]) && e.kind !== "under"), `card ${i} leads nowhere`);
	}
	assert.ok(![...graph.nodes.values()].some((n) => n.type === "signpost" && n.post.kind === "text"));
});

test("one step from a card is what leads in, what follows, and its signposts; from a signpost, its cards", () => {
	const { speech, graph } = talkGraph();
	const second = neighbourhood(graph, cardNodeId(speech[1]));
	assert.ok(second);
	assert.ok(second.before.some((n) => n.node.id === cardNodeId(speech[0])));
	assert.ok(second.after.length > 0);
	assert.ok(second.posts.some((n) => n.node.type === "signpost" && n.node.post.label === "first customers"));
	const topic = neighbourhood(graph, postNodeId({ kind: "topic", key: "customer first" }), { max: 1, page: 1 });
	assert.ok(topic);
	assert.equal(topic.total, 2);
	assert.equal(topic.cards.length, 1);
	assert.equal(topic.cards[0].node.id, cardNodeId(speech[1]), "the second page holds the second card");
	assert.equal(neighbourhood(graph, "c:nope"), null);
});

test("the card at a time is the one playing, or the nearest", () => {
	const { speech, graph } = talkGraph();
	assert.equal(cardAt(graph, speech[1].t0 + 0.5), cardNodeId(speech[1]));
	assert.equal(cardAt(graph, 99999), cardNodeId(speech[speech.length - 1]));
	assert.ok(graphSignposts(graph, ["topic"]).some((p) => p.post.label === "first customers"));
	assert.equal(graphSignposts(graph)[0].post.kind, "topic");
});

test("searching cards matches every word against what was said, the summary and the signposts", () => {
	const { build, speech } = talkGraph();
	speech[1].summary = "Went door to door for three weeks";
	assert.ok(searchCards(build.cards, { q: "door weeks", kinds: ["speech"] }).includes(speech[1]));
	assert.equal(searchCards(build.cards, { q: "door spaceship" }).length, 0);
	assert.ok(searchCards(build.cards, { q: "acme", kinds: ["speech"] }).length > 0, "a signpost's name finds its cards");
	assert.ok(searchCards(build.cards, { kinds: ["speech"], role: "question" }).every((c) => c.role === "question"));
	const under = searchCards(build.cards, { kinds: ["speech"], post: postNodeId({ kind: "topic", key: "customer first" }) });
	assert.equal(under.length, 2);
	const all = searchCards(build.cards);
	for (let i = 1; i < all.length; i++) assert.ok(all[i].t0 >= all[i - 1].t0);
});

test("topics are read off the transcript: names the first time, subjects that come back", () => {
	const texts = [
		"Hello, this is Owen. I am here with Marco Bellini from Foldhome to talk about the factory.",
		"We're setting up the plant in Las Vegas. You're going to see materials costs go up.",
		"Yeah, the materials costs have gone up since those numbers. Foldhome is doing fine though.",
		"I think Tesla did the same thing with their factory, and it worked.",
	];
	const found = mentionsOf(texts);
	const labels = found.map((m) => m.label);
	assert.ok(labels.includes("Marco Bellini"), "a full name is one topic");
	assert.ok(labels.includes("Las Vegas"), "a short word inside a name stays in it");
	assert.ok(labels.includes("Tesla"));
	assert.deepEqual(found.find((m) => m.label === "Foldhome")?.cards, [0, 2]);
	assert.deepEqual(found.find((m) => m.label === "materials costs")?.cards, [1, 2], "two words said together in two cards");
	assert.ok(labels.includes("factory"), "a word that comes back");
	assert.ok(!labels.some((l) => /^(hello|yeah|you're|we're|costs|materials|plant|owen said)$/i.test(l)), `no filler, no contraction, no half of a pair: ${labels.join(", ")}`);
	assert.ok(!labels.includes("Hello") && !labels.includes("Yeah") && !labels.includes("We're"), "a capital that opens a sentence is not a name");
	const per = cardMentions(texts);
	assert.ok(per[0].includes("Marco Bellini") && per[0].includes("Foldhome"));
	assert.ok(per.every((p) => p.length <= 4));
	assert.deepEqual(mentionsOf([]), []);
	assert.deepEqual(mentionsOf(["HELLO THIS IS ALL IN CAPITALS FROM FOLDHOME", "MORE CAPITALS ABOUT TESLA HERE"]).filter((m) => /[A-Z]{2}/.test(m.label)), [], "a transcript in capitals has no names to read");
});

test("a speech card is filed under what it says before what is on screen, and never under the furniture", () => {
	const a = say("We opened the Foldhome factory in Las Vegas last spring.", 0);
	const b = say("The Foldhome factory ships a house in a day.", a.end + 3);
	const overview = {
		durationSec: b.end,
		stepSec: 2,
		captions: [{ t: 0, end: b.end, caption: "A man talks in an office", setting: "Indoor, a dimly lit modern office" }],
		labels: [
			{ kind: "object", label: "potted plant", count: 9, times: [0, 2, 4, 6, 8] },
			{ kind: "logo", label: "Acme", count: 4, times: [0, 2, 4] },
		],
	};
	const build = buildCards(FILE, [...a.words, ...b.words], overview as never);
	const speech = build.cards.filter((c) => c.kind === "speech");
	assert.equal(speech.length, 2);
	assert.equal(speech[0].signposts[0].kind, "topic", "what is said comes first");
	assert.ok(speech.every((c) => c.signposts.some((s) => s.kind === "topic" && s.label === "Foldhome")));
	assert.ok(speech[0].signposts.some((s) => s.kind === "topic" && s.label === "Las Vegas"));
	assert.ok(speech[0].signposts.some((s) => s.kind === "logo" && s.label === "Acme"), "a logo on screen is still a signpost");
	assert.ok(!speech.some((c) => c.signposts.some((s) => s.kind === "object")), "a plant in the room is not");
	assert.ok(build.cards.some((c) => c.kind === "appearance" && c.label === "potted plant"), "it keeps its own in-frame card");
	assert.ok(speech.every((c) => c.signposts.some((s) => s.kind === "place" && s.label === "office")), "the place without how it is lit");
	const graph = buildCardGraph(build.cards, build.links);
	assert.equal(graphSignposts(graph)[0].post.kind, "topic", "topics lead the list of signposts");
	const posts = neighbourhood(graph, cardNodeId(speech[0]))?.posts ?? [];
	assert.equal(posts[0].node.type === "signpost" && posts[0].node.post.kind, "topic");
});

test("a place that is only how a room looks is no place", () => {
	assert.equal(placeName("Indoor, bright"), "");
	assert.equal(placeName("A dimly lit room"), "");
	assert.equal(placeName("Indoor, modern office with plants"), "office");
	assert.equal(placeName("A well-lit kitchen"), "kitchen");
});

test("a change of rules cuts the cards again but keeps the same words the same words", () => {
	const words = say("one two three", 0).words;
	const stamp = buildStamps(words, null).transcript;
	assert.match(stamp, /^3:\d+:\d+$/);
});
