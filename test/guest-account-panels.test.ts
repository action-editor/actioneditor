/**
 * The editor panels that only work with an account (API keys and Devices in
 * Connect AI apps, Generate → Links, Research) show a
 * guest one sign-up card: what the feature does, that it needs a free
 * account, and Sign up free. They ask the server for nothing, so a guest never
 * sees a 401 or an empty state the server's refusal made. An account sees
 * them as before.
 */
import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ReactModule from "react";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";


const { createElement } = ReactModule;
// tsx compiles files the root tsconfig excludes (packages/actioneditor-editor) with
// the classic JSX transform, which calls the global React; Next uses react-jsx.
(globalThis as Record<string, unknown>).React = ReactModule;
// Those files import "@actioneditor/ui", whose package exports only an "import"
// condition, which tsx's require cannot use: point it and its subpaths at the
// source, as the package's exports map and packages/actioneditor-editor/tsconfig.json do.
const uiSrc = (sub: string) => fileURLToPath(new URL(`../packages/actioneditor-ui/src/${sub}`, import.meta.url));
const UI_SUBPATH_EXT: Record<string, string> = { components: ".tsx", hooks: ".tsx", lib: ".ts" };
function uiSource(request: string): string {
	if (request === "@actioneditor/ui") return uiSrc("index.ts");
	const sub = /^@actioneditor\/ui\/(components|hooks|lib)\/(.+)$/.exec(request);
	return sub ? uiSrc(`${sub[1]}/${sub[2]}${UI_SUBPATH_EXT[sub[1]]}`) : request;
}
const loader = Module as unknown as {
	_resolveFilename: (request: string, ...rest: unknown[]) => string;
	/** Node 22.15 and later: the installed types do not know it yet. */
	registerHooks: (hooks: { resolve: (name: string, from: unknown, next: (name: string, from: unknown) => unknown) => unknown }) => { deregister: () => void };
};
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
	return resolveFilename.call(this, uiSource(request), ...rest);
};

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** Run with the editor session set the way a guest page (or an account's editor) sets it. */
async function as<T>(mode: "guest" | "account", run: () => T): Promise<T> {
	const { setEditorSessionMode } = await import("../lib/editor/session");
	setEditorSessionMode(mode);
	try {
		return run();
	} finally {
		setEditorSessionMode("account");
	}
}

/** Collect the sign-up requests dispatched while `run` runs. */
async function signupRequests(run: () => void): Promise<unknown[]> {
	const { UPGRADE_REQUIRED_EVENT } = await import("../lib/plan/upgrade-offers");
	const target = new EventTarget();
	const seen: unknown[] = [];
	target.addEventListener(UPGRADE_REQUIRED_EVENT, (event) => seen.push((event as CustomEvent).detail));
	const g = globalThis as { window?: unknown };
	g.window = target;
	try {
		run();
	} finally {
		delete g.window;
	}
	return seen;
}

function findElement(node: ReactNode, match: (el: ReactElement) => boolean): ReactElement | null {
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = findElement(child, match);
			if (found) return found;
		}
		return null;
	}
	if (!node || typeof node !== "object" || !("props" in node)) return null;
	const el = node as ReactElement<{ children?: ReactNode }>;
	if (match(el)) return el;
	return findElement(el.props.children, match);
}

test("requestSignup can name what the guest asked for, and the prompt's title uses it", async () => {
	const { requestSignup } = await import("../lib/plan/upgrade-offers");
	const seen = await signupRequests(() => {
		requestSignup("cloud_compute", "cloud", undefined, "API keys");
		requestSignup("comfy", "device", "Too big for this phone.");
	});
	assert.deepEqual(seen, [
		{ feature: "cloud_compute", signup: { reason: "cloud", title: "API keys" } },
		{ feature: "comfy", signup: { reason: "device", detail: "Too big for this phone." } },
	]);
	const dialog = src("components/feature-upgrade-dialog.tsx");
	assert.match(dialog, /const copy = signup\?\.title \? \{ \.\.\.featureCopy, title: signup\.title \} : featureCopy;/);
	assert.match(dialog, /: FEATURE_COPY\[feature\]\.title,/);
	assert.match(dialog, /t\("signupTitle", \{ title: copy\.title \}\)/);
	assert.match(src("lib/i18n/messages/en/plans.json"), /"signupTitle": "Sign up free for \{title\}"/);
	// The listener passes the whole signup object on to the dialog.
	assert.match(src("components/upgrade-required-listener.tsx"), /\.\.\.\(next\.signup \? \{ signup: next\.signup \} : \{\}\)/);
});

test("the card's Sign up free opens the sign-up prompt named for the panel, and Log in is beside it", async () => {
	const { GuestSignupCard, GuestSignupCardBody } = await import("../packages/actioneditor-editor/editor/GuestSignupCard");
	// The card's text comes from use-intl: render it in English, as the app's root layout provides.
	const { IntlProvider } = intlModule;
	const { default: messages } = await import("../lib/i18n/messages/en");
	const props = { panel: "api-keys", name: "API keys", title: "Connect your AI apps", body: "What it does." };
	const html = renderToStaticMarkup(
		createElement(IntlProvider, { locale: "en", messages, children: createElement(GuestSignupCard, props) }),
	);
	assert.match(html, /data-guest-signup="api-keys"/);
	assert.match(html, /Connect your AI apps/);
	assert.match(html, /This needs a free account\./);
	assert.match(html, /<button type="button"[^>]*>Sign up free<\/button>/);
	assert.match(html, /<a href="[^"]*site=action-editor[^"]*"[^>]*>Log in<\/a>/);
	const button = findElement(GuestSignupCardBody({ ...props, t: (key) => key }), (el) => el.type === "button");
	assert.ok(button, "the card has a button");
	const seen = await signupRequests(() => (button.props as { onClick: () => void }).onClick());
	assert.deepEqual(seen, [{ feature: "cloud_compute", signup: { reason: "cloud", title: "API keys" } }]);
});

test("API keys and Devices: a guest gets the card, no form, no Refresh; an account gets the panel", async () => {
	const { ApiKeysPanel } = await import("../packages/actioneditor-editor/editor/ApiKeysPanel");
	const { DevicesPanel } = await import("../packages/actioneditor-editor/editor/DevicesPanel");
	// The panels' text comes from use-intl: render them in English, as the app's root layout provides.
	// Through require, as the panels load it: an import gives a second copy whose context they cannot see.
	const { IntlProvider } = intlModule;
	const { default: messages } = await import("../lib/i18n/messages/en");
	const inEnglish = (el: ReactElement) =>
		renderToStaticMarkup(createElement(IntlProvider, { locale: "en", messages, children: el }));
	const renderAll = () => ({
		keys: inEnglish(createElement(ApiKeysPanel, { embedded: true, hideHeader: true, isOpen: true })),
		devices: inEnglish(createElement(DevicesPanel, { embedded: true, isOpen: true, onClose: () => {} })),
	});

	const guest = await as("guest", renderAll);
	assert.match(guest.keys, /data-guest-signup="api-keys"/);
	assert.doesNotMatch(guest.keys, /data-tour="api-key-create"/);
	assert.doesNotMatch(guest.keys, /Key name/);
	assert.match(guest.devices, /data-guest-signup="devices"/);
	assert.doesNotMatch(guest.devices, /Refresh/);
	for (const html of Object.values(guest)) {
		assert.match(html, />Sign up free</);
		assert.doesNotMatch(html, /failed \(\d+\)|Unauthorized/);
	}

	const account = await as("account", renderAll);
	for (const html of Object.values(account)) assert.doesNotMatch(html, /data-guest-signup/);
	assert.match(account.keys, /data-tour="api-key-create"/);
	assert.match(account.devices, /Refresh/);

	// The loads run from effects, which a server render skips: they are guarded in the source.
	assert.match(src("packages/actioneditor-editor/editor/ApiKeysPanel.tsx"), /if \(isOpen && getEditorHost\(\)\.libraries\.account\) \{\s*load\(\);/);
	assert.match(src("packages/actioneditor-editor/editor/DevicesPanel.tsx"), /if \(isOpen && getEditorHost\(\)\.libraries\.account\) load\(\);/);
});

test("Links: a guest gets the card and loads nothing; signed in, the fRedirect panel", async () => {
	const { FredirectLinksPanel } = await import("../packages/actioneditor-editor/editor/FredirectLinksPanel");
	// The panel's text comes from use-intl: render it inside the English messages.
	// Through require, as the panel loads it: an import gives a second copy whose context it cannot see.
	const { IntlProvider } = intlModule;
	const { default: linksMessages } = await import("../lib/i18n/messages/en");
	const linksPanel = () =>
		createElement(IntlProvider, { locale: "en", messages: linksMessages, children: createElement(FredirectLinksPanel, {}) });
	const guest = await as("guest", () => renderToStaticMarkup(linksPanel()));
	assert.match(guest, /data-guest-signup="links"/);
	assert.match(guest, /Make short links/);
	const panel = src("packages/actioneditor-editor/editor/FredirectLinksPanel.tsx");
	// The connection read (and so every list after it) waits on a signed-in account.
	assert.match(panel, /useFredirectConnection\(!guest\)/);
	assert.match(panel, /useEffect\(\(\) => \{\s*if \(enabled\) void reload\(\);/);
	const signedIn = await as("account", () => renderToStaticMarkup(linksPanel()));
	assert.doesNotMatch(signedIn, /data-guest-signup/);
	assert.match(signedIn, /data-fredirect-links/);
});

test("Research: a guest keeps Following and Saved in this browser, and nothing is requested", () => {
	const panel = src("packages/actioneditor-editor/editor/InspirationPanel.tsx");
	// A guest (or an editor with no account routes) gets the browser's store; every read and write goes through it.
	assert.match(panel, /const onDevice = guest \|\| !getEditorHost\(\)\.libraries\.account;/);
	assert.match(panel, /const store: ResearchStore = onDevice \? deviceResearchStore : accountResearchStore;/);
	assert.doesNotMatch(panel, /GuestSignupCard\s/);
	// The panel body fetches nothing itself: lists and their notes go through the store, the steer choice through the pipeline.
	const body = panel.slice(panel.indexOf("export function InspirationPanel("), panel.indexOf("function LocalResearchHandoff("));
	assert.doesNotMatch(body, /fetch\(/);
	assert.match(body, /setPipelineSteerChoice\(pipelineId, id \? \{ where: steerWhere, listId: id \} : null\)/);
	assert.match(body, /\{pipelineId && \(\s*<button/);
	assert.match(body, /\{!store\.onDevice && libraryRole === "owner" && \(/);
	assert.match(body, /\{openLibraryId && !store\.onDevice && \(\s*<EntityShareDialog/);
	assert.match(body, /\{store\.onDevice \? null : \(\s*<LocalResearchHandoff/);
	for (const tab of ["following", "saved"]) {
		assert.match(panel, new RegExp(`\\{tab === "${tab}" && \\(`), tab);
	}
	// The device store never talks to a server.
	const store = src("packages/actioneditor-editor/editor/research-store.ts");
	const device = store.slice(store.indexOf("export const deviceResearchStore"));
	assert.doesNotMatch(device, /fetch\(|call\(/);
	assert.doesNotMatch(src("packages/actioneditor-editor/services/local-research.ts"), /fetch\(/);
	// The weekly viral feed is gone (nothing fills it any more): no tab, no load.
	assert.doesNotMatch(panel, /tab === "week"|inspiration\/discover|panel\.tabs\.week/);
	const research = src("lib/i18n/messages/en/research.json");
	assert.doesNotMatch(research, /"week"/);
	assert.match(research, /"onDeviceHint": "Kept in this browser only/);
	// The trending links sit above the tabs, each with its platform's name.
	const trending = panel.indexOf("data-research-trending");
	assert.ok(trending > 0 && trending < panel.indexOf('t("panel.tabs.following")'));
	assert.match(panel, /t\(`panel\.platforms\.\$\{site\.slug\}`\)/);
	assert.match(research, /"platforms": \{[\s\S]*"tiktok": "TikTok"/);
});

test("Settings → Keys says whose AI and which settings page a HighLevel workflow uses by this site's own name, in every language", async () => {
	const { KeysPanel } = await import("../packages/actioneditor-editor/editor/settings/KeysPanel");
	const { LOCALES } = await import("../lib/i18n/locales");
	const { publicSite, setPublicSite } = await import("../lib/site/public-site");
	const product = publicSite();
	const highLevel = { locationId: "loc1", companyId: "co1" };
	const page = async (locale: string, name: string) => {
		setPublicSite({ ...product, name });
		const { default: messages } = await import(`../lib/i18n/messages/${locale}/index.ts`);
		const html = [null, highLevel].map((hl) => renderToStaticMarkup(createElement(intlModule.IntlProvider, { locale, messages, children: createElement(KeysPanel, { guest: true, highLevel: hl } as never) } as never)));
		return html.join("\n").replaceAll("&#x27;", "'");
	};
	try {
		for (const locale of LOCALES) {
			const [before, own] = [await page(locale, "Action Editor"), await page(locale, "Acme Video")];
			assert.ok(own.split("Acme Video").length > 3, locale);
			assert.equal(own.replaceAll("Acme Video", "Action Editor"), before, locale);
		}
		assert.match(await page("fr", "Studio Nord"), /l'IA de Studio Nord/);
	} finally {
		setPublicSite(product);
	}
});

test("a guest's avatar whose pictures cannot be inspected: a site says so, and only the Claude artifact names another place for it", async (t) => {
	const { mount } = await import("./helpers/dom");
	const { LocalAvatarDialog } = await import("../packages/actioneditor-editor/editor/LocalAvatarDialog");
	const { default: messages } = await import("../lib/i18n/messages/en");
	const avatar = { id: "a1", name: "Ann", subjectKind: "human", bio: null, interests: null, sourceImages: [{ url: "https://files.test/1.jpg" }, { url: "https://files.test/2.jpg" }], clips: [] };
	const dialog = createElement(LocalAvatarDialog, { avatar: avatar as never, onClose: () => {}, onSaved: () => {} });
	const elsewhere = "Inspect could not run here: its models do not load in this copy. Tags you type by hand still work, and Inspect works on actioneditor.com and in the desktop app.";
	for (const [where, loads, says] of [
		// The part of the page that inspects does not load, as after an update of the site.
		["site", false, "Inspect failed"],
		["artifact", false, elsewhere],
		// There is no Image here, so no picture can be read.
		["site", true, "2 files could not be inspected."],
		["artifact", true, elsewhere],
	] as const)
		await t.test(`${where}, ${loads ? "no picture can be read" : "Inspect does not load"}`, async (t) => {
			const page = await mount(t, createElement(intlModule.IntlProvider, { locale: "en", messages, children: dialog } as never));
			const { body, defaultView } = page.root.ownerDocument;
			Object.assign(globalThis, { Element: defaultView?.Element });
			const loading = loader.registerHooks({
				resolve(name, from, next) {
					if (!loads && name === "./look-inspect-client") throw new Error("not there");
					return next(name, from);
				},
			});
			t.after(() => {
				loading.deregister();
				Reflect.deleteProperty(globalThis, "Element");
			});
			if (where === "artifact") body.appendChild(Object.assign(page.root.ownerDocument.createElement("script"), { id: "claude-artifacts-manifest" }));
			await page.press(page.button("Inspect 50", body));
			// That part of the page is fetched only now, which can take longer than a press waits.
			for (let tries = 0; tries < 400 && !body.querySelector("p.text-red-11"); tries++) await ReactModule.act(async () => void (await new Promise((later) => setTimeout(later, 25))));
			assert.equal(body.querySelector("p.text-red-11")?.textContent, says);
		});
});

console.log("guest-account-panels: all assertions passed");
