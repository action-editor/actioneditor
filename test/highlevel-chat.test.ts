/**
 * "Ask our team": who may ask, when the
 * Director offers it, what reaches HighLevel and which webhooks are replies.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeQuestion, htmlToText, isMessageEvent, readTeamReply } from "../integrations/highlevel-chat/events";
import { factUpdate, latestPair } from "../integrations/highlevel-chat/learning";
import { matchHelpFacts } from "../lib/help/knowledge";
import { learnedFactMatches, normalizeMatchWords, parseLearnedFacts, setLearnedHelpFacts, suggestMatchWords } from "../lib/help/learned";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { couldNotAnswer, supportAccess, supportLevelFromFeatures, wantsPerson } from "../lib/support-chat/access";
import { chatWidgetIdFrom } from "../lib/support-chat/widget";

test("off by default, and off hides it from everyone", () => {
	assert.equal(SITE_SETTING_DEFAULTS.supportChat, "off");
	for (const level of ["guest", "free", "paid", "team"] as const) {
		assert.deepEqual(supportAccess("off", level, true), { can: false, why: "hidden" });
	}
});

test("members: any account asks, a guest is asked to sign up", () => {
	assert.deepEqual(supportAccess("members", "free", true), { can: true });
	assert.deepEqual(supportAccess("members", "team", true), { can: true });
	assert.deepEqual(supportAccess("members", "guest", true), { can: false, why: "sign_up" });
});

test("paid and team: lower levels see an upgrade, or nothing when the invite is off", () => {
	assert.deepEqual(supportAccess("paid", "paid", true), { can: true });
	assert.deepEqual(supportAccess("paid", "team", true), { can: true });
	assert.deepEqual(supportAccess("paid", "free", true), { can: false, why: "upgrade", needs: "paid" });
	assert.deepEqual(supportAccess("paid", "guest", true), { can: false, why: "sign_up", needs: "paid" });
	assert.deepEqual(supportAccess("team", "paid", true), { can: false, why: "upgrade", needs: "team" });
	assert.deepEqual(supportAccess("team", "team", true), { can: true });
	assert.deepEqual(supportAccess("team", "free", false), { can: false, why: "hidden" });
	assert.deepEqual(supportAccess("members", "guest", false), { can: false, why: "hidden" });
});

test("plan level from features", () => {
	assert.equal(supportLevelFromFeatures([]), "free");
	assert.equal(supportLevelFromFeatures(null), "free");
	assert.equal(supportLevelFromFeatures(["cloud_compute", "comfy"]), "paid");
	assert.equal(supportLevelFromFeatures(["cloud_compute"]), "paid");
	assert.equal(supportLevelFromFeatures(["cloud_compute", "comfy", "team_share"]), "team");
});

test("site settings parse", () => {
	assert.equal(parseSiteSetting("supportChat", "team"), "team");
	assert.equal(parseSiteSetting("supportChat", "everyone"), undefined);
	assert.equal(parseSiteSetting("supportChatInvite", false), false);
	assert.equal(parseSiteSetting("supportChatLocationId", "testSharedLocation01"), "testSharedLocation01");
	assert.equal(parseSiteSetting("supportChatLocationId", ""), null);
	assert.equal(parseSiteSetting("supportChatLocationId", "bad id!"), undefined);
	assert.equal(parseSiteSetting("supportChatProviderId", "6752abc0f1e2d3c4b5a69788"), "6752abc0f1e2d3c4b5a69788");
	assert.equal(parseSiteSetting("supportChatDailyLimit", 10), 10);
	assert.equal(parseSiteSetting("supportChatDailyLimit", 0), 0);
	assert.equal(parseSiteSetting("supportChatDailyLimit", -1), undefined);
	assert.equal(parseSiteSetting("supportChatEmailAway", false), false);
	assert.equal(parseSiteSetting("supportChatEmailAway", "no"), undefined);
	assert.equal(SITE_SETTING_DEFAULTS.supportChatEmailAway, true);
	assert.equal(parseSiteSetting("supportChatDailyLimit", 101), undefined);
	assert.equal(parseSiteSetting("supportChatDailyLimit", 2.5), undefined);
});

test("asking for a person", () => {
	assert.ok(wantsPerson("can I talk to a human please"));
	assert.ok(wantsPerson("I want to speak with someone"));
	assert.ok(wantsPerson("how do I contact support"));
	assert.ok(wantsPerson("customer service"));
	assert.ok(!wantsPerson("make the person in the video talk"));
	assert.ok(!wantsPerson("add a human figure to slide 2"));
});

test("a reply that could not answer", () => {
	assert.ok(couldNotAnswer("I don't know how billing works for teams."));
	assert.ok(couldNotAnswer("I'm not sure about that."));
	assert.ok(couldNotAnswer("I can't help with refunds."));
	assert.ok(couldNotAnswer("Lo siento, no sé la respuesta."));
	assert.ok(couldNotAnswer("申し訳ありませんが、わかりません。"));
	assert.ok(!couldNotAnswer("Done: the title is now red."));
	assert.ok(!couldNotAnswer("You can find it under Export."));
});

test("the question as HighLevel shows it", () => {
	const body = composeQuestion("  How do I cancel?  ", {
		plan: "Paid",
		site: "www.actioneditor.com",
		page: "/workspace/media/editor/abc?x=1",
		directorReply: "I don't   know.",
	});
	assert.equal(
		body,
		'How do I cancel?\n\n— Sent from the AI Director\nPlan: Paid · Site: www.actioneditor.com\nPage: /workspace/media/editor/abc\nThe AI Director said: "I don\'t know."',
	);
	assert.equal(composeQuestion("   ", { plan: "Free", site: "x" }), null);
	const long = composeQuestion("q", { plan: "Free", site: "x", directorReply: "a".repeat(700) });
	assert.ok(long?.endsWith(`${"a".repeat(600)}…"`));
});

test("team replies from webhooks", () => {
	const provider = readTeamReply({
		contactId: "c1",
		locationId: "loc1",
		messageId: "m1",
		conversationProviderId: "prov",
		type: "Custom",
		message: "Here is how.",
	});
	assert.deepEqual(provider, {
		locationId: "loc1",
		contactId: "c1",
		conversationId: null,
		messageId: "m1",
		body: "Here is how.",
		channel: "Custom",
		viaProvider: true,
	});
	const staff = readTeamReply({
		type: "OutboundMessage",
		direction: "outbound",
		locationId: "loc1",
		contactId: "c1",
		conversationId: "conv1",
		messageId: "m2",
		userId: "staff1",
		messageType: "TYPE_LIVE_CHAT",
		body: "Hi!",
	});
	assert.equal(staff?.body, "Hi!");
	assert.equal(staff?.viaProvider, false);
	assert.equal(staff?.conversationId, "conv1");
	// Workflow and campaign messages, and messages with no staff member, are not answers.
	const base = { type: "OutboundMessage", locationId: "l", contactId: "c", messageId: "m", body: "Sale!" };
	assert.equal(readTeamReply({ ...base, userId: "u", source: "workflow" }), null);
	assert.equal(readTeamReply(base), null);
	assert.equal(readTeamReply({ ...base, type: "InboundMessage", userId: "u" }), null);
	assert.equal(readTeamReply({ type: "INSTALL", appId: "x" }), null);
	// An email reply is read as text.
	const email = readTeamReply({ ...base, userId: "u", messageType: "Email", body: "<p>Hello&nbsp;there</p><p>Second</p>" });
	assert.equal(email?.body, "Hello there\nSecond");
	// An email typed in the HighLevel inbox: `emailMessageId`, no `messageId` (a real webhook body, trimmed).
	const inboxEmail = readTeamReply({
		type: "OutboundMessage",
		locationId: "loc1",
		body: "<html><head><style>.ProseMirror > p.custom-newline { margin: 0 }</style></head><body><p>Test Reply</p></body></html>",
		contactId: "c1",
		conversationId: "conv1",
		direction: "outbound",
		messageType: "Email",
		userId: "u1",
		emailMessageId: "em1",
		threadId: "t1",
		subject: "Test Subject...",
		source: "app",
	});
	assert.equal(inboxEmail?.messageId, "em1");
	assert.equal(inboxEmail?.body, "Test Reply");
	assert.equal(inboxEmail?.channel, "Email");
	// An internal comment is a note for the team, not an answer (a real webhook body, trimmed).
	const comment = {
		type: "OutboundMessage",
		locationId: "loc1",
		body: "Test as an internal comment.",
		contactId: "c1",
		conversationId: "conv1",
		messageType: "InternalComment",
		messageTypeString: "TYPE_INTERNAL_COMMENT",
		messageTypeId: 37,
		messageId: "ic1",
		userId: "u1",
		source: "app",
		contentType: "text/plain",
	};
	assert.equal(readTeamReply(comment), null);
	assert.equal(readTeamReply({ ...comment, messageType: undefined }), null);
});

test("message events are told apart from install events", () => {
	assert.ok(isMessageEvent({ type: "OutboundMessage" }));
	assert.ok(isMessageEvent({ type: "InboundMessage" }));
	assert.ok(isMessageEvent({ conversationProviderId: "p", type: "SMS" }));
	assert.ok(!isMessageEvent({ type: "INSTALL" }));
	assert.ok(!isMessageEvent(null));
	assert.equal(htmlToText("a<br>b &amp; c"), "a\nb & c");
});

test("learned facts: match words", () => {
	assert.deepEqual(suggestMatchWords("How do I export my video with captions burned in?"), ["export", "captions", "burned"]);
	assert.deepEqual(suggestMatchWords("hi, can you help?"), []);
	assert.deepEqual(normalizeMatchWords([" Export ", "export", "a", "captions!", "vidéo"]), ["export", "vidéo"]);
	const fact = { matchWords: ["export", "captions"] };
	assert.ok(learnedFactMatches(fact, "Exporting a clip with Captions on"));
	assert.ok(!learnedFactMatches(fact, "export a clip"));
	assert.ok(!learnedFactMatches(fact, "reexport captions"), "a word must start a word");
	assert.ok(!learnedFactMatches({ matchWords: [] }, "anything"));
	assert.ok(learnedFactMatches({ matchWords: ["vidéo"] }, "Une vidéo, s'il vous plaît"));
});

test("learned facts: page list and the Director's matcher", () => {
	const facts = parseLearnedFacts({
		facts: [
			{ id: "f1", question: "q", answer: "Use Export → Fast.", matchWords: ["fast", "export"] },
			{ id: "f2", question: "q", answer: "no words", matchWords: [] },
			{ id: "f3", answer: "", matchWords: ["x1"] },
			null,
		],
	});
	assert.deepEqual(facts.map((f) => f.id), ["f1"]);
	setLearnedHelpFacts(facts);
	try {
		assert.deepEqual(matchHelpFacts("how does fast export work").map((f) => f.id), ["learned:f1"]);
		assert.equal(matchHelpFacts("how does fast export work")[0].answer, "Use Export → Fast.");
		assert.deepEqual(matchHelpFacts("what is ripple delete").map((f) => f.id), ["delete-vs-ripple"]);
	} finally {
		setLearnedHelpFacts([]);
	}
});

test("learned facts: the question and reply a thread suggests", () => {
	const m = (id: string, direction: "in" | "out", body: string) => ({ id, direction, body, created_at: `2026-12-11T00:0${id}:00Z` });
	assert.equal(latestPair([m("1", "in", "q1")]), null);
	const pair = latestPair([m("1", "in", "q1"), m("2", "out", "a"), m("3", "out", "b "), m("4", "in", "q2")]);
	assert.equal(pair?.question.body, "q1");
	assert.equal(pair?.reply.body, "a\n\nb");
	assert.deepEqual(pair?.reply.ids, ["2", "3"]);
	assert.equal(latestPair([m("1", "in", "q1"), m("2", "out", "a"), m("3", "in", "q2"), m("4", "out", "c")])?.question.body, "q2");
});

test("learned facts: admin edits", () => {
	const now = "2026-12-11T00:00:00Z";
	assert.deepEqual(factUpdate({ status: "approved" }, now), { status: "approved", approved_at: now, updated_at: now });
	assert.deepEqual(factUpdate({ status: "suggested" }, now), { status: "suggested", approved_at: null, updated_at: now });
	assert.deepEqual(factUpdate({ matchWords: ["Export", 3, "x"] }, now), { match_words: ["export"], updated_at: now });
	assert.equal(typeof factUpdate({ answer: " " }, now), "string");
	assert.equal(typeof factUpdate({ answer: "x".repeat(701) }, now), "string");
	assert.equal(typeof factUpdate({ status: "gone" }, now), "string");
	assert.equal(typeof factUpdate({}, now), "string");
});

test("landing chat widget: the id from the setting or HighLevel's snippet", () => {
	assert.equal(SITE_SETTING_DEFAULTS.supportChatWidgetId, null);
	assert.equal(parseSiteSetting("supportChatWidgetId", "66f1a2b3c4d5e6f708192a3b"), "66f1a2b3c4d5e6f708192a3b");
	assert.equal(parseSiteSetting("supportChatWidgetId", ""), null);
	assert.equal(parseSiteSetting("supportChatWidgetId", "<script>"), undefined);
	assert.equal(chatWidgetIdFrom(" 66f1a2b3c4d5e6f708192a3b "), "66f1a2b3c4d5e6f708192a3b");
	const snippet =
		'<script src="https://widgets.leadconnectorhq.com/loader.js" data-resources-url="https://widgets.leadconnectorhq.com/chat-widget/loader.js" data-widget-id="66f1a2b3c4d5e6f708192a3b"></script>';
	assert.equal(chatWidgetIdFrom(snippet), "66f1a2b3c4d5e6f708192a3b");
	assert.equal(chatWidgetIdFrom("<div data-chat-widget data-widget-id='abc_DEF-12345'></div>"), "abc_DEF-12345");
	assert.equal(chatWidgetIdFrom("hello there"), null);
	assert.equal(chatWidgetIdFrom(""), null);
});
