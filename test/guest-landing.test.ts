/**
 * guest-landing.test.ts: actioneditor.com/ says what Action Editor is in the
 * HTML the server sends, with the editor itself running in the page, and the
 * page can be closed for good.
 *
 * The front door is the guest editor, whose own HTML is one line until its
 * JavaScript runs ("Loading the editor…"). A link preview, a search engine or
 * a marketplace's listing check reads that HTML and nothing else, so it found
 * a name and four words. Now the front door is a landing page rendered on the
 * server, with the editor itself running in a frame in its hero: what the
 * product does, who it is for, what it costs. It is the same page for every
 * visitor with no account, one click closes it and gives the editor the whole
 * window, and a browser that closed it does not get it again.
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import Module from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	GUEST_LANDING_DESCRIPTION,
	GUEST_LANDING_URL,
	GuestLanding,
	guestLandingMetadata,
} from "../components/guest-editor/guest-landing";
import { GUEST_LANDING_CSS } from "../components/guest-editor/guest-landing-css";
import { GUEST_PANEL_KEY } from "../lib/editor/session";
import messages from "../lib/i18n/messages/en";
import type { PageBlock } from "../lib/pages/types";
import fullHomepage from "./fixtures/full-homepage.json";
import {
	closeGuestLanding,
	GUEST_LANDING_ATTR,
	GUEST_LANDING_BOOT_SCRIPT,
	GUEST_LANDING_BOX_ATTR,
	GUEST_LANDING_CLOSED_EVENT,
	GUEST_LANDING_HASH,
	GUEST_LANDING_KEY,
	GUEST_LANDING_STAGE_ATTR,
	guestLandingFrameInView,
	guestLandingOpen,
	guestLandingPlace,
	guestLandingSeen,
	watchGuestLanding,
} from "../lib/guest/landing-state";
import { UPGRADE_TIERS } from "../lib/plan/tiers";
import { upgradePlanFromSearch } from "../lib/plan/upgrade-link";

const file = (p: string) => new URL(`../${p}`, import.meta.url);
const src = (p: string) => readFileSync(file(p), "utf8");

/** Where the page puts the editor: the test's stand-in for it. */
const EDITOR = '<div id="the-editor"></div>';

/** A full saved homepage (test/fixtures/full-homepage.json), with the plan cards' own text in the English messages. */
const { IntlProvider } = intlModule;

const landingPage = createElement(GuestLanding, { blocks: fullHomepage as unknown as PageBlock[] } as never, createElement("div", { id: "the-editor" }));
const inEnglish = { locale: "en" as const, timeZone: "UTC", messages, children: landingPage };
const html = renderToStaticMarkup(createElement(IntlProvider, inEnglish));

/** What a reader with no JavaScript and no stylesheet gets: the text between the tags. */
const text = html
	.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ")
	.replace(/<[^>]+>/g, " ")
	.replace(/&amp;/g, "&")
	.replace(/&#x27;/g, "'")
	.replace(/\s+/g, " ")
	.trim();

test("the server's HTML says what the product is, who it is for and what it costs", () => {
	assert.equal(html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1], "The video editor your AI can run");
	assert.equal((html.match(/<h1/g) ?? []).length, 1);
	for (const said of [
		"Turn long videos into a library of short-form content",
		"Let ChatGPT, Claude, or Gemini run the editing work",
		"Create, edit, and schedule content from one workspace",
		"over 350 connected tools through MCP",
		"https://www.actioneditor.com/api/mcp",
		"Content creators",
		"Agencies",
		"Small businesses",
		"What can Action Editor create?",
		"Is it free to try?",
		"No account needed to try it.",
	]) {
		assert.ok(text.includes(said), said);
	}
	// A page of copy, not a line of it.
	assert.ok(text.length > 3000, `only ${text.length} characters of text`);
	// Free, then every plan on sale with the price the upgrade grid shows: none since 2026-12-11, so Free alone,
	// in a single card, with no fine print about cancelling and no credits.
	assert.match(html, /<h3>Free<\/h3><p class="ael-plan-price">\$0<\/p>/);
	assert.equal(UPGRADE_TIERS.length, 0);
	assert.match(html, /<div class="ael-plans ael-plans-one">/);
	assert.doesNotMatch(html, /class="ael-fine"/);
	assert.doesNotMatch(text, /cloud credits|\$20|\$97|Cancel a monthly plan/);
	assert.ok(text.includes("Post to your social accounts through your own HighLevel"));
	assert.ok(text.includes("A free account adds saved work and hosted storage."));
	for (const tier of UPGRADE_TIERS) {
		assert.ok(text.includes(tier.name), tier.name);
		assert.ok(text.includes(tier.priceLabel), tier.priceLabel);
		assert.ok(text.includes(tier.tagline), tier.tagline);
	}
	assert.doesNotMatch(text, /content rewards/i);
	// No add-on is sold (Monetize With Ads was removed).
	assert.doesNotMatch(text, /Monetize With Ads|one-time add-on/);
});

test("it leads to the editor, to sign-up, to support and to the privacy policy", () => {
	// Three places close the page for the whole-window editor, and one beside the editor's frame.
	assert.equal((html.match(/<button type="button" class="ael-btn[^"]*">Open the editor<\/button>/g) ?? []).length, 3);
	assert.equal((html.match(/<button type="button" class="ael-btn[^"]*">Open full screen<\/button>/g) ?? []).length, 1);
	// Sign-up is the guest editor's own link, and not one for a crawler to follow.
	const signUp = /<a class="ael-btn[^"]*" href="\/login\?next=%2Fapp%3Ffrom%3Dguest&amp;site=action-editor&amp;updates=1" rel="nofollow">Sign up free<\/a>/g;
	// The bar, the hero, the Free plan's card and the end of the page.
	assert.equal((html.match(signUp) ?? []).length, 4);
	// Every plan on sale has a buy button under it: sign-up first, then that plan's checkout on /upgrade.
	for (const tier of UPGRADE_TIERS) {
		const next = encodeURIComponent(`/upgrade?plan=${tier.productId}`);
		assert.ok(
			html.includes(
				`<a class="ael-btn ael-btn-primary ael-plan-buy" href="/login?next=${next}&amp;site=action-editor&amp;updates=1" rel="nofollow">Buy now</a>`,
			),
			`no buy button for ${tier.name}`,
		);
		assert.equal(upgradePlanFromSearch(`?plan=${tier.productId}`)?.productId, tier.productId);
	}
	assert.equal((html.match(/>Buy now<\/a>/g) ?? []).length, UPGRADE_TIERS.length);
	// A plan that is not on sale opens nothing.
	assert.equal(upgradePlanFromSearch("?plan=prod_fSBL3XgI2Ha3w"), null);
	assert.equal(upgradePlanFromSearch(""), null);
	assert.match(html, /<a href="mailto:support@actioneditor\.com">Contact support<\/a>/);
	assert.match(html, /<a href="\/privacy">Privacy<\/a>/);
});

test("every picture it shows is a file in public/, with a description", () => {
	const imgs = [...html.matchAll(/<img [^>]*>/g)].map((m) => m[0]);
	assert.equal(imgs.length, 4);
	for (const img of imgs) {
		const alt = img.match(/ alt="([^"]*)"/)?.[1] ?? "";
		assert.ok(alt.length > 10, `no description: ${img}`);
		assert.match(img, / width="\d+" height="\d+"/);
		const files = [img.match(/ src="([^"]+)"/)?.[1] ?? "", ...(img.match(/ srcSet="([^"]+)"/)?.[1] ?? "").split(", ").map((s) => s.split(" ")[0])];
		for (const f of files.filter(Boolean)) assert.ok(existsSync(file(`public${f}`)), f);
	}
	// The screenshots carry two widths each.
	assert.equal(imgs.filter((img) => / srcSet="\/landing\/[a-z-]+-\d+\.webp \d+w, \/landing\/[a-z-]+-\d+\.webp \d+w"/.test(img)).length, 3);
	// All lazy: a browser that closed the page fetches none of them, and React
	// preloads any image that is not, closed page or open.
	assert.equal(imgs.filter((img) => / loading="lazy"/.test(img)).length, 4);
	assert.doesNotMatch(html, /<link rel="preload"/);
});

test("the title, description and share card describe the product", () => {
	const meta = guestLandingMetadata();
	// The title is the one its owner saved (lib/pages/homepage-identity.ts), else the site's name.
	assert.equal(meta.title, "Action Editor");
	assert.equal(meta.description, GUEST_LANDING_DESCRIPTION);
	// Lengths a search result and a link preview show whole.
	assert.ok(GUEST_LANDING_DESCRIPTION.length >= 110 && GUEST_LANDING_DESCRIPTION.length <= 160, `${GUEST_LANDING_DESCRIPTION.length}`);
	assert.equal(GUEST_LANDING_URL, "https://www.actioneditor.com/");
	assert.deepEqual(meta.alternates, { canonical: GUEST_LANDING_URL });
	const og = meta.openGraph as unknown as { images: Array<{ url: string; width: number; height: number; alt: string }> };
	assert.equal(og.images[0].url, "https://www.actioneditor.com/landing/og.jpg");
	assert.deepEqual([og.images[0].width, og.images[0].height], [1200, 630]);
	assert.ok(existsSync(file("public/landing/og.jpg")));
	assert.equal((meta.twitter as unknown as { card: string }).card, "summary_large_image");
	// The same facts as structured data, with a price for Free and for each plan on sale.
	const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? "null") as {
		"@type": string;
		name: string;
		url: string;
		offers: Array<{ name: string; price: string; priceCurrency: string }>;
	};
	assert.equal(ld["@type"], "SoftwareApplication");
	assert.equal(ld.name, "Action Editor");
	assert.equal(ld.url, GUEST_LANDING_URL);
	assert.deepEqual(
		ld.offers.map((o) => `${o.name} ${o.price} ${o.priceCurrency}`),
		["Free 0 USD", ...UPGRADE_TIERS.map((t) => `${t.name} ${t.priceLabel.match(/^\$([\d.]+)/)?.[1]} USD`)],
	);
});

/** Runs the script from the page's HTML against a browser made of these three things. */
function boot(opts: { hash?: string; stored?: Record<string, string>; storageThrows?: boolean }): string | null {
	let attr: string | null = null;
	const location = { hash: opts.hash ?? "" };
	const localStorage = {
		getItem(key: string) {
			if (opts.storageThrows) throw new Error("SecurityError");
			return opts.stored?.[key] ?? null;
		},
	};
	const document = {
		documentElement: {
			setAttribute(name: string, value: string) {
				assert.equal(name, GUEST_LANDING_ATTR);
				attr = value;
			},
		},
	};
	new Function("location", "localStorage", "document", GUEST_LANDING_BOOT_SCRIPT)(location, localStorage, document);
	return attr;
}

test("the script in the HTML hides a page that was closed before, ahead of the first paint", () => {
	// It is printed before the page's copy, and before its stylesheet.
	const at = html.indexOf(`<script>${GUEST_LANDING_BOOT_SCRIPT}</script>`);
	assert.equal(at, 0, "the script opens the markup, unescaped");
	assert.ok(html.indexOf("<style>") > at && html.indexOf('<div class="ael"') > html.indexOf("<style>"));
	// A first visit, and anything with no storage (a crawler): the page shows.
	assert.equal(boot({}), null);
	// Closed once: hidden on every later visit.
	assert.equal(boot({ stored: { [GUEST_LANDING_KEY]: "1" } }), "closed");
	// A guest from before the page existed, who closed the account panel: straight to the editor, as before.
	assert.equal(GUEST_PANEL_KEY, "ec.guest.panel");
	assert.equal(boot({ stored: { [GUEST_PANEL_KEY]: "1" } }), "closed");
	// /#about shows it again.
	assert.equal(GUEST_LANDING_HASH, "#about");
	assert.equal(boot({ hash: "#about", stored: { [GUEST_LANDING_KEY]: "1" } }), null);
	// Safari private mode: storage throws, the page shows, nothing breaks.
	assert.equal(boot({ storageThrows: true }), null);
});

type FakeEvent = { type: string; target?: unknown; stopped?: boolean; stopImmediatePropagation?: () => void };
type Listener = (event: FakeEvent) => void;
type Registered = { type: string; listener: Listener; capture: boolean };

/** Something an event can land on: it answers `closest` the way an element in that place would. */
function fakeElement(place: "frame" | "copy" | "popup") {
	return {
		closest(selector: string) {
			if (selector === `[${GUEST_LANDING_STAGE_ATTR}]`) return place === "frame" ? {} : null;
			if (selector === `[${GUEST_LANDING_BOX_ATTR}]`) return place === "popup" ? null : {};
			return null;
		},
	};
}

type Page = {
	attr: () => string | null;
	stored: Record<string, string>;
	/** Every event dispatched on window, in order. */
	events: string[];
	listeners: Registered[];
	/** The editor's frame on screen: where its top and bottom are in the window. */
	frame: { top: number; bottom: number };
	location: { hash: string };
	body: unknown;
	/** Send an event through window's listeners, in the order they were added. False when one stopped it. */
	send: (type: string, target?: unknown) => boolean;
};

/**
 * Just enough of a browser for lib/guest/landing-state.ts, put on globalThis
 * for one call: a 900px-tall window, the landing page in the document (or
 * not), and its frame where the first screen has it.
 */
function withPage<T>(opts: { landing: boolean; hash?: string; stored?: Record<string, string>; storageThrows?: boolean }, run: (page: Page) => T): T {
	const g = globalThis as unknown as Record<string, unknown>;
	const before = { window: g.window, document: g.document };
	let attr: string | null = null;
	const stored = { ...(opts.stored ?? {}) };
	const events: string[] = [];
	const listeners: Registered[] = [];
	const frame = { top: 433, bottom: 1285 };
	const location = { hash: opts.hash ?? "" };
	const body = { closest: () => null };
	const html = { closest: () => null };
	const capture = (options: unknown) => options === true || (typeof options === "object" && options !== null && (options as { capture?: boolean }).capture === true);
	const dispatch = (event: FakeEvent) => {
		events.push(event.type);
		for (const entry of [...listeners]) {
			if (entry.type !== event.type) continue;
			entry.listener(event);
			if (event.stopped) return false;
		}
		return true;
	};
	g.document = {
		body,
		documentElement: Object.assign(html, {
			getAttribute: (name: string) => (name === GUEST_LANDING_ATTR ? attr : null),
			setAttribute: (_name: string, value: string) => {
				attr = value;
			},
			removeAttribute: () => {
				attr = null;
			},
		}),
		querySelector: (selector: string) => {
			if (!opts.landing) return null;
			if (selector === `[${GUEST_LANDING_BOX_ATTR}]`) return {};
			if (selector === `[${GUEST_LANDING_STAGE_ATTR}]`) return { getBoundingClientRect: () => frame };
			return null;
		},
	};
	g.window = {
		innerHeight: 900,
		location,
		localStorage: {
			getItem(key: string) {
				if (opts.storageThrows) throw new Error("SecurityError");
				return stored[key] ?? null;
			},
			setItem(key: string, value: string) {
				if (opts.storageThrows) throw new Error("SecurityError");
				stored[key] = value;
			},
		},
		addEventListener: (type: string, listener: Listener, options?: unknown) => {
			listeners.push({ type, listener, capture: capture(options) });
		},
		removeEventListener: (type: string, listener: Listener, options?: unknown) => {
			const at = listeners.findIndex((l) => l.type === type && l.listener === listener && l.capture === capture(options));
			if (at >= 0) listeners.splice(at, 1);
		},
		dispatchEvent: (event: FakeEvent) => dispatch(event),
	};
	const send = (type: string, target?: unknown) => {
		const event: FakeEvent = {
			type,
			target,
			stopImmediatePropagation() {
				event.stopped = true;
			},
		};
		return dispatch(event);
	};
	try {
		return run({ attr: () => attr, stored, events, listeners, frame, location, body, send });
	} finally {
		g.window = before.window;
		g.document = before.document;
	}
}

test("closing it gives the editor the window, remembers it and tells the editor", () => {
	// On the server, and on a page without the landing page, it is not open.
	assert.equal(guestLandingOpen(), false);
	assert.equal(guestLandingSeen(), false);
	assert.equal(withPage({ landing: false }, () => guestLandingOpen()), false);

	withPage({ landing: true }, (page) => {
		assert.equal(guestLandingOpen(), true);
		assert.equal(guestLandingSeen(), false);
		closeGuestLanding();
		assert.equal(page.attr(), "closed");
		assert.equal(guestLandingOpen(), false);
		assert.ok(page.stored[GUEST_LANDING_KEY], "remembered on this browser");
		// The editor's frame just became the window: it is told to measure itself, then that the page closed.
		assert.deepEqual(page.events, ["resize", GUEST_LANDING_CLOSED_EVENT]);
		assert.equal(guestLandingSeen(), true);
	});
	// The attribute is the one the page carries, and the one the stylesheet hides its copy by.
	assert.ok(html.includes(`<div class="ael" ${GUEST_LANDING_BOX_ATTR}="">`));
	assert.ok(GUEST_LANDING_CSS.includes(`html[${GUEST_LANDING_ATTR}="closed"] .ael-c{display:none}`));
	// Storage that throws: it still closes for this visit, and still says so.
	withPage({ landing: true, storageThrows: true }, (page) => {
		assert.equal(guestLandingSeen(), false);
		closeGuestLanding();
		assert.equal(page.attr(), "closed");
		assert.deepEqual(page.events, ["resize", GUEST_LANDING_CLOSED_EVENT]);
	});
	// An in-app navigation reads the same two keys and the same hash as the script.
	assert.equal(withPage({ landing: true, stored: { [GUEST_PANEL_KEY]: "1" } }, () => guestLandingSeen()), true);
	assert.equal(withPage({ landing: true, hash: "#about", stored: { [GUEST_LANDING_KEY]: "1" } }, () => guestLandingSeen()), false);
	// The buttons that close it are the page's only script, apart from the watch below.
	const controls = src("components/guest-editor/guest-landing-controls.tsx");
	assert.match(controls, /^"use client";/);
	assert.match(controls, /<button type="button" className=\{className\} onClick=\{closeGuestLanding\}>/);
	assert.match(controls, /useEffect\(\(\) => watchGuestLanding\(\), \[\]\);/);
});

test("the editor in the page gets the keyboard only while it is in use", () => {
	const inFrame = fakeElement("frame");
	const onCopy = fakeElement("copy");
	const inPopup = fakeElement("popup");

	withPage({ landing: true }, (page) => {
		const undo = watchGuestLanding();
		// The editor's shortcut service listens for keys after this (on document; here, later on window).
		let reached = 0;
		window.addEventListener("keydown", () => {
			reached++;
		});
		const key = (target: unknown = page.body) => page.send("keydown", target);

		// A reader who has clicked nothing: Space and the arrows scroll the page, not the timeline.
		assert.equal(key(), false);
		assert.equal(reached, 0);
		// A click in the editor: it has the keys, with nothing focused (the preview and the timeline take no focus).
		assert.equal(page.send("pointerdown", inFrame), true, "the click itself is never stopped");
		assert.equal(key(), true);
		assert.equal(reached, 1);
		assert.equal(page.send("keyup", page.body), true);
		// A click on the page's copy: the keys are the page's again.
		page.send("pointerdown", onCopy);
		assert.equal(key(), false);
		assert.equal(page.send("keyup", page.body), false);
		assert.equal(page.send("keypress", page.body), false);
		// Tabbing into the editor counts as a click in it, and tabbing back out as one on the copy.
		page.send("focusin", inFrame);
		assert.equal(key(inFrame), true);
		page.send("focusin", onCopy);
		assert.equal(key(onCopy), false);

		// In use, then scrolled almost out of the window: the reader has moved on, so the keys are the page's.
		page.send("pointerdown", inFrame);
		Object.assign(page.frame, { top: -717, bottom: 135 });
		assert.equal(key(), false);
		// Scrolled back: still in use, no second click needed.
		Object.assign(page.frame, { top: 24, bottom: 876 });
		assert.equal(key(), true);
		// One of the editor's menus or dialogs has the focus: its keys reach it wherever the frame is.
		Object.assign(page.frame, { top: -717, bottom: 135 });
		assert.equal(key(inPopup), true);
		page.send("pointerdown", onCopy);
		assert.equal(key(inPopup), true);
		Object.assign(page.frame, { top: 433, bottom: 1285 });

		// Closed, the editor is the whole window and gets every key, clicked or not.
		closeGuestLanding();
		assert.equal(key(), true);
		// /#about opens the page again, and the frame is told it changed size.
		page.events.length = 0;
		page.location.hash = "#about";
		page.send("hashchange");
		assert.equal(page.attr(), null);
		assert.deepEqual(page.events, ["hashchange", "resize"]);
		assert.equal(key(), false, "and the keys are the page's until the editor is clicked");

		// Ahead of the editor's own listeners: on window, in the capture phase. The
		// wheel is not listened for: the editor only scrolls what is under the pointer.
		const mine = page.listeners.filter((l) => l.type !== "keydown" || l.capture);
		assert.deepEqual(mine.map((l) => `${l.type}${l.capture ? " capture" : ""}`).sort(), [
			"focusin capture",
			"hashchange",
			"keydown capture",
			"keypress capture",
			"keyup capture",
			"pointerdown capture",
		]);
		// The undo takes every one of them off again.
		undo();
		assert.deepEqual(page.listeners.map((l) => l.type), ["keydown"]);
	});

	// A focus before the reader has clicked or pressed anything is the editor's own, as it loads: not in use yet.
	withPage({ landing: true }, (page) => {
		watchGuestLanding();
		page.send("focusin", inFrame);
		assert.equal(page.send("keydown", page.body), false);
	});
	// A page reached without a full load never ran the script in the HTML: the watch closes it.
	withPage({ landing: true, stored: { [GUEST_LANDING_KEY]: "1" } }, (page) => {
		watchGuestLanding();
		assert.equal(page.attr(), "closed");
		assert.equal(page.send("keydown", page.body), true);
	});

	// Where an event landed.
	withPage({ landing: true }, (page) => {
		assert.equal(guestLandingPlace(inFrame as unknown as EventTarget), "frame");
		assert.equal(guestLandingPlace(onCopy as unknown as EventTarget), "page");
		assert.equal(guestLandingPlace(inPopup as unknown as EventTarget), "outside");
		// Nothing focused: the key lands on <body>, which is not one of the editor's dialogs.
		assert.equal(guestLandingPlace(page.body as EventTarget), "page");
		assert.equal(guestLandingPlace(document.documentElement), "page");
		assert.equal(guestLandingPlace(null), "page");
	});
	// How much of the frame is on screen, in a 900px window: a quarter of what could show is enough.
	assert.equal(guestLandingFrameInView({ top: 433, bottom: 1285 }, 900), true, "the first screen");
	assert.equal(guestLandingFrameInView({ top: 24, bottom: 876 }, 900), true);
	assert.equal(guestLandingFrameInView({ top: 600, bottom: 1452 }, 900), true, "a third of the window");
	assert.equal(guestLandingFrameInView({ top: -717, bottom: 135 }, 900), false);
	assert.equal(guestLandingFrameInView({ top: 700, bottom: 1552 }, 900), false);
	// A short window, where the frame is taller than the window: a quarter of the window.
	assert.equal(guestLandingFrameInView({ top: 300, bottom: 820 }, 400), true);
	assert.equal(guestLandingFrameInView({ top: 320, bottom: 840 }, 400), false);
	assert.equal(guestLandingFrameInView({ top: 1000, bottom: 1852 }, 900), false, "below the window");
	assert.equal(guestLandingFrameInView({ top: -900, bottom: -48 }, 900), false, "above it");
	// Nothing is ever cancelled: the browser still scrolls, moves the focus and types.
	assert.doesNotMatch(src("lib/guest/landing-state.ts"), /preventDefault\(/);
});

/** The declarations of one rule in the stylesheet, by its exact selector (outside any @media). */
function rule(selector: string): Record<string, string> {
	const line = GUEST_LANDING_CSS.split("\n@media")[0]
		.split("\n")
		.find((l) => l.startsWith(`${selector}{`));
	assert.ok(line, `no rule for ${selector}`);
	return Object.fromEntries(
		line
			.slice(selector.length + 1, -1)
			.split(";")
			.map((d) => [d.slice(0, d.indexOf(":")), d.slice(d.indexOf(":") + 1)]),
	);
}

test("the page's rules stay out of the editor, and the frame holds everything the editor shows", () => {
	const closed = `html[${GUEST_LANDING_ATTR}="closed"] `;
	const lines = GUEST_LANDING_CSS.split("\n").map((l) => l.trim()).filter((l) => l && l !== "}" && !l.startsWith("@media"));
	// What may be set on the page itself and on the frame: where they are and how big. Visibility and
	// pointer-events are the only two that reach the editor, to keep it out of sight on a phone.
	const box = /^(position|top|left|width|height|min-height|margin|margin-top|border-radius|overflow|contain|background|box-shadow|visibility|pointer-events)$/;
	for (const line of lines) {
		const [selectors, declarations] = [line.slice(0, line.indexOf("{")), line.slice(line.indexOf("{") + 1, -1)];
		for (const selector of selectors.split(",")) {
			const bare = selector.startsWith(closed) ? selector.slice(closed.length) : selector;
			if (/^\.ael(-stage|-rest)?$/.test(bare)) {
				for (const d of declarations.split(";")) assert.match(d.slice(0, d.indexOf(":")), box, line);
			} else {
				// Everything else is under the class on the copy, which the editor is not inside.
				assert.match(bare, /^\.ael-c([ .:]|$)/, line);
			}
		}
	}
	assert.match(html, /<\/div><\/div><section class="ael-stage" data-guest-landing-stage="" aria-label="The Action Editor, live">/);
	// No cascade layer: the app's own styles are all in layers (app/globals.css), so these win.
	assert.doesNotMatch(GUEST_LANDING_CSS, /@layer/);
	assert.match(src("app/globals.css"), /^@layer theme, base, theme_tokens, components, utilities;/);

	// Open: a frame in the page. The editor's position:fixed parts (the account and help
	// buttons, the work bar, toasts) are placed in it, not in the window, so none floats over the copy.
	const frame = rule(".ael-stage");
	assert.equal(frame.position, "relative");
	assert.equal(frame.contain, "layout");
	assert.equal(frame.overflow, "hidden");
	const size = /^max\((\d+)px,calc\(100dvh - (\d+)px\)\)$/.exec(frame.height);
	assert.ok(size, frame.height);
	const frameHeight = (windowHeight: number) => Math.max(Number(size[1]), windowHeight - Number(size[2]));
	// Those parts are sized by the window: the account and help panels sit 80px above the
	// bottom and may be 75vh tall. The frame is the window less a margin so that they fit in it.
	for (const file of ["packages/actioneditor-editor/editor/AccountHub.tsx", "packages/actioneditor-editor/tour/TourHub.tsx"]) {
		const panel = /className="fixed bottom-(\d+) right-6 z-\[calc\(var\(--layer-hub\)\+1\)\] [^"]*max-h-\[(\d+)vh\]"/.exec(src(file));
		assert.ok(panel, `${file}: the panel's place`);
		// Tailwind's bottom-20 is 80px.
		const [lift, share] = [Number(panel[1]) * 4, Number(panel[2]) / 100];
		assert.deepEqual([lift, share], [80, 0.75]);
		for (let windowHeight = 400; windowHeight <= 2200; windowHeight += 50) {
			assert.ok(frameHeight(windowHeight) >= lift + windowHeight * share, `${file}: a ${windowHeight}px window`);
		}
	}
	// Closed: the frame is the window, as the guest editor always was, and nothing is contained.
	const whole = rule(`${closed}.ael-stage`);
	assert.deepEqual(
		[whole.position, whole.top, whole.left, whole.width, whole.height, whole.contain, whole.visibility, whole["pointer-events"]],
		["fixed", "0", "0", "100%", "100dvh", "none", "visible", "auto"],
	);
	// A narrow screen, or a touch screen of any width: an editor in a page scrolled by touch takes
	// the touches. So it waits out of sight at full size, a screenshot stands in the hero,
	// and closing the page (the rule above outranks this one) shows it.
	const touch = /\n@media \(max-width:900px\),\(hover:none\) and \(pointer:coarse\)\{\n([\s\S]*?)\n\}\n/.exec(GUEST_LANDING_CSS)?.[1].split("\n");
	assert.ok(touch);
	assert.equal(
		touch[0],
		".ael-stage{position:fixed;top:0;left:0;width:100%;height:100dvh;margin:0;border-radius:0;box-shadow:none;contain:none;visibility:hidden;pointer-events:none}",
	);
	assert.ok(touch.includes(".ael-c .ael-stage-bar{display:none}"));
	assert.ok(touch.some((l) => l.startsWith(".ael-c .ael-hero-shot{display:block;")));
	assert.equal(rule(".ael-c .ael-hero-shot").display, "none");
});

test("the guest page puts the editor in the page on the front door, and alone on a template's address", () => {
	const page = src("src/screens/guest.tsx");
	const route = src("src/routes/guest.{-$templateId}.tsx");
	const landing = src("components/guest-editor/guest-landing.tsx");
	// Rendered on the server both: the copy is in the response, not added by the browser.
	assert.doesNotMatch(page, /^"use client"/);
	assert.doesNotMatch(landing, /^"use client"/);
	assert.doesNotMatch(route, /ssr: false/);
	assert.doesNotMatch(landing, /\buse(State|Effect)\(/);
	// One editor, defined once, with the in-browser AI ledger beside it as before.
	const editor = /const editor = \(\s*<>([\s\S]*?)<\/>\s*\);/.exec(page)?.[1] ?? "";
	assert.match(editor, /<BrowserAiBoot guest \/>\s*<GuestEditorPage templateId=\{templateId\} \/>/);
	assert.match(route, /templateId=\{templateId \?\? null\}/);
	assert.equal((page.match(/<GuestEditorPage /g) ?? []).length, 1);
	// /guest/<local template id>: that visitor is back at their work, so the whole window, as it was.
	// So is /guest when the homepage is an ordinary page without its live editor (test/homepage-identity.test.ts).
	assert.match(page, /const saved = !desktop && !data\.templateId \? await savedHomepageEntry\(locale\) : null;\n\t\tconst landing = saved !== null && homepageHasEditor\(saved\.blocks\);/);
	const alone = page.indexOf('if (!landing) {\n\t\treturn <div className="max-w-[100vw] overflow-x-hidden h-[100dvh] flex flex-col bg-gray-1">{editor}</div>;');
	assert.ok(alone > 0);
	// The front door: the same editor inside the page, filling whatever frame the page gives it.
	const inPage = page.search(/<GuestLanding(?: nonce=\{nonce\})?(?: chatWidgetId=\{chatWidgetId\})?(?: blocks=\{homepage\})?(?: identity=\{identity \?\? undefined\})?>\s*<div className="max-w-\[100vw\] overflow-x-hidden h-full flex flex-col bg-gray-1">\{editor\}<\/div>\s*<\/GuestLanding>/);
	assert.ok(inPage > alone);
	// An account is sent to its own editor first, so it never gets the page.
	// The loader answers with the redirect before it has anything for the page to show.
	const toOwnEditor = page.indexOf('if (hasEditorAccount) throw redirect({ href: "/app" });');
	assert.ok(toOwnEditor > 0 && toOwnEditor < page.indexOf("const landing = ") && toOwnEditor < alone);
	assert.match(route, /loader: \(\{ params, deps \}\) => getGuestPage\(/);
	// The front door's title and share card; a template's address keeps the site's.
	assert.match(route, /head: \(\{ loaderData \}\) => guestHead\(loaderData\)/);
	// Whose page it is comes from the server (lib/pages/homepage-identity.ts): the title its owner saved for the reader's language.
	assert.match(page, /identity: landing && saved \? homepageIdentity\(await homepageSiteForRequest\(\), saved\.details\) : null,/);
	assert.match(page, /return data\?\.identity \? headFromMetadata\(guestLandingMetadata\(data\.identity\)\) : \{\};/);
	// In the HTML it sits where the page's screenshot of it was: under the headline, above the first section.
	const at = html.indexOf(`<section class="ael-stage" ${GUEST_LANDING_STAGE_ATTR}="" aria-label="The Action Editor, live">${EDITOR}</section>`);
	assert.ok(at > html.indexOf("</h1>"));
	assert.ok(at < html.indexOf("<h2>Give AI the tools to create and publish your content</h2>"));
	assert.equal(html.split(EDITOR).length, 2, "once");
	// The plans and the free account's list are the app's own, not a copy that can drift.
	// The plan cards are a client component so they share components/plan-text.ts with the upgrade grid; it still renders on the server.
	// The homepage is blocks: the plans block draws them.
	assert.match(src("components/pages/block-views.tsx"), /<GuestLandingPlans signUpHref=\{context\.signUpHref\} \/>/);
	const plans = src("components/guest-editor/guest-landing-plans.tsx");
	assert.match(plans, /import \{ UPGRADE_TIERS \} from "@\/lib\/plan\/tiers";/);
	assert.match(plans, /\{GUEST_BENEFITS\.map\(/);
});

test("the account panel waits for the page to close, and is not counted as shown before it", () => {
	const hub = src("packages/actioneditor-editor/editor/AccountHub.tsx");
	assert.match(hub, /import \{ GUEST_LANDING_CLOSED_EVENT, guestLandingOpen \} from "@\/lib\/guest\/landing-state";/);
	const effect = hub.match(/if \(!isOwner \|\| !guest \|\| !editorInitialized \|\| guestPanelDismissed\(\)\) return;\n([\s\S]*?)\n\t\}, \[isOwner, guest, editorInitialized, open\]\);/)?.[1];
	assert.ok(effect, "the first-visit effect");
	assert.match(effect, /const waiting = guestLandingOpen\(\);/);
	assert.match(effect, /if \(waiting\) window\.addEventListener\(GUEST_LANDING_CLOSED_EVENT, show, \{ once: true \}\);\s*else show\(\);/);
	// Shown and logged in one place, after the delay.
	assert.equal((hub.match(/logGuestEvent\("guest_panel_shown"\)/g) ?? []).length, 1);
	assert.match(effect, /const show = \(\) => \{\s*t = window\.setTimeout\(\(\) => \{\s*open\(\);\s*logGuestEvent\("guest_panel_shown"\);\s*\}, GUEST_PANEL_DELAY_MS\);/);
	// Browser-safe, like everything else the guest editor loads.
	const state = src("lib/guest/landing-state.ts");
	assert.doesNotMatch(state, /from "@\/lib\/(entitlements|supabase|whop-sdk|fleet|mcp\/relay)/);
	assert.doesNotMatch(state, /from "(fs|node:fs|child_process|sharp)"/);
});
