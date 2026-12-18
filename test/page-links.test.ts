/**
 * Links and bold in a text block, what links to other sites tell search
 * engines, and the text block's title (lib/pages/links.ts).
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SitePage } from "../components/pages/site-page";
import messages from "../lib/i18n/messages/en";
import { MEMBER_KIND, SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { isAffiliateLink, linkRel, textParts } from "../lib/pages/links";

const AFFILIATE = "https://www.gohighlevel.com/?fp_ref=actioneditor";
const links = (text: string) => textParts(text).filter((p) => p.href).map((p) => [p.text, p.href]);

function render(raw: { type: string; props: Record<string, unknown> }[]): string {
	const blocks = sanitizePageBlocks(SITE_KIND, raw.map((b, i) => ({ id: `b${i}`, ...b })));
	const page = createElement(SitePage, { path: "/press", title: "Press", blocks, header: null, footer: null } as never);
	return renderToStaticMarkup(createElement(intlModule.IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, page));
}

test("addresses become links, without the sentence's punctuation", () => {
	assert.deepEqual(links(`Sign up through this link: ${AFFILIATE}`), [[AFFILIATE, AFFILIATE]]);
	assert.deepEqual(links("Free to try at https://actioneditor.com."), [["https://actioneditor.com", "https://actioneditor.com"]]);
	assert.deepEqual(links("Go to actioneditor.com, or www.example.co.uk/a?b=1!"), [
		["actioneditor.com", "https://actioneditor.com"],
		["www.example.co.uk/a?b=1", "https://www.example.co.uk/a?b=1"],
	]);
	assert.deepEqual(links("(see https://en.wikipedia.org/wiki/Cut_(film))."), [["https://en.wikipedia.org/wiki/Cut_(film)", "https://en.wikipedia.org/wiki/Cut_(film)"]]);
	assert.deepEqual(links("Email support@actioneditor.com."), [["support@actioneditor.com", "mailto:support@actioneditor.com"]]);
});

test("words that only look like addresses stay words", () => {
	for (const text of ["Node.js and file.ts", "e.g. this, i.e. that", "version 1.2.3", "MAPLEWOOD, N.J. — Action", "http://example.com/x", "@name.com", "a_b.com", "5 * 3 ** 2", "end.Next", "javascript:alert(1)"]) {
		assert.deepEqual(textParts(text), [{ text }], text);
	}
});

test("[words](address) and **bold**, together and apart; an address a page may not hold is left as typed", () => {
	assert.deepEqual(textParts("Try **it now** at [our site](actioneditor.com) or [the docs](/developers)"), [
		{ text: "Try " },
		{ text: "it now", bold: true },
		{ text: " at " },
		{ text: "our site", href: "https://actioneditor.com" },
		{ text: " or " },
		{ text: "the docs", href: "/developers" },
	]);
	assert.deepEqual(textParts("**See [this](https://a.com)**"), [{ text: "See ", bold: true }, { text: "this", bold: true, href: "https://a.com" }]);
	assert.deepEqual(textParts("Takes **5** minutes, not **10**."), [{ text: "Takes " }, { text: "5", bold: true }, { text: " minutes, not " }, { text: "10", bold: true }, { text: "." }]);
	assert.deepEqual(textParts("**A** or **B**"), [{ text: "A", bold: true }, { text: " or " }, { text: "B", bold: true }]);
	for (const bad of ["[x](javascript:alert(1))", "[x](//evil.com)", "[x](http://a.test)", "[x](data:text/html,1)"]) assert.deepEqual(links(bad), [], bad);
});

test("nothing typed is lost, and a long hostile text is read quickly", () => {
	const typed = `A ${AFFILIATE}, b@c.com; d.io/x) and (e.com).`;
	assert.equal(textParts(typed).map((p) => p.text).join(""), typed);
	for (const unit of ["**", "**a", "[a](", "a.", "a@", "https://(", "[", "a-"]) {
		const started = Date.now();
		textParts(unit.repeat(4000 / unit.length));
		assert.ok(Date.now() - started < 500, `${unit}: ${Date.now() - started} ms`);
	}
	const source = readFileSync(new URL("../lib/pages/links.ts", import.meta.url), "utf8");
	assert.ok(!/\(\?<[=!]/.test(source), "no lookbehind: Safari before 16.4 could not load the page");
});

test("affiliate links are sponsored: recognized by address, or because the block says so", () => {
	assert.ok(isAffiliateLink(AFFILIATE));
	assert.ok(isAffiliateLink("https://www.amazon.com/dp/B0?tag=me-20"));
	for (const no of ["https://www.gohighlevel.com/", "https://github.com/a/b?ref=main", "https://example.com/?tag=news", "/press", "https://notamazon.com/?tag=x"]) assert.ok(!isAffiliateLink(no), no);
	assert.equal(linkRel(AFFILIATE), "sponsored nofollow noopener");
	assert.equal(linkRel("https://example.com/", { paid: true }), "sponsored nofollow noopener");
	assert.equal(linkRel("https://example.com/"), "noopener noreferrer nofollow");
	assert.equal(linkRel("/guest", { paid: true }), undefined);
	const html = render([
		{ type: "text", props: { text: `Through this link: ${AFFILIATE} or actioneditor.com` } },
		{ type: "button", props: { label: "Trial", href: AFFILIATE } },
		{ type: "button", props: { label: "Partner", href: "https://example.com/p", links: "paid" } },
	]);
	assert.equal(html.match(/rel="sponsored nofollow noopener"/g)?.length, 3);
	assert.match(html, /<a href="https:\/\/actioneditor\.com" rel="noopener noreferrer nofollow">actioneditor\.com<\/a>/);
});

test("a text block's title is a heading with its text; HTML is still shown as typed", () => {
	const html = render([{ type: "text", props: { title: "Founder", text: "John <b>Cook</b> is **the founder**." } }]);
	assert.match(html, /<h2>Founder<\/h2><p>John &lt;b&gt;Cook&lt;\/b&gt; is <strong>the founder<\/strong>\.<\/p>/);
	assert.match(render([{ type: "text", props: { title: "Only a title" } }]), /<h2>Only a title<\/h2>/);
	// Saved before the block had a title, and on members' pages.
	assert.ok(!/<h2>/.test(render([{ type: "text", props: { text: "Old" } }])));
	assert.equal(sanitizePageBlocks(MEMBER_KIND, [{ id: "t", type: "text", props: { title: "Hi", text: "x" } }])[0].props.title, "Hi");
});

test("the blocks that read as one piece are marked for the stylesheet's rule", () => {
	const html = render([
		{ type: "heading", props: { text: "Release" } },
		{ type: "text", props: { text: "One" } },
		{ type: "quote", props: { quote: "Two" } },
		{ type: "button", props: { label: "Go", href: "/guest" } },
		{ type: "facts", props: { title: "Key facts" } },
	]);
	assert.equal(html.match(/class="ael-sec ael-flow/g)?.length, 4);
	assert.match(html, /\.ael-flow\+\.ael-sec:not\(:has\(h2\)\)\{[^}]*border-top:0/);
});
