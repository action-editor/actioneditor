/**
 * The Puck visual editor's adapter (lib/pages/puck-adapter.ts) and the
 * rich text box's conversion (lib/pages/rich-text.ts) lose nothing: every
 * built-in homepage, one block of every type, hidden/locked/unknown blocks,
 * and text with every mark the text block reads, round-trip unchanged.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import { BLOCK_TYPES, blockType } from "../lib/pages/blocks";
import { HOMEPAGE_KIND, MEMBER_KIND, PROMOTION_KIND, SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { blocksToPuck, puckToBlocks, UNKNOWN_COMPONENT } from "../lib/pages/puck-adapter";
import { docToText, type RichNode, textToDoc } from "../lib/pages/rich-text";
import { homepageSeedFor } from "../lib/pages/store";
import fullHomepage from "./fixtures/full-homepage.json";
import type { BlockField, PageBlock, PageJson, PageProps } from "../lib/pages/types";

const known = (type: string) => blockType(type) !== undefined;
const roundTrip = (blocks: PageBlock[]) => puckToBlocks(JSON.parse(JSON.stringify(blocksToPuck(blocks, known))));
const richTrip = (text: string) => docToText(JSON.parse(JSON.stringify(textToDoc(text))) as RichNode);

const UUID = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";

/** A value every field kind accepts, so each block is filled in. */
function sample(field: BlockField): PageJson {
	switch (field.kind) {
		case "text":
		case "textarea":
			return `${field.label} words`;
		case "select":
			return field.options.at(-1)?.value ?? "";
		case "link":
			return "/press";
		case "image":
			return "/landing/og.jpg";
		case "video":
			return "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
		case "email":
			return "press@example.com";
		case "phone":
			return "+1 555 010 0199";
		case "embed":
			return "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
		case "number":
			return field.max;
		case "lines":
			return ["One", "Two"];
		case "pick":
			return [UUID];
		case "items":
			return [Object.fromEntries(field.fields.map((f) => [f.key, sample(f)])), {}];
	}
}

test("the starter and a full homepage round-trip unchanged, and its text through the rich text box", async () => {
	const starters = await Promise.all(LOCALES.map(async (locale) => [locale, await homepageSeedFor(locale, { name: "Example Video", supportEmail: "help@example.org" })] as const));
	for (const [locale, seed] of [...starters, ["full", fullHomepage as unknown as PageBlock[]] as const]) {
		assert.deepEqual(roundTrip(seed), seed, locale);
		for (const block of seed) {
			for (const value of Object.values(block.props)) if (typeof value === "string") assert.equal(richTrip(value), value, `${locale} ${block.id}`);
		}
	}
});

test("one block of every type, filled in, round-trips unchanged", () => {
	for (const definition of BLOCK_TYPES) {
		const props: PageProps = Object.fromEntries(definition.fields.map((f) => [f.key, sample(f)]));
		const kind = [HOMEPAGE_KIND, SITE_KIND, MEMBER_KIND, PROMOTION_KIND].find((k) => k.blockTypes.includes(definition.type)) ?? HOMEPAGE_KIND;
		const [block] = sanitizePageBlocks(kind, [{ id: `${definition.type}-1`, type: definition.type, props }]);
		assert.deepEqual(roundTrip([block]), [block], definition.type);
		assert.deepEqual(roundTrip([{ ...block, hidden: true }]), [{ ...block, hidden: true }], `${definition.type} hidden`);
		for (const value of Object.values(block.props)) if (typeof value === "string") assert.equal(richTrip(value), value);
	}
});

test("hidden, locked, unknown types and ids Puck makes", () => {
	const blocks: PageBlock[] = [
		{ id: "a", type: "heading", props: { text: "Hi", sub: "" }, hidden: true },
		{ id: "lock-1", type: "footer", props: { links: [], note: "x" }, locked: "bottom" },
		{ id: "z9", type: "from-the-future", props: { anything: { nested: [1, "two", null] } } },
	];
	const data = blocksToPuck(blocks, known);
	assert.equal(data.content[2].type, UNKNOWN_COMPONENT);
	assert.deepEqual(puckToBlocks(data), blocks);
	// A block Puck added ("text-<uuid>", 41 characters) or duplicated gets a block id, the same one every time.
	const added = { type: "text", props: { id: `text-${UUID}`, title: "", text: "New", links: "auto" } };
	const twice = { type: "text", props: { id: "a", title: "", text: "Copy", links: "auto" } };
	const out = puckToBlocks({ root: {}, content: [...data.content, added, twice] });
	assert.match(out[3].id, /^text-[a-z0-9]{7}$/);
	assert.equal(puckToBlocks({ root: {}, content: [...data.content, added, twice] })[3].id, out[3].id);
	assert.notEqual(out[4].id, "a");
	assert.equal(new Set(out.map((b) => b.id)).size, out.length);
	for (const b of out) assert.match(b.id, /^[a-z0-9][a-z0-9-]{0,39}$/);
	// What comes out is what the server takes.
	assert.doesNotThrow(() => sanitizePageBlocks(SITE_KIND, out.filter((b) => b.type !== "from-the-future").map(({ locked: _l, ...b }) => b)));
});

test("the rich text box keeps text it does not understand as typed", () => {
	const cases = [
		"Plain words.",
		"**CITY, N.J.** — Lorem ipsum.\n\nSecond paragraph with [the documentation](/developers) and support@actioneditor.com.",
		"Bare https://www.gohighlevel.com/?fp_ref=actioneditor and actioneditor.com and http://old.example.com stay as typed.",
		"5 * 3 = 15, a ** b, **not closed, ** spaced **, and **a****b** side by side.",
		"<b>HTML</b> & <script>alert(1)</script> is text.",
		"Line one\nline two\n  indented line three",
		"Gaps\n\n\n\nfour newlines\n  \nand spaces between",
		"[bad link](javascript:alert(1)) and [http](http://x.com) and [](/empty) and [x](example.com/a?b=1)",
		"**bold with [a link](https://example.com) inside** and [**stars in words**](/press)",
		"(see https://a.com/b). End.",
		"Emoji 🎉 and ünïcödé, “quotes”, and a tab\there.",
	];
	for (const text of cases) assert.equal(richTrip(text), text, text);
});

test("what the box saves after an edit", () => {
	const doc = textToDoc("First **bold** paragraph.\n\n\nSecond [link](/press).");
	// The person adds bold to the second paragraph's last word (a new text node with the bold mark).
	const second = doc.content?.[1];
	assert.ok(second?.content);
	second.content = [
		{ type: "text", text: "Second " },
		{ type: "text", text: "link", marks: [{ type: "link", attrs: { href: "/press", target: null, rel: null } }] },
		{ type: "text", text: " now ", marks: [] },
		{ type: "text", text: "bold ", marks: [{ type: "bold" }] },
		{ type: "hardBreak" },
		{ type: "text", text: "pasted", marks: [{ type: "link", attrs: { href: "https://example.com/p" } }, { type: "bold" }] },
		{ type: "text", text: " https://example.com/p", marks: [{ type: "link", attrs: { href: "https://example.com/p" } }] },
	];
	// The untouched first paragraph and its gap stay; the edited one is written in the page's syntax, bold's edge space outside it.
	assert.equal(docToText(doc), "First **bold** paragraph.\n\n\nSecond [link](/press) now **bold** \n[pasted https://example.com/p](https://example.com/p)");
	// A link the page can't hold is its words; a link whose words are its https address is the address; new empty paragraphs add nothing.
	assert.equal(
		docToText({
			type: "doc",
			content: [
				{ type: "paragraph", content: [{ type: "text", text: "evil", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] },
				{ type: "paragraph" },
				{ type: "paragraph", content: [{ type: "text", text: "https://a.com", marks: [{ type: "link", attrs: { href: "https://a.com" } }] }] },
			],
		}),
		"evil\n\nhttps://a.com",
	);
});

test("the visual editor keeps undo and asks for a button to delete a block (components/pages/puck-page-editor.tsx)", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../components/pages/puck-page-editor.tsx", import.meta.url), "utf8");
	// Puck writes the page into its first undo step whenever these change identity: inline objects
	// made every first edit overwrite the page it started from.
	assert.match(src, /iframe=\{IFRAME\}/);
	assert.match(src, /viewports=\{VIEWPORTS\}/);
	assert.doesNotMatch(src, /iframe=\{\{/);
	// Backspace/Delete outside a field never reach Puck's delete-block shortcut, on the page or the canvas frame.
	assert.match(src, /<NoKeyDelete \/>/);
	assert.match(src, /<NoKeyDelete frame=\{document\} \/>/);
});

test("the plan blocks' titles are in the view's own markup, where the visual editor can make them editable", async () => {
	const { BLOCK_VIEWS } = await import("../components/pages/block-views");
	const { SAMPLE_PLAN } = await import("../lib/business/client-plan-sample");
	type Node = { type?: unknown; props?: { children?: unknown } } | string | null;
	const own = (node: unknown): string[] => (Array.isArray(node) ? node.flatMap(own) : typeof node === "string" ? [node] : own2(node as Node));
	const own2 = (node: Node): string[] => (node && typeof node === "object" && typeof node.type === "string" ? own(node.props?.children) : []);
	for (const type of ["packages", "estimator", "client-plan"]) {
		const props = { ...blockType(type)?.empty(), title: "The title", sub: "The line", items: [{ name: "One" }] };
		const view = BLOCK_VIEWS[type]({ id: "a", props, context: { clientPlan: SAMPLE_PLAN } as never });
		assert.deepEqual(own(view).slice(0, 2), ["The title", "The line"], type);
	}
});
