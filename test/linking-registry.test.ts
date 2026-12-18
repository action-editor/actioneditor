/**
 * The registry of kinds (lib/linking/registry.ts): the rules that were spread
 * over the cards and links code are the same rules, now read from one table.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EDGE_LABEL } from "../lib/cards/graph";
import { CARD_KINDS, SIGNPOST_KINDS as CARD_SIGNPOST_KINDS, signpostKey } from "../lib/cards/types";
import { LINK_KINDS as OLD_LINK_KINDS } from "../lib/clip/links/types";
import {
	HUB_SIGNPOST_KINDS,
	isUnnamedVoice,
	LINK_KINDS,
	LINKS,
	NODE_SIGNPOST_KINDS,
	SIGNPOST_KINDS,
	SIGNPOSTS,
	TYPED_LINK_KINDS,
	typedLinkText,
} from "../lib/linking/registry";

test("the kinds are the ones the database allows, under their old names too", () => {
	assert.deepEqual([...CARD_KINDS], ["speech", "scene", "appearance", "text", "gap"]);
	assert.deepEqual([...SIGNPOST_KINDS], ["person", "topic", "product", "logo", "object", "place", "text"]);
	assert.deepEqual(
		[...LINK_KINDS],
		["topic", "entity", "speaker", "look", "question_answer", "claim_proof", "setup_payoff", "same_point", "contradiction", "response", "continues"],
	);
	assert.equal(CARD_SIGNPOST_KINDS, SIGNPOST_KINDS);
	assert.equal(OLD_LINK_KINDS, LINK_KINDS);
	assert.deepEqual(Object.keys(SIGNPOSTS).sort(), [...SIGNPOST_KINDS].sort());
	assert.deepEqual(Object.keys(LINKS).sort(), [...LINK_KINDS].sort());
});

test("signposts: which are hubs, which get a node, which tie cards together", () => {
	assert.deepEqual([...HUB_SIGNPOST_KINDS].sort(), ["logo", "person", "place", "product", "topic"]);
	assert.deepEqual([...NODE_SIGNPOST_KINDS], ["topic", "person", "product", "logo", "place", "object"]);
	assert.deepEqual(SIGNPOST_KINDS.filter((k) => SIGNPOSTS[k].relates), ["person", "topic", "product", "logo"]);
	assert.deepEqual(SIGNPOST_KINDS.filter((k) => !SIGNPOSTS[k].chip), ["text"]);
	assert.equal(signpostKey("topic", "Pricing pages"), signpostKey("topic", "page pricing"));
	assert.equal(signpostKey("place", "Home offices"), signpostKey("place", "home office"));
	assert.notEqual(signpostKey("product", "Pricing pages"), signpostKey("product", "page pricing"));
	assert.ok(isUnnamedVoice({ kind: "person", key: "voice:SharedStorage:abc:0" }));
	assert.ok(isUnnamedVoice({ key: "voice:x:y:1" }));
	assert.ok(!isUnnamedVoice({ kind: "person", key: "avatar:1" }));
	assert.ok(!isUnnamedVoice({ kind: "topic", key: "voice:over" }));
});

test("links: which lead, what they are called, and every typed kind explains itself", () => {
	assert.deepEqual(LINK_KINDS.filter((k) => LINKS[k].leads), ["question_answer", "claim_proof", "setup_payoff", "response"]);
	assert.deepEqual(LINK_KINDS.filter((k) => LINKS[k].pair), ["question_answer", "claim_proof", "setup_payoff", "response"]);
	for (const kind of TYPED_LINK_KINDS) {
		assert.equal(LINKS[kind].origin, "typed");
		assert.ok(LINKS[kind].fromFirst && LINKS[kind].ofBoth && LINKS[kind].ask, `${kind} has its three sentences`);
	}
	assert.equal(typedLinkText("fromFirst").claim_proof, "Makes the claim this backs up.");
	assert.equal(typedLinkText("ofBoth").contradiction, "The second says the opposite of the first.");
	assert.equal(EDGE_LABEL.question_answer, "Question → answer");
	assert.equal(EDGE_LABEL.continues, "Carries on");
	assert.equal(EDGE_LABEL.next, "Next");
	assert.equal(EDGE_LABEL.under, "");
	for (const kind of LINK_KINDS) assert.ok(LINKS[kind].label, `${kind} has a name`);
});

test("the old per-kind tables are gone, and the registry has no server imports", () => {
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	assert.ok(!/const (EXPLAIN|WHY): Record/.test(read("lib/clip/links/typed.ts")));
	assert.ok(!/const LINK_WHY/.test(read("lib/cards/label.ts")));
	assert.ok(!/const (LEADS|LINK_WORDS)/.test(read("lib/cards/ideas.ts")));
	assert.ok(!/startsWith\("voice:"\)/.test(read("lib/cards/store.ts") + read("lib/cards/graph.ts") + read("lib/cards/people.ts")));
	assert.ok(!/^import /m.test(read("lib/linking/registry.ts")), "the registry imports nothing");
});
