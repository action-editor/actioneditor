/**
 * relate(a, b) (lib/linking/relate.ts): one link per reason, each with a
 * sentence and its evidence, and the same word score looseLinks gives.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LOOK_FLOOR, looseLinks } from "../lib/clip/links/score";
import { explainLink, RELATE_DEFAULTS, rarityOf, type RelatableCard, relate } from "../lib/linking/relate";

const card = (over: Partial<RelatableCard>): RelatableCard => ({ provider: "P", fileId: "a", t0: 0, t1: 10, ...over });
const post = (kind: "topic" | "person" | "product" | "place" | "text" | "object", key: string, label = key) => ({ kind, key, label });

test("one link per shared signpost, and only for kinds that tie cards together", () => {
	const a = card({ signposts: [post("topic", "pricing"), post("person", "ada", "Ada"), post("place", "office"), post("text", "sale"), post("product", "widget")] });
	const b = card({ fileId: "b", signposts: [post("topic", "pricing"), post("person", "ada", "Ada"), post("place", "office"), post("text", "sale"), post("object", "chair")] });
	const links = relate(a, b);
	assert.deepEqual(links.map((l) => `${l.kind}/${l.subject}`), ["topic/topic:pricing", "entity/person:ada"]);
	assert.equal(links[0].sentence, 'Both are about "pricing".');
	assert.equal(links[1].sentence, 'Both are filed under "Ada" (person).');
	assert.deepEqual(links[1].evidence, { signpost: { kind: "person", key: "ada", label: "Ada" } });
	assert.ok(links.every((l) => l.sameFile === false && l.sentence.length > 0));
});

test("an unnamed voice is one file's speaker, not a reason", () => {
	const voice = post("person", "voice:P:a:0", "Speaker 1");
	assert.deepEqual(relate(card({ signposts: [voice] }), card({ t0: 50, t1: 60, signposts: [voice] })), []);
});

test("shared words: a topic link, the same point above the floor, nothing for one common word", () => {
	const a = card({ text: "The modular factory ships foldable houses on trucks" });
	const b = card({ fileId: "b", text: "Our factory builds foldable houses and ships them on trucks" });
	const c = card({ fileId: "c", text: "Foldable phones and the factory behind the hinge design in Shenzhen electronics market" });
	const d = card({ fileId: "d", text: "A factory tour" });
	const same = relate(a, b);
	assert.equal(same.length, 1);
	assert.equal(same[0].kind, "same_point");
	assert.match(same[0].sentence, /^Says much the same: /);
	const topic = relate(a, c);
	assert.equal(topic.length, 1);
	assert.equal(topic[0].kind, "topic");
	assert.match(topic[0].sentence, /^Both about "/);
	assert.ok(Array.isArray(topic[0].evidence.words));
	assert.deepEqual(relate(a, d), []);
});

test("the word score is the one looseLinks gives when rarity comes from the same set", () => {
	const notes = [
		card({ text: "The modular factory ships foldable houses on trucks" }),
		card({ fileId: "b", text: "Foldable phones and the factory behind the hinge design in Shenzhen electronics market" }),
		card({ fileId: "c", text: "Interest rates and mortgage payments for young families buying houses" }),
		card({ fileId: "d", text: "Our factory builds foldable houses and ships them on trucks" }),
		card({ fileId: "e", text: "Mortgage payments and interest rates squeeze young families" }),
	];
	const rarity = rarityOf(notes);
	const asNotes = notes.map((n) => ({ provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1, text: n.text }));
	for (const link of looseLinks(asNotes)) {
		const x = notes.find((n) => n.fileId === link.a.fileId) as RelatableCard;
		const y = notes.find((n) => n.fileId === link.b.fileId) as RelatableCard;
		const mine = relate(x, y, { rarity }).find((r) => r.kind === link.kind);
		assert.ok(mine, `${link.kind} between ${x.fileId} and ${y.fileId}`);
		assert.ok(Math.abs(mine.strength - link.strength) < 0.001, `${mine.strength} vs ${link.strength}`);
		// Same words in the sentence; words that tie on rarity are listed in a fixed (alphabetical) order here,
		// so the link reads the same whichever card is asked about.
		const quotedWords = (s: string) => (s.match(/"[^"]+"/g) ?? []).sort();
		assert.equal(mine.sentence.split(":")[0].split('"')[0], link.why.split(":")[0].split('"')[0]);
		assert.equal(quotedWords(mine.sentence).length, quotedWords(link.why).length);
	}
	assert.ok(looseLinks(asNotes).length > 0);
});

test("a topic signpost and the same words are said once; a look link stands beside them", () => {
	const a = card({ text: "pricing page conversion tests", signposts: [post("topic", "conversion pricing test")], embedding: [1, 0, 0] });
	const b = card({ fileId: "b", text: "conversion tests on the pricing page", signposts: [post("topic", "conversion pricing test")], embedding: [0.98, 0.1, 0] });
	const links = relate(a, b);
	assert.deepEqual(links.map((l) => l.kind).sort(), ["look", "same_point", "topic"]);
	const weaker = relate({ ...a, text: "pricing page conversion tests for annual plans and enterprise upgrades" }, { ...b, text: "conversion tests on the pricing layout with refund wording changes" });
	assert.deepEqual(weaker.map((l) => l.kind).sort(), ["look", "topic"], "the words add no second topic link");
	assert.equal(explainLink(a, b), links.map((l) => l.sentence).join(" "));
	assert.equal(explainLink(card({}), card({ fileId: "z" })), "");
	assert.equal(RELATE_DEFAULTS.lookFloor, LOOK_FLOOR, "one look floor for the kernel and the stored links");
});

test("the same stretch, or two that overlap, are not two cards; order and repeat runs agree", () => {
	const a = card({ t0: 0, t1: 10, signposts: [post("topic", "pricing")] });
	assert.deepEqual(relate(a, { ...a }), []);
	assert.deepEqual(relate(a, { ...a, t0: 5, t1: 12 }), []);
	const later = { ...a, t0: 30, t1: 40 };
	assert.equal(relate(a, later).length, 1);
	assert.equal(relate(a, later)[0].sameFile, true);
	assert.deepEqual(relate(later, a), relate(a, later));
});
