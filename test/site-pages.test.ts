/**
 * The site owner's own pages:
 * which addresses a page may have (never one of the app's own), what a saved
 * page is checked for, how it is drawn, and the press-kit blocks: quote, key
 * facts, contact and downloads, whose files on other sites are handed over
 * only when the owner's page shows them.
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SitePage } from "../components/pages/site-page";
import messages from "../lib/i18n/messages/en";
import { blockType } from "../lib/pages/blocks";
import { downloadFiles, downloadHref, findDownload, safeFilename, withType } from "../lib/pages/downloads";
import { phoneHref, safeEmail } from "../lib/pages/fields";
import { kindIsEditable } from "../lib/pages/kind-settings";
import { HOMEPAGE_KIND, MEMBER_KIND, SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { VISITOR_BLOCK_TYPES } from "../lib/pages/sections";
import { publicSitePage, sanitizeSitePage } from "../lib/pages/site";
import { normalizeSitePath, REPLACEABLE_PATHS, RESERVED_PATHS, sitePathProblem } from "../lib/pages/site-paths";
import { type PageBlock, PageInputError } from "../lib/pages/types";

const root = new URL("../", import.meta.url);
const src = (p: string) => readFileSync(new URL(p, root), "utf8");

const PRESS: PageBlock[] = sanitizePageBlocks(SITE_KIND, [
	{ id: "q", type: "quote", props: { quote: "It <b>works</b>", name: "Ada", role: "Editor" } },
	{ id: "f", type: "facts", props: { title: "Key facts", items: [{ label: "License", value: "MIT" }] } },
	{
		id: "d",
		type: "downloads",
		props: {
			title: "Press kit",
			items: [
				{ name: "Logo", src: "/landing/logo.webp", alt: "The logo" },
				{ name: "Logo", src: "/landing/logo.webp", file: "https://cdn.example.com/a/logo.svg?v=1" },
				{ src: "https://cdn.example.com/shot%20one.png" },
				{ name: "Nothing yet" },
			],
		},
	},
	{ id: "c", type: "contact", props: { title: "Press", name: "Ada", email: "press@example.com", phone: "+1 (555) 010-0199" } },
]);

function render(blocks: PageBlock[], more: Record<string, unknown> = {}): string {
	const page = createElement(SitePage, { path: "/press", title: "Press", blocks, header: null, footer: null, ...more } as never);
	return renderToStaticMarkup(createElement(intlModule.IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, page));
}

test("a plan's working part with nothing to show takes no room, and does not part the blocks around it", () => {
	const text = (id: string): PageBlock => ({ id, type: "text", props: { title: id, markdown: id } }) as PageBlock;
	const blocks = [text("before"), { id: "posts", type: "plan-platforms", props: {} } as PageBlock, text("after")];
	const runs = (shows: ReactNode) => {
		const html = render(blocks, { planSections: { "plan-platforms": () => shows } });
		return [html.match(/class="ael-c ael-rest"/g)?.length, html.includes('class="ael-plan-parts"'), html.includes("a post to approve")];
	};
	assert.deepEqual(runs("a post to approve"), [2, true, true]);
	assert.deepEqual(runs(null), [1, false, false]);
});

test("addresses: free ones, up to three parts, never the app's own", () => {
	for (const ok of ["press", "about", "press-kit", "company/team", "a/b/c", "contact", "blog", "terms"]) assert.equal(sitePathProblem(ok), null, ok);
	for (const bad of ["", "admin", "app", "api/press", "u/press", "login", "landing/press", "a/b/c/d", "Press", "press.html", "a--b", "-a", "../x", "x".repeat(101)]) {
		assert.ok(sitePathProblem(bad), bad || "(empty)");
	}
	assert.equal(normalizeSitePath(" /Press Kit/ "), "press-kit");
	assert.equal(normalizeSitePath("/Société//Équipe"), "societe/equipe");
	assert.equal(normalizeSitePath("///"), "");
});

test("every route and public folder of the app is a reserved address", () => {
	const routes = readdirSync(new URL("src/routes/", root))
		.filter((name) => /^[a-z]/.test(name) && name !== "index.tsx")
		.map((name) => name.replace(/\.tsx?$/, "").split(".")[0]);
	assert.ok(routes.length > 30);
	const folders = readdirSync(new URL("public/", root), { withFileTypes: true })
		.filter((e) => e.isDirectory() && !e.name.startsWith("."))
		.map((e) => e.name);
	for (const name of [...routes, ...folders].filter((n) => !REPLACEABLE_PATHS.includes(n))) assert.ok(RESERVED_PATHS.includes(name), `add "${name}" to RESERVED_PATHS (lib/pages/site-paths.ts)`);
});

test("an address that can't be a page never asks who is signed in or reads the database", async () => {
	const never = async () => assert.fail("asked who is signed in");
	for (const path of ["wp-login.php", "api/nothing", "admin/x", "", "a b", "a/b/c/d"]) {
		assert.deepEqual(await publicSitePage(path, never), { kind: "missing" }, path);
	}
});

test("what is saved is checked: address, title, share picture, the homepage's blocks without the live editor", () => {
	const page = { path: "/Press", title: " Press ", description: "", image: "/landing/og.jpg", blocks: PRESS };
	const saved = sanitizeSitePage(page);
	assert.equal(saved.path, "press");
	assert.deepEqual(saved.details, { title: "Press", description: "", image: "/landing/og.jpg" });
	assert.throws(() => sanitizeSitePage({ ...page, title: " " }), PageInputError);
	assert.throws(() => sanitizeSitePage({ ...page, path: "/admin" }), /app's own addresses/);
	assert.throws(() => sanitizeSitePage({ ...page, image: "javascript:alert(1)" }), PageInputError);
	assert.throws(() => sanitizeSitePage({ ...page, blocks: [{ id: "e", type: "editor", props: {} }] }), /cannot hold "editor"/);
	assert.deepEqual([...SITE_KIND.blockTypes, "editor"].sort(), [...HOMEPAGE_KIND.blockTypes, "packages", "estimator", "client-plan", "plan-platforms", "plan-comments", "plan-letter", "plan-videos", "plan-calendar", "plan-accounts", "plan-sources", "plan-numbers", "plan-links"].sort());
	assert.equal(kindIsEditable("site"), false, "members never make one, and it is not shared with other installs");
});

test("a site page is drawn with its title, links to the editor, and its blocks as text", () => {
	const html = render(PRESS);
	assert.match(html, /<h1>Press<\/h1>/);
	assert.match(html, /<blockquote>It &lt;b&gt;works&lt;\/b&gt;<\/blockquote>/);
	assert.match(html, /<dt>License<\/dt><dd>MIT<\/dd>/);
	assert.match(html, /<a href="mailto:press@example.com">press@example.com<\/a><a href="tel:\+15550100199">\+1 \(555\) 010-0199<\/a>/);
	assert.match(html, /Download all/);
	assert.doesNotMatch(html, /Draft/);
	assert.match(render(PRESS, { draft: true }), /Draft: only this site/);

	// The header's and hero's "Open the editor" lead to the editor: there is none here to open.
	const header = { id: "h", type: "header", props: blockType("header")?.empty() ?? {} };
	const hero = { id: "hero", type: "hero", props: { ...blockType("hero")?.empty(), headline: "News" } };
	const withHero = render([hero], { header });
	assert.equal(withHero.split("<h1>").length, 2, "a hero's headline is the one h1");
	assert.match(withHero, /<h1>News<\/h1>/);
	assert.equal(withHero.match(/<a class="[^"]*" href="\/">Open the editor<\/a>/g)?.length, 2);
	assert.doesNotMatch(withHero, /<button/);
});

test("downloads: names are safe and unique, and files on other sites go through the page's own route", () => {
	const files = downloadFiles(PRESS[2].props);
	assert.deepEqual(
		files.map((f) => f.filename),
		["Logo.webp", "Logo.svg", "shot one.png"],
	);
	const twice = downloadFiles({ items: [{ name: "Logo.png", src: "/a.png" }, { name: "logo", src: "/b.png" }] });
	assert.deepEqual(twice.map((f) => f.filename), ["Logo.png", "logo (2).png"]);
	assert.equal(safeFilename("../../etc/pass:wd\u0000"), "etc pass wd");
	assert.equal(withType("Logo", "image/png; charset=x"), "Logo.png");
	assert.equal(withType("Logo.webp", "image/png"), "Logo.webp");
	assert.equal(withType("Logo", "text/html"), "Logo");
	assert.equal(downloadHref("/press", "/landing/logo.webp"), "/landing/logo.webp");
	assert.equal(downloadHref("/press", "https://x.example/a?b=1&c=2"), "/api/pages/files?page=%2Fpress&file=https%3A%2F%2Fx.example%2Fa%3Fb%3D1%26c%3D2");

	// Only what a shown downloads block names.
	assert.equal(findDownload(PRESS, "https://cdn.example.com/a/logo.svg?v=1")?.filename, "Logo.svg");
	assert.equal(findDownload(PRESS, "https://cdn.example.com/other.svg"), null);
	assert.equal(findDownload(PRESS.map((b) => ({ ...b, hidden: true })), "https://cdn.example.com/a/logo.svg?v=1"), null);
	assert.ok(!MEMBER_KIND.blockTypes.includes("downloads") && !VISITOR_BLOCK_TYPES.includes("downloads"), "never for addresses members or visitors choose");
	const route = src("app/api/pages/files/route.ts");
	assert.ok(route.indexOf("findDownload(") < route.indexOf("publicFetch(address"), "checked before anything is fetched");
	assert.match(route, /attachment; filename=/);
});

test("contact: one email address and a phone number, nothing that changes the link", () => {
	assert.ok(safeEmail("press+news@example.co.uk"));
	for (const bad of ["a@b", "a@b.com?cc=x@y.com", "a@b.com,c@d.com", "a b@c.com", "<a@b.com>", "mailto:a@b.com"]) assert.ok(!safeEmail(bad), bad);
	assert.equal(phoneHref("+44 20 7946 0958"), "tel:+442079460958");
	assert.equal(phoneHref("555-010-0199 ext. 12"), "tel:5550100199;ext=12");
	for (const bad of ["call me", "javascript:1234", "12", "+1 555;x=1"]) assert.equal(phoneHref(bad), null, bad);
	const contact = blockType("contact");
	assert.throws(() => contact?.sanitize({ email: "nope" }), PageInputError);
	assert.throws(() => contact?.sanitize({ phone: "nope" }), PageInputError);
	assert.equal(contact?.sanitize({}).email, "");
});

test("only the site's owners save pages, and drafts are theirs alone", () => {
	const admin = src("app/api/pages/admin/route.ts");
	assert.ok(admin.indexOf("siteOwnerForRequest(request)") < admin.indexOf('section === "site"'));
	assert.match(src("lib/pages/site.ts"), /row\.status === "published" \|\| \(await isOwner\(viewerId\)\) \? row : null/);
	assert.match(src("src/screens/site-page.tsx"), /page\.draft \? \{ robots: "noindex" \}/);
});

test("/privacy is a page the owner can publish; without one the address says there is none yet", () => {
	assert.equal(sitePathProblem("privacy"), null);
	assert.equal(sanitizeSitePage({ path: "/Privacy", title: "Privacy", blocks: [] }).path, "privacy");
	const route = src("src/routes/privacy.tsx");
	assert.match(route, /loadSitePage\("privacy"\)/);
	assert.match(route, /if \(page\) return <SitePageScreen page=\{page\} \/>;/);
	assert.match(route, /title: "Privacy policy", robots: "noindex"/);
	assert.match(route, /t\("privacyNone"\)/);
	// Every site's policy is its own: the code holds nobody's.
	assert.ok(!existsSync(new URL("app/(marketing)/privacy/page.tsx", root)));
});
