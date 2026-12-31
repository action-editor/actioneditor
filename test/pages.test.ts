/**
 * pages.test.ts: the homepage as blocks. Every block type has a view; what is saved is checked (links,
 * pictures, text, the one live editor); the built-in page is the seed in every
 * language; a saved page renders in its own order with hidden blocks left out
 * and its text escaped; only the site's owner can change it.
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GuestLanding } from "../components/guest-editor/guest-landing";
import { BLOCK_VIEWS } from "../components/pages/block-views";
import { loadMessages } from "../lib/i18n/load-messages";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import { LOCALES } from "../lib/i18n/locales";
import messages from "../lib/i18n/messages/en";
import { BLOCK_TYPES, blockType } from "../lib/pages/blocks";
import { safeHref, safeImageSrc } from "../lib/pages/fields";
import { homepageSeed } from "../lib/pages/homepage-seed";
import { HOMEPAGE_KIND, homepageBlocksUsable, sanitizePageBlocks } from "../lib/pages/kinds";
import { homepageSeedFor } from "../lib/pages/store";
import { type PageBlock, PageInputError } from "../lib/pages/types";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const { IntlProvider } = intlModule;

function render(blocks: PageBlock[] | null): string {
	const page = createElement(GuestLanding, { blocks } as never, createElement("div", { id: "the-editor" }));
	return renderToStaticMarkup(createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, page));
}

/** A site with its own name and support address (lib/pages/homepage-identity.ts). */
const SITE = { name: "Action Editor", supportEmail: null };

const englishSeed = () => homepageSeed((key) => {
	let value: unknown = (messages as unknown as { guest: { landing: unknown } }).guest.landing;
	for (const part of key.split(".")) value = (value as Record<string, unknown>)[part];
	return String(value);
}, SITE);

test("every block type has a view, and the homepage kind names only real types", () => {
	for (const b of BLOCK_TYPES) {
		assert.equal(typeof BLOCK_VIEWS[b.type], "function", `${b.type} has a view`);
		assert.ok(b.label && b.summary, `${b.type} has a label and a summary`);
		// A new block is valid as it comes.
		assert.deepEqual(Object.keys(b.sanitize(b.empty())).sort(), b.fields.map((f) => f.key).sort(), `${b.type}'s empty props are its fields`);
		// A number left out is the one a new block begins with, not the least it may be.
		for (const f of b.fields) if (f.kind === "number") assert.equal(b.sanitize({})[f.key], b.empty()[f.key], `${b.type}: ${f.key}`);
	}
	assert.deepEqual(Object.keys(BLOCK_VIEWS).sort(), BLOCK_TYPES.map((b) => b.type).sort());
	for (const type of HOMEPAGE_KIND.blockTypes) assert.ok(blockType(type), type);
	// The live editor is optional since 2026-12-16 (an ordinary homepage), and at most one.
	assert.deepEqual([...HOMEPAGE_KIND.required], []);
	assert.ok(HOMEPAGE_KIND.once?.includes("editor"));
});

test("the starter homepage is valid in every language and survives a save unchanged", async () => {
	for (const locale of LOCALES) {
		const seed = await homepageSeedFor(locale, SITE);
		assert.ok(homepageBlocksUsable(seed), locale);
		const saved = sanitizePageBlocks(HOMEPAGE_KIND, seed);
		assert.deepEqual(saved, seed, `${locale}: saving the seed keeps it as it is`);
		for (const block of seed) {
			for (const [key, value] of Object.entries(block.props)) {
				// Empty in the starter: the footer's note, and every picture (nobody's logo or screenshot).
				const optional = (block.type === "footer" && key === "note") || (block.type === "hero" && (key === "picture" || key === "shotAlt")) || (block.type === "header" && key === "logo");
				if (typeof value === "string" && !optional) {
					assert.notEqual(value, "", `${locale}: ${block.id}.${key} has text`);
				}
			}
		}
	}
	// The server's seed (one language's messages) and the page's seed (use-intl) are the same blocks.
	assert.deepEqual(await homepageSeedFor("en", SITE), englishSeed());
	const es = await homepageSeedFor("es", SITE);
	assert.equal(es.find((b) => b.type === "hero")?.props.lead, ((await loadMessages("es")).guest as { landing: { lead: string } }).landing.lead);
	// Another site's starter carries its name and nothing of actioneditor.com's, in any language.
	for (const locale of LOCALES) {
		const other = JSON.stringify(await homepageSeedFor(locale, { name: "Example Video", supportEmail: null }));
		assert.match(other, /Example Video/, locale);
		assert.doesNotMatch(other, /action ?editor|content ?rewards|mailto:|\/landing\//i, locale);
	}
});

test("with nothing saved the homepage is the starter; saved blocks replace it", () => {
	const builtIn = render(null);
	assert.equal(render(englishSeed()), builtIn, "the seed is the starter page");

	const seed = englishSeed();
	const editor = seed.find((b) => b.type === "editor") as PageBlock;
	const hero = seed.find((b) => b.type === "hero") as PageBlock;
	const faq: PageBlock = { id: "faq", type: "faq", props: { title: "Questions", items: [{ q: "Is it free?", a: "Yes." }] } };
	const custom = sanitizePageBlocks(HOMEPAGE_KIND, [
		{ ...hero, props: { ...hero.props, headline: "Clips for <b>your</b> team" } },
		{ id: "intro", type: "text", props: { text: "First paragraph.\n\nSecond <script>alert(1)</script>" } },
		editor,
		{ ...faq, hidden: true },
		{ id: "docs", type: "button", props: { label: "Read the docs", href: "https://example.com/docs", style: "ghost" } },
	]);
	const html = render(custom);
	assert.match(html, /<h1>Clips for &lt;b&gt;your&lt;\/b&gt; team<\/h1>/, "text is text");
	assert.match(html, /<p>First paragraph\.<\/p><p>Second &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/);
	assert.doesNotMatch(html, /<script>alert/);
	// Above the editor: the hero, then the text; the editor once; the button below it.
	const at = html.indexOf('<div id="the-editor"></div>');
	assert.ok(html.indexOf("First paragraph") < at && at < html.indexOf("Read the docs"));
	assert.equal(html.split('<div id="the-editor"></div>').length, 2);
	assert.doesNotMatch(html, /<dl class="ael-faq">/, "a hidden block is not drawn");
	assert.match(html, /<a class="ael-btn ael-btn-lg ael-btn-ghost" href="https:\/\/example.com\/docs" rel="noopener noreferrer nofollow">Read the docs<\/a>/);
	// The header and footer stay the page's own.
	assert.match(html, /<header class="ael-bar">/);
	assert.match(html, /<footer class="ael-foot">/);

	// A page without a shown editor is an ordinary page (components/pages/homepage-page.tsx, test/homepage-identity.test.ts);
	// given to the landing page anyway, it is never drawn there without its editor.
	assert.equal(render(custom.filter((b) => b.type !== "editor")), builtIn);
});

test("links and pictures: this site's paths, https and mailto, nothing that runs or leaves quietly", () => {
	for (const ok of ["/privacy", "/landing/og.jpg?x=1", "https://example.com/a", "mailto:hi@example.com"]) assert.ok(safeHref(ok), ok);
	for (const bad of [
		"javascript:alert(1)",
		"JavaScript:alert(1)",
		"data:text/html,<script>",
		"//evil.example",
		"/\\evil.example",
		"http://example.com",
		"https://user:pw@example.com",
		"vbscript:x",
		"/a b",
		"",
	]) {
		assert.ok(!safeHref(bad), bad);
	}
	assert.ok(!safeImageSrc("mailto:hi@example.com"));
	assert.ok(safeImageSrc("https://cdn.example.com/a.png"));

	const button = (href: string) => [
		...englishSeed().filter((b) => b.type === "editor"),
		{ id: "b1", type: "button", props: { label: "Go", href } },
	];
	assert.throws(() => sanitizePageBlocks(HOMEPAGE_KIND, button("javascript:alert(1)")), PageInputError);
	assert.throws(
		() => sanitizePageBlocks(HOMEPAGE_KIND, [...button("/x").slice(0, 1), { id: "i1", type: "image", props: { src: "data:image/png;base64,AAAA" } }]),
		PageInputError,
	);
});

test("what is saved is checked: types, ids, sizes, the one live editor", () => {
	const editor = englishSeed().find((b) => b.type === "editor") as PageBlock;
	const check = (blocks: unknown) => sanitizePageBlocks(HOMEPAGE_KIND, blocks);
	const fails = (blocks: unknown, message: RegExp) => assert.throws(() => check(blocks), (e: unknown) => e instanceof PageInputError && message.test(e.message));

	fails("nope", /as a list/);
	// No live editor, or a hidden one: an ordinary homepage. Two: never.
	assert.deepEqual(check([]), []);
	assert.deepEqual(check([{ ...editor, hidden: true }]), [{ ...editor, hidden: true }]);
	fails([editor, { ...editor, id: "editor-2" }], /at most one Live editor/);
	fails([editor, { id: "x1", type: "html", props: {} }], /cannot hold "html"/);
	fails([editor, { id: "Bad Id", type: "text", props: {} }], /no usable id/);
	fails([editor, { id: "editor", type: "text", props: {} }], /share the id/);
	fails([editor, { id: "t1", type: "text", props: { text: "x".repeat(4001) } }], /longer than 4000/);
	fails([editor, { id: "t1", type: "text", props: { text: 5 } }], /must be text/);
	fails([editor, { id: "b1", type: "button", props: { style: "neon" } }], /not one of the choices/);
	fails([editor, ...Array.from({ length: HOMEPAGE_KIND.maxBlocks }, (_, i) => ({ id: `t${i}`, type: "text", props: {} }))], /at most 60 blocks/);

	// Unknown keys are dropped, text is trimmed, control characters removed, single lines kept on one line.
	const [, heading] = check([editor, { id: "h1", type: "heading", props: { text: "  Two\nlines\u0007 ", sub: " a\n\nb ", onclick: "x" } }]);
	assert.deepEqual(heading.props, { text: "Two lines", sub: "a\n\nb" });
	// "hidden" is kept only as true.
	const [, shown] = check([editor, { id: "t1", type: "text", props: {}, hidden: "yes" }]);
	assert.equal(shown.hidden, undefined);
});

test("only the site's owner reads or changes pages, and the table is the server's alone", () => {
	const route = src("app/api/pages/admin/route.ts");
	for (const method of ["GET", "POST"]) {
		const body = route.slice(route.indexOf(`export async function ${method}(`));
		assert.match(body.slice(0, 300), /const owner = await siteOwnerForRequest\(request\);\n\tif \(!owner\.ok\) return owner\.response;/, method);
	}
	const sql = schemaTableStatements("pages");
	assert.ok(schemaHasRls("pages"));
	assert.doesNotMatch(sql, /CREATE POLICY/);
	// The upsert's conflict target is the table's unique constraint.
	assert.match(sql, /ADD CONSTRAINT "pages_kind_slug_language" UNIQUE \("kind", "slug", "language"\);/);
	assert.match(src("lib/pages/store.ts"), /onConflict: "kind,slug,language"/);
	// Not shared with installs: each site's homepage is its own.
	assert.doesNotMatch(src("scripts/tanstack/schema-file.mjs"), /["']pages["']/);
	// The admin tab, in every language.
	assert.match(src("src/routes/admin.tsx"), /\{tab === "pages" && \(owner \? <PagesSection \/> : <OwnerNeeded \/>\)\}/);
	for (const locale of LOCALES) {
		const tabs = JSON.parse(src(`lib/i18n/messages/${locale}/installSetup.json`)).admin.tabs;
		assert.ok(tabs.pages, `${locale} names the Pages tab`);
	}
});

test("the front door reads the saved homepage on both servers, and the seed when it cannot", () => {
	// Both front-door routes (/ and /guest) load through the one screen.
	for (const route of ["src/routes/index.tsx", "src/routes/guest.{-$templateId}.tsx"]) {
		assert.match(src(route), /\b(loadGuestPage|getGuestPage)\(/, route);
		assert.match(src(route), /homepage=\{(guest\?\.)?homepage( \?\? null)?\}/, route);
	}
	assert.match(src("src/screens/guest.tsx"), /const saved = !desktop && !data\.templateId \? await savedHomepageEntry\(locale\) : null;/);
	assert.match(src("src/screens/guest.tsx"), /homepage: landing && saved \? saved\.blocks : null/);
	const store = src("lib/pages/store.ts");
	// A database that is down or has no pages table yet is the built-in page, never an error page.
	const read = store.slice(store.indexOf("export async function savedHomepageEntry("), store.indexOf("export async function savedHomepage("));
	assert.match(read, /if \(isDesktopBuild\(\)\) return NOTHING_SAVED;/);
	assert.match(read, /\} catch \(e\) \{/);
	assert.match(read, /\.eq\("status", "published"\)/);
});
