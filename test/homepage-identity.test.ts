/**
 * homepage-identity.test.ts: the homepage is each install's own.
 *
 * 1. Own identity: a title, description and share picture per language, and
 *    on another install its own name, address, MCP address and support
 *    address, never www.actioneditor.com's. On actioneditor.com nothing
 *    changes.
 * 2. Any pictures: a feature's own picture, and the hero's own picture.
 * 3. The live editor is optional: without a shown one the homepage is an
 *    ordinary page at "/", with no editor and no landing-page state, whose
 *    "Open the editor" buttons open the editor on its own (/guest).
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	GUEST_LANDING_DESCRIPTION,
	GUEST_LANDING_URL,
	GuestLanding,
	guestLandingMetadata,
	landingJsonLd,
} from "../components/guest-editor/guest-landing";
import { HomepagePage } from "../components/pages/homepage-page";
import { SitePage } from "../components/pages/site-page";
import { GUEST_LANDING_BOOT_SCRIPT } from "../lib/guest/landing-state";
import messages from "../lib/i18n/messages/en";
import { AGENT_HASH_PREFIX, AGENT_LINK_FORWARD_SCRIPT } from "../lib/agent-bridge/protocol";
import { NO_DETAILS, sanitizePageDetails } from "../lib/pages/details";
import {
	ACTION_EDITOR_HOMEPAGE,
	type HomepageSite,
	homepageIdentity,
	homepageSite,
	siteMcpUrl,
} from "../lib/pages/homepage-identity";
import fullHomepage from "./fixtures/full-homepage.json";
import { homepageSeed } from "../lib/pages/homepage-seed";
import { HOMEPAGE_KIND, homepageBlocksUsable, homepageHasEditor, sanitizePageBlocks } from "../lib/pages/kinds";
import { type PageBlock, PageInputError } from "../lib/pages/types";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const { IntlProvider } = intlModule;
const inEnglish = (element: ReturnType<typeof createElement>) =>
	renderToStaticMarkup(createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, element));

const starter = (supportEmail: string | null = "help@example.org") =>
	homepageSeed(
		(key) => {
			let value: unknown = (messages as unknown as { guest: { landing: unknown } }).guest.landing;
			for (const part of key.split(".")) value = (value as Record<string, unknown>)[part];
			return String(value);
		},
		{ name: "Example Video", supportEmail },
	);

/** Another install, as homepageSiteForRequest works it out on its own domain. */
const OTHER: HomepageSite = homepageSite({ host: "video.example.org", origin: "https://video.example.org", name: "Example Video", supportEmail: "help@example.org", editorHref: "/guest" });

test("the project's own site has the bundled share picture; its name and support link come from its settings like any site's", () => {
	for (const host of ["www.actioneditor.com", "actioneditor.com", "www.actioneditor.com:443"]) {
		const site = homepageSite({ host, origin: "https://preview.example.dev", name: "Something else", supportEmail: "x@example.org", editorHref: "/guest" });
		assert.equal(site.actionEditor, true, host);
		// Nothing about the site is built in: the name and the support address are the ones it was given.
		assert.equal(site.name, "Something else");
		assert.equal(site.supportEmail, "x@example.org");
		assert.equal(site.origin, "https://preview.example.dev");
	}
	// A host in front of it that passes another Host header, with the install's address set to the project's.
	assert.equal(homepageSite({ host: "abc.internal", origin: "https://www.actioneditor.com", name: "x", editorHref: null }).actionEditor, true);
	assert.equal(homepageSite({ host: "video.example.org", origin: "https://video.example.org", name: "x", editorHref: null }).actionEditor, false);
	assert.equal(homepageSite({ host: "www.actioneditor.com", origin: null, name: "x", editorHref: null }).supportEmail, null, "no built-in support address");

	const id = homepageIdentity(ACTION_EDITOR_SITE(), NO_DETAILS);
	assert.equal(id.title, "Action Editor", "its name until a title is saved, like any site");
	assert.equal(id.url, GUEST_LANDING_URL);
	assert.equal(id.mcpUrl, "https://www.actioneditor.com/api/mcp");
	assert.equal(id.image?.url, "https://www.actioneditor.com/landing/og.jpg");

	const meta = guestLandingMetadata();
	assert.deepEqual(meta.alternates, { canonical: "https://www.actioneditor.com/" });
	assert.equal((meta.openGraph as { url?: string }).url, "https://www.actioneditor.com/");
	assert.equal((meta.openGraph as { siteName?: string }).siteName, "Action Editor");
	assert.deepEqual(ACTION_EDITOR_HOMEPAGE, homepageIdentity(ACTION_EDITOR_SITE(), NO_DETAILS));
	const ld = JSON.parse(landingJsonLd());
	assert.equal(ld.name, "Action Editor");
	assert.equal(ld.url, "https://www.actioneditor.com/");
	assert.equal(ld.description, GUEST_LANDING_DESCRIPTION);
	assert.equal(ld.image, "https://www.actioneditor.com/landing/og.jpg");
});

/** actioneditor.com's site, as the server works it out there. */
function ACTION_EDITOR_SITE(): HomepageSite {
	return homepageSite({ host: "www.actioneditor.com", origin: "https://www.actioneditor.com", name: "Action Editor", editorHref: "/guest" });
}

test("saved details win, on actioneditor.com too, and the share picture is always an absolute address", () => {
	const details = sanitizePageDetails({ title: " Our studio ", description: "Clips for teams.", image: "/files/card.png", extra: "dropped" });
	assert.deepEqual(details, { title: "Our studio", description: "Clips for teams.", image: "/files/card.png" });
	assert.throws(() => sanitizePageDetails({ image: "javascript:alert(1)" }), PageInputError);
	assert.throws(() => sanitizePageDetails({ title: "x".repeat(121) }), PageInputError);

	const ae = homepageIdentity(ACTION_EDITOR_SITE(), details);
	assert.equal(ae.title, "Our studio");
	assert.equal(ae.description, "Clips for teams.");
	assert.equal(ae.image?.url, "https://www.actioneditor.com/files/card.png");

	const own = homepageIdentity(OTHER, details);
	assert.equal(own.image?.url, "https://video.example.org/files/card.png");
	assert.equal(homepageIdentity(OTHER, { ...details, image: "https://cdn.example.org/c.png" }).image?.url, "https://cdn.example.org/c.png");
	// With no address known, a path can't be made absolute: no picture rather than a relative one.
	const unknown = homepageSite({ host: "", origin: null, name: "Example Video", editorHref: null });
	assert.equal(homepageIdentity(unknown, details).image, null);

	const meta = guestLandingMetadata(own);
	assert.equal(meta.title, "Our studio");
	assert.equal(meta.description, "Clips for teams.");
	const og = meta.openGraph as { images: { url: string }[]; url: string };
	assert.equal(og.images[0].url, "https://video.example.org/files/card.png");
	assert.equal(og.url, "https://video.example.org/");
});

test("another install's homepage is its own: name, address, MCP address, support link; nothing claims actioneditor.com", () => {
	const id = homepageIdentity(OTHER, NO_DETAILS);
	assert.equal(id.name, "Example Video");
	assert.equal(id.title, "Example Video");
	assert.equal(id.url, "https://video.example.org/");
	assert.equal(id.mcpUrl, "https://video.example.org/api/mcp");
	assert.equal(id.supportEmail, "help@example.org");
	assert.equal(id.image, null, "actioneditor.com's share picture carries its logo");
	assert.doesNotMatch(JSON.stringify(id), /actioneditor\.com|Action Editor/);

	const meta = guestLandingMetadata(id);
	assert.doesNotMatch(JSON.stringify(meta), /actioneditor\.com|Action Editor/);
	assert.equal((meta.twitter as { card: string }).card, "summary");
	const ld = JSON.parse(landingJsonLd(id));
	assert.equal(ld.name, "Example Video");
	assert.equal(ld.url, "https://video.example.org/");
	assert.equal(ld.image, undefined);

	// The landing page with its editor, on that install: its own MCP address and support link.
	const html = inEnglish(createElement(GuestLanding, { identity: id } as never, createElement("div", { id: "the-editor" })));
	assert.match(html, /<h1>Example Video<\/h1>/);
	assert.match(html, /<span class="ael-name">Example Video<\/span>/, "no logo of anyone's: the site's name");
	assert.doesNotMatch(html, /<img /, "and no screenshot that carries a logo");
	assert.match(html, /<a href="mailto:help@example\.org">Contact support<\/a>/);
	assert.doesNotMatch(html, /www\.actioneditor\.com/);
	assert.match(inEnglish(createElement(GuestLanding, { identity: id, blocks: seed } as never, createElement("div"))), /<code class="ael-code">https:\/\/video\.example\.org\/api\/mcp<\/code>/);
	// The one mention left is the software's developer credit under the plans (components/developed-by.tsx), not the site's support.
	assert.equal((html.match(/actioneditor\.com/g) ?? []).length, (html.match(/support@actioneditor\.com/g) ?? []).length);
	assert.doesNotMatch(html, /mailto:support@actioneditor\.com">Contact support/);

	// No address known: no canonical address, no og:url, and the MCP card a path on the site.
	const nowhere = homepageIdentity(homepageSite({ host: "", origin: null, name: "Example Video", editorHref: null }), NO_DETAILS);
	const bare = guestLandingMetadata(nowhere);
	assert.equal(bare.alternates, undefined);
	assert.equal((bare.openGraph as { url?: string }).url, undefined);
	assert.equal(JSON.parse(landingJsonLd(nowhere)).url, undefined);
	assert.equal(siteMcpUrl(homepageSite({ host: "", origin: null, name: "x", editorHref: null })), "/api/mcp");
});

test("the support link: SUPPORT_EMAIL when it is one valid address, else none", () => {
	const site = (supportEmail?: string) => homepageSite({ host: "video.example.org", origin: "https://video.example.org", name: "x", supportEmail, editorHref: null });
	assert.equal(site(" help@example.org ").supportEmail, "help@example.org");
	assert.equal(site(undefined).supportEmail, null);
	assert.equal(site("not an address").supportEmail, null);
	assert.equal(site("a@b.org?subject=x").supportEmail, null);

	const without = starter(null);
	const links = without.find((b) => b.type === "footer")?.props.links as { href: string }[];
	assert.deepEqual(
		links.map((l) => l.href),
		["/privacy", "/licenses"],
	);
	assert.doesNotMatch(JSON.stringify(without), /mailto:/);
	assert.match(JSON.stringify(starter()), /"mailto:help@example\.org"/);
	// The seed /admin and site pages fall back to is this site's (lib/pages/store.ts, lib/pages/site.ts).
	assert.match(src("lib/pages/store.ts"), /seed: await homepageSeedFor\(locale, site\),/);
	assert.match(src("lib/pages/site.ts"), /await homepageSeedFor\(locale, site\)/);
	assert.match(src("lib/pages/store.ts"), /supportEmail: siteSettings\(\)\.supportEmail \?\? process\.env\.SUPPORT_EMAIL,/);
});

/** A full saved homepage, as actioneditor.com's. */
const seed = fullHomepage as unknown as PageBlock[];
const hero = seed.find((b) => b.type === "hero") as PageBlock;
const features = seed.find((b) => b.type === "features") as PageBlock;
const editor = seed.find((b) => b.type === "editor") as PageBlock;

test("a feature's own picture wins over the built-in screenshot; the hero's replaces the phone screenshot", () => {
	const items = (features.props.items as Record<string, unknown>[]).map((item, i) => (i === 0 ? { ...item, image: "https://cdn.example.org/clip.png", alt: "Our clip" } : item));
	const blocks = sanitizePageBlocks(HOMEPAGE_KIND, [
		{ ...hero, props: { ...hero.props, picture: "/files/hero.png", shotAlt: "Our studio" } },
		editor,
		{ ...features, props: { ...features.props, items } },
	]);
	const html = inEnglish(createElement(GuestLanding, { blocks } as never, createElement("div", { id: "the-editor" })));
	// The first feature: the own picture, not the short-form screenshot.
	assert.match(html, /<img class="ael-shot" src="https:\/\/cdn\.example\.org\/clip\.png" alt="Our clip" loading="lazy" decoding="async"\/>/);
	assert.doesNotMatch(html, /\/landing\/short-form-/);
	assert.match(html, /\/landing\/schedule-/, "the others keep theirs");
	// The hero: the own picture where the screenshot was (shown where it was: narrow and touch screens).
	assert.match(html, /<div class="ael-hero-shot ael-hero-own"><img class="ael-shot" src="\/files\/hero\.png" alt="Our studio"/);
	assert.doesNotMatch(html, /\/landing\/editor-1600\.webp/);
	assert.throws(() => sanitizePageBlocks(HOMEPAGE_KIND, [{ ...hero, props: { ...hero.props, picture: "javascript:x" } }]), PageInputError);
	assert.throws(() => sanitizePageBlocks(HOMEPAGE_KIND, [{ ...features, props: { items: [{ image: "data:image/png;base64,AA" }] } }]), PageInputError);

	// On a page without the editor, an own hero picture shows on every screen; the built-in screenshot stays hidden.
	const css = src("components/pages/site-page.tsx");
	assert.match(css, /\.ael-site \.ael-c \.ael-hero-shot\{display:none\}/);
	assert.match(css, /\.ael-site \.ael-c \.ael-hero-shot\.ael-hero-own\{display:block;/);
});

test("the live editor is optional, at most one; without a shown one the homepage is an ordinary page", () => {
	assert.equal(homepageHasEditor(null), true, "the built-in page runs the editor");
	assert.equal(homepageHasEditor(seed), true);
	assert.equal(homepageHasEditor(seed.filter((b) => b.type !== "editor")), false);
	assert.equal(homepageHasEditor(seed.map((b) => (b.type === "editor" ? { ...b, hidden: true } : b))), false);
	assert.equal(homepageBlocksUsable(seed.filter((b) => b.type !== "editor")), true);
	assert.equal(homepageBlocksUsable([...seed, { ...editor, id: "editor-2" }]), false);
	assert.throws(() => sanitizePageBlocks(HOMEPAGE_KIND, [editor, { ...editor, id: "e2" }]), /at most one Live editor/);
	// The editor's list offers a once-only block again only after it is deleted.
	assert.match(src("components/pages/page-editor.tsx"), /!\(kind\.once\?\.includes\(b\.type\) && blocks\.some\(\(x\) => x\.type === b\.type\)\)/);
});

test("the ordinary homepage: no editor, no landing state, buttons open the editor on its own, the logo goes home", () => {
	const blocks = sanitizePageBlocks(HOMEPAGE_KIND, [
		seed[0],
		{ ...hero, props: { ...hero.props, picture: "/files/hero.png" } },
		{ ...editor, hidden: true },
		features,
		seed.find((b) => b.id === "end") as PageBlock,
	]);
	const identity = homepageIdentity(OTHER, NO_DETAILS);
	const html = inEnglish(createElement(HomepagePage, { blocks, identity, editorHref: "/guest" }));
	const markup = html.replace(/<style>[\s\S]*?<\/style>/g, "");
	assert.doesNotMatch(markup, /data-guest-landing/, "no frame, no box: nothing for the closed state to hide");
	// Even on a document where the old landing page was closed, the copy shows.
	assert.match(html, /html\[data-guest-landing="closed"\] \.ael-site \.ael-c\{display:block\}/);
	assert.ok(!html.includes(GUEST_LANDING_BOOT_SCRIPT));
	assert.doesNotMatch(markup, /the-editor|ael-stage/);
	assert.doesNotMatch(html, /<button/, "every Open the editor is a link");
	// The header's, the hero's and the end's.
	assert.equal((html.match(/<a class="ael-btn[^"]*" href="\/guest">Open the editor<\/a>/g) ?? []).length, 3);
	assert.match(html, /<a href="\/" aria-label="Action Editor"><img class="ael-logo"/);
	assert.equal((html.match(/<h1/g) ?? []).length, 1);
	assert.match(html, /ael-hero-own/);
	assert.match(html, /<code class="ael-code">https:\/\/video\.example\.org\/api\/mcp<\/code>/);
	assert.match(html, /<script type="application\/ld\+json">\{"@context":"https:\/\/schema\.org","@type":"SoftwareApplication","name":"Example Video","url":"https:\/\/video\.example\.org\/"/);
	assert.match(html, /<a href="mailto:help@example\.org">Contact support<\/a>/, "the seed's footer, with this site's address");

	// Guest mode off (or a host without the guest editor): the buttons lead to sign-in.
	const off = inEnglish(createElement(HomepagePage, { blocks, identity, editorHref: null }));
	assert.equal((off.match(/href="\/login\?next=%2Fapp%3Ffrom%3Dguest&amp;site=action-editor&amp;updates=1">Open the editor<\/a>/g) ?? []).length, 3);
	assert.doesNotMatch(off, /href="\/guest"/);

	// /admin's preview draws the same page, without structured data.
	const preview = inEnglish(createElement(HomepagePage, { blocks, identity, editorHref: "/guest", preview: true }));
	assert.doesNotMatch(preview, /ld\+json/);
	assert.match(preview, /href="\/guest">Open the editor/);
});

test("a site page's logo goes home and its buttons open the editor, which is not the front door on an ordinary homepage", () => {
	const header = seed[0];
	const end = seed.find((b) => b.id === "end") as PageBlock;
	const draw = (openHref: string | null | undefined) =>
		inEnglish(createElement(SitePage, { path: "/press", title: "Press", blocks: [end], header, footer: null, openHref, mcpUrl: "https://video.example.org/api/mcp" } as never));
	// The homepage runs the editor: buttons and logo both lead to "/", as before.
	const withEditor = draw("/");
	assert.match(withEditor, /<a href="\/" aria-label="Action Editor">/);
	assert.equal((withEditor.match(/href="\/">Open the editor<\/a>/g) ?? []).length, 2);
	// An ordinary homepage: the buttons open the editor, the logo still goes home.
	const pageOnly = draw("/guest");
	assert.match(pageOnly, /<a href="\/" aria-label="Action Editor">/);
	assert.equal((pageOnly.match(/href="\/guest">Open the editor<\/a>/g) ?? []).length, 2);
	assert.doesNotMatch(pageOnly, /href="\/">Open the editor/);
	// lib/pages/site.ts decides which from the saved homepage.
	assert.match(src("lib/pages/site.ts"), /openHref: homepageHasEditor\(saved\) \? "\/" : site\.editorHref,/);
	assert.match(src("src/screens/site-page.tsx"), /openHref=\{page\.links\.openHref\}/);
});

test("the front door: an ordinary homepage at /, the editor alone at /guest, accounts to /app, the desktop app the editor only", () => {
	const index = src("src/routes/index.tsx");
	// Read before the host is looked at, so every host that redirected "/" to /guest shows it too.
	assert.ok(index.indexOf("const home = await loadHomepagePage();") < index.indexOf("isActionEditorSurface(host, data.site)"));
	assert.match(index, /if \(home\) return <HomepageScreen data=\{home\} \/>;/);
	const home = src("src/screens/homepage.tsx");
	const loader = home.slice(home.indexOf("export const loadHomepagePage"), home.indexOf("export function homepageHead"));
	assert.match(loader, /if \(isDesktopBuild\(\)\) return null;/);
	assert.match(loader, /if \(!saved\.blocks \|\| homepageHasEditor\(saved\.blocks\)\) return null;/);
	// An account goes to its own editor; the redirect is thrown outside the session check's try, so nothing swallows it.
	assert.match(loader, /\} catch \(err\) \{\n\t\tconsole\.error\("\[home\] session check failed", err\);\n\t\}\n\tif \(hasEditorAccount\) throw redirect\(\{ href: "\/app" \}\);/);
	assert.ok(loader.indexOf('throw redirect({ href: "/app" })') < loader.indexOf("return {"));
	// The ordinary page never mounts the editor: neither the guest editor nor the landing page are drawn.
	const page = src("components/pages/homepage-page.tsx");
	assert.doesNotMatch(page, /GuestEditorPage|GuestLandingInput|GUEST_LANDING_BOOT_SCRIPT|BrowserAiBoot/);
	// Where its buttons go: the guest editor where this host serves it, else sign-in.
	assert.match(src("lib/pages/store.ts"), /editorHref: guestEditorEnabled\(\) && isActionEditorSurface\(host, .*\) \? "\/guest" : null,/);
	// The details are saved with the blocks, checked.
	const store = src("lib/pages/store.ts");
	assert.match(store, /const details = rawDetails === undefined \? null : sanitizePageDetails\(given\);/);
	assert.match(store, /\.\.\.\(details \? \{ data: details \} : \{\}\),/);
	assert.match(src("app/api/pages/admin/route.ts"), /saveHomepage\(body\.language, body\.blocks, owner\.userId, body\.details\)/);
});

test("a homepage without the editor sends an agent's pairing link on to the editor", () => {
	const run = (pathname: string, hash: string, search = "") => {
		const sent: string[] = [];
		const location = { pathname, hash, search, replace: (to: string) => sent.push(to) };
		new Function("location", "addEventListener", AGENT_LINK_FORWARD_SCRIPT)(location, () => {});
		return sent;
	};
	const hash = `${AGENT_HASH_PREFIX}4242.abcdef`;
	assert.deepEqual(run("/", hash), [`/guest${hash}`]);
	assert.deepEqual(run("/", "#about"), []);
	assert.deepEqual(run("/guest", hash), []);
	assert.match(src("components/pages/homepage-page.tsx"), /editorHref && !preview \? \([\s\S]*?nonce=\{nonce\}[^>]*AGENT_LINK_FORWARD_SCRIPT/);
});
