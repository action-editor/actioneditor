/**
 * Bulleted lists in the text block (lib/pages/links.ts textSegments): which
 * lines are a list, how the page draws them (components/pages/block-views.tsx),
 * and the rich text box's round trip for them (lib/pages/rich-text.ts).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BLOCK_VIEWS } from "../components/pages/block-views";
import { textSegments } from "../lib/pages/links";
import { docToText, type RichNode, textToDoc } from "../lib/pages/rich-text";

const richTrip = (text: string) => docToText(JSON.parse(JSON.stringify(textToDoc(text))) as RichNode);
const draw = (text: string) => renderToStaticMarkup(createElement(() => BLOCK_VIEWS.text({ id: "t", props: { title: "", text, links: "auto" }, context: {} as never })));

test("which lines are a list", () => {
	assert.deepEqual(textSegments("- one\n- two"), [{ kind: "list", text: "- one\n- two", items: ["one", "two"] }]);
	// One "- " line alone is a list of one; among ordinary lines it stays a line, as it always looked.
	assert.deepEqual(textSegments("- only"), [{ kind: "list", text: "- only", items: ["only"] }]);
	assert.deepEqual(textSegments("Price\n- 5 dollars\nper month"), [{ kind: "lines", text: "Price\n- 5 dollars\nper month" }]);
	assert.deepEqual(textSegments("We offer:\n- editing\n- captions\nAsk us."), [
		{ kind: "lines", text: "We offer:" },
		{ kind: "list", text: "- editing\n- captions", items: ["editing", "captions"] },
		{ kind: "lines", text: "Ask us." },
	]);
	// Not items: no space after the dash, nothing after it, a long dash, a number.
	for (const line of ["-no space", "- ", "-", "— dash", "-5 degrees", "1. first"]) assert.deepEqual(textSegments(`${line}\n${line}`), [{ kind: "lines", text: `${line}\n${line}` }], line);
	assert.deepEqual(textSegments("  - indented\n-   spaced"), [{ kind: "list", text: "  - indented\n-   spaced", items: ["indented", "spaced"] }]);
});

test("the page draws a real list, with bold and links in its items", () => {
	const html = draw("Intro:\n- **Fast** export\n- See [docs](/developers)\n\nAfter.");
	assert.match(html, /<p>Intro:<\/p><ul><li><strong>Fast<\/strong> export<\/li><li>See <a href="\/developers">docs<\/a><\/li><\/ul><p>After\.<\/p>/);
	assert.doesNotMatch(draw("Price\n- 5 dollars"), /<ul>/);
});

test("lists round-trip through the rich text box unchanged", () => {
	const cases = [
		"- one\n- two",
		"- only",
		"We offer:\n- editing\n- **captions** and [links](/press)\nAsk us.",
		"Intro\n\n- a\n- b\n\n\nEnd",
		"  - indented\n-   spaced",
		"Price\n- 5 dollars\nper month",
	];
	for (const text of cases) assert.equal(richTrip(text), text, text);
	const doc = textToDoc("We offer:\n- editing\n- captions");
	assert.deepEqual(
		doc.content?.map((n) => n.type),
		["paragraph", "bulletList"],
	);
});

test("what the box saves for a list made or changed in it", () => {
	// A list made from scratch (Tiptap's own nodes, no source): "- " lines, apart from the paragraph by a blank line.
	const made: RichNode = {
		type: "doc",
		content: [
			{ type: "paragraph", content: [{ type: "text", text: "Why:" }] },
			{
				type: "bulletList",
				content: [
					{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "fast", marks: [{ type: "bold" }] }] }] },
					// A line break inside an item, and a nested list: one level on the page.
					{
						type: "listItem",
						content: [
							{ type: "paragraph", content: [{ type: "text", text: "two" }, { type: "hardBreak" }, { type: "text", text: "lines" }] },
							{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "nested" }] }] }] },
						],
					},
					{ type: "listItem", content: [{ type: "paragraph" }] },
				],
			},
		],
	};
	assert.equal(docToText(made), "Why:\n\n- **fast**\n- two lines\n- nested");
	// An item added to a list read from the text: the changed list is set apart by blank lines, which the page draws the same.
	const doc = textToDoc("We offer:\n- editing\n- captions\nAsk us.");
	const list = doc.content?.[1];
	assert.ok(list?.content);
	list.content.push({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "voices" }] }] });
	const saved = docToText(doc);
	assert.equal(saved, "We offer:\n\n- editing\n- captions\n- voices\n\nAsk us.");
	assert.equal(draw(saved), draw("We offer:\n- editing\n- captions\n- voices\nAsk us."));
	// A list of one made in the box stays a list: it is its own paragraph.
	assert.equal(
		docToText({
			type: "doc",
			content: [
				{ type: "paragraph", content: [{ type: "text", text: "Note" }] },
				{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }] },
			],
		}),
		"Note\n\n- one",
	);
});
