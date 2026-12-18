/**
 * white-screen-guard.test.ts: a failure on actioneditor.com never ends on a
 * blank white page, and the page it ends on says what broke.
 *
 * actioneditor.com showed an iPhone a white screen with nothing to go on. The
 * app had no error boundaries, so a render error fell to the framework's
 * built-in page, and a Supabase or cookie failure in the guest page's session
 * check was a server error on the front door. Now every boundary is dark with
 * inline colors (no stylesheet needed), reloads, retries, logs, and prints the
 * message and digest small enough for a phone screenshot; and the session
 * check falls through to the guest editor.
 *
 * The boundaries: app/error.tsx (the router's default, src/router.tsx), the
 * guest editor's own (the / and /guest routes), and the last one, RootError
 * in src/routes/__root.tsx, a document of its own around app/error.tsx.
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import Module from "node:module";
import { test } from "node:test";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import messages from "../lib/i18n/messages/en";
import { STANDALONE_DARK } from "../lib/theme/standalone-page";

/** The error pages' inline dark background (lib/theme/standalone-page.ts). */
const DARK = STANDALONE_DARK.page;

const file = (p: string) => new URL(`../${p}`, import.meta.url);
const src = (p: string) => readFileSync(file(p), "utf8");

const ROOT = "src/routes/__root.tsx";
const ROUTER = "src/router.tsx";
const APP_ERROR = "app/error.tsx";
const GUEST_ERROR = "app/(workspace)/guest/[[...templateId]]/error.tsx";
const BOUNDARIES = [APP_ERROR, GUEST_ERROR];
const GUEST_ROUTES = ["src/routes/index.tsx", "src/routes/guest.{-$templateId}.tsx"];
const GUEST_PAGE = "src/screens/guest.tsx";

/** The last boundary's source: RootError in the root route, up to the next component. */
function rootError(): string {
	const s = src(ROOT);
	const start = s.indexOf("function RootError(");
	assert.ok(start >= 0, "the root route has RootError");
	return s.slice(start, s.indexOf("\nfunction ", start + 1));
}

/** Whether a #rrggbb colour is dark (every channel in the lowest fifth). */
const isDarkHex = (hex: string) => [1, 3, 5].every((i) => Number.parseInt(hex.slice(i, i + 2), 16) < 51);

type BoundaryProps = { error: unknown; retry: () => void };

async function boundary(p: string): Promise<ComponentType<BoundaryProps>> {
	return ((await import(`../${p}`)) as { default: ComponentType<BoundaryProps> }).default;
}

// The guest boundary's text comes from use-intl, under the root layout's provider: render in English.
// Through require, as the boundary loads it: an import gives a second copy whose context it cannot see.
const { IntlProvider } = intlModule;

function render(Boundary: ComponentType<BoundaryProps>, error: unknown): string {
	const children = createElement(Boundary, { error, retry: () => {} });
	return renderToStaticMarkup(createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages, children }));
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;");

test("the three boundaries exist, and every route reaches one", () => {
	for (const p of BOUNDARIES) {
		assert.ok(existsSync(file(p)), `${p} exists`);
		const s = src(p);
		assert.match(s, /^"use client";\n/, `${p} starts with "use client"`);
		assert.match(s, /^export default function \w+\(\{ error, retry \}/m, p);
	}
	// A page with no boundary of its own gets app/error.tsx; the root's own failure gets RootError.
	const router = src(ROUTER);
	assert.match(router, /import AppError from "@\/app\/error";/);
	assert.match(router, /defaultErrorComponent: \(\{ error, reset \}\) => <AppError error=\{error\} retry=\{reset\} \/>,/);
	assert.match(src(ROOT), /^\terrorComponent: RootError,$/m);
	// Both addresses of the guest editor use its own boundary.
	for (const p of GUEST_ROUTES) {
		const s = src(p);
		assert.match(s, /import GuestError from "@\/app\/\(workspace\)\/guest\/\[\[\.\.\.templateId\]\]\/error";/, p);
		assert.match(s, /errorComponent: \(\{ error, reset \}\) => <GuestError error=\{error\} retry=\{reset\} \/>,/, p);
	}
});

test("the last boundary renders its own document, dark on <html>, around an inline-styled page", () => {
	const s = rootError();
	assert.match(s, /<html\b/);
	assert.match(s, /<body\b/);
	assert.match(s, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
	// It needs none of the root's data: the root's loader may be what failed.
	assert.doesNotMatch(s, /useLoaderData|IntlProvider|AppTheme/);
	// Dark on <html>, inline. <body> sets no colour of its own over it, and
	// what it holds is src/last-error.tsx, dark inline on its outermost element.
	const background = s.match(/<html[^>]*style=\{\{ backgroundColor: ("#[0-9a-f]{6}"|STANDALONE_DARK\.page)[ ,]/)?.[1];
	assert.ok(background, "<html> carries an inline background");
	assert.ok(isDarkHex(background === "STANDALONE_DARK.page" ? DARK : background.slice(1, -1)), `<html> is dark (${background})`);
	assert.match(s, /colorScheme: "dark"/);
	const body = s.match(/<body\b[^>]*>/)?.[0] ?? "";
	assert.doesNotMatch(body, /className=|background/, "<body> leaves the dark <html> showing");
	assert.match(s, /<body[^>]*>\s*<LastError error=\{error\} retry=\{reset\} \/>/);
	assert.doesNotMatch(s, /className=/, "the document itself has inline styles only");
});

// The stylesheet is not loaded on the last boundary (RootError has no
// HeadContent), so what it shows styles itself: app/global-error.tsx did the
// same before the move to TanStack Start.
test("the last boundary does not depend on a stylesheet it never loads", () => {
	const page = src("src/last-error.tsx");
	assert.doesNotMatch(page, /className=/, "inline styles only");
	assert.match(page, /page: \{[^}]*backgroundColor: STANDALONE_DARK\.page,/s);
	assert.match(page, /reloadOnceForStaleDeploy\(error\);/);
	assert.match(page, /onClick=\{\(\) => retry\(\)\}/);
	assert.match(page, /\{describeError\(error\)\}/);
	assert.doesNotMatch(rootError(), /<HeadContent \/>|rel="stylesheet"/);
});

test("each boundary logs, reloads, retries and prints the message and digest", async () => {
	for (const p of BOUNDARIES) {
		const s = src(p);
		assert.match(s, /useEffect\(\(\) => \{\s*console\.error\([^)]*error\);\s*(\/\/[^\n]*\n\s*reloadOnceForStaleDeploy\(error\);\s*)?\}, \[error\]\);/, `${p} logs the error`);
		assert.match(s, /onClick=\{\(\) => window\.location\.reload\(\)\}/, `${p} has Reload`);
		assert.match(s, /onClick=\{\(\) => retry\(\)\}/, `${p} has Try again`);
		assert.match(s, /error\.digest/, `${p} reads the digest`);

		const Boundary = await boundary(p);
		const server = render(Boundary, Object.assign(new Error("Server Components render failed"), { digest: "2381724593" }));
		assert.match(server, /Something went wrong on this device/, p);
		assert.match(server, /src="\/action-editor-logo-dark\.png"/, p);
		assert.match(server, />Reload</, p);
		assert.match(server, />Try again</, p);
		assert.match(server, /Server Components render failed\ndigest: 2381724593/, `${p} shows the digest`);

		const client = render(Boundary, new TypeError("undefined is not an object (evaluating navigator.gpu)"));
		assert.match(client, /TypeError: undefined is not an object \(evaluating navigator\.gpu\)/, `${p} shows the message`);
		assert.doesNotMatch(client, /digest:/, `${p} prints no digest for a browser error`);

		// Never white: the outermost element (or <html>) carries the dark background inline.
		// (React puts the logo's preload <link> first outside a document; skip it.)
		const outermost = server.replace(/^(<link[^>]*\/>)+/, "");
		assert.match(outermost, new RegExp(`^<[a-z]+[^>]*style="[^"]*background-color:${DARK}`), `${p} is dark without the stylesheet`);

		// A thrown non-Error must not break the boundary that shows it.
		assert.match(render(Boundary, "a thrown string"), /a thrown string/, p);
		assert.match(render(Boundary, null), /<pre[^>]*>null<\/pre>/, p);
		assert.match(render(Boundary, Object.create(null)), /<pre[^>]*>Unknown error<\/pre>/, p);
	}
});

test("the guest boundary links Sign up free and Log in through guestSignInHref", async () => {
	const s = src(GUEST_ERROR);
	assert.match(s, /import \{ guestSignInHref \} from "@\/lib\/editor\/session";/);
	assert.match(s, /href=\{guestSignInHref\(\)\}/);
	assert.match(s, /href=\{guestSignInHref\(\{ updates: false \}\)\}/);
	const { guestSignInHref } = await import("../lib/editor/session");
	const html = render(await boundary(GUEST_ERROR), new Error("boom"));
	assert.ok(html.includes(`href="${escapeHtml(guestSignInHref())}"`), "Sign up free goes to sign-in with updates");
	assert.ok(html.includes(`href="${escapeHtml(guestSignInHref({ updates: false }))}"`), "Log in goes to sign-in");
	assert.match(html, />Sign up free</);
	assert.match(html, />Log in</);
});

test("the guest page's session check falls through to the guest editor, and the redirect stays outside the try", () => {
	const page = src(GUEST_PAGE);
	const block = page.match(/\t\ttry \{\n([\s\S]*?)\n\t\t\} catch \((\w+)\) \{\n([\s\S]*?)\n\t\t\}\n/);
	assert.ok(block, "the session check sits in a try/catch");
	const [whole, body, name, handler] = block;
	assert.match(body, /await readFirstPartyInternalUserId\(\)/);
	assert.match(body, /internalUserHasEditorAccess\(sessionUserId/);
	// redirect and notFound are thrown, so a try would swallow them: neither is
	// thrown inside it (the handler has nothing to let through), not-found
	// comes before it and the redirect after.
	assert.doesNotMatch(body, /redirect\(|notFound\(/, "a thrown redirect or not-found would be swallowed");
	assert.match(handler, new RegExp(`^\\t\\t\\tconsole\\.error\\("\\[guest\\] session check failed", ${name}\\);$`));
	assert.match(page.slice(0, block.index), /throw notFound\(\);/);
	const after = page.slice((block.index ?? 0) + whole.length);
	assert.match(after, /^\t\tif \(hasEditorAccount\) throw redirect\(\{ href: "\/app" \}\);/);
	assert.equal(page.match(/redirect\(\{ href: "\/app" \}\)/g)?.length, 1);
	// Both addresses of the guest editor run this check.
	for (const p of GUEST_ROUTES) assert.match(src(p), /\b(loadGuestPage|getGuestPage)\(/, p);
});

test("each boundary reloads once on a stale-deploy error", () => {
	for (const p of BOUNDARIES) {
		assert.match(src(p), /reloadOnceForStaleDeploy\(error\);/, `${p} reloads a stale tab`);
	}
	// The last boundary shows app/error.tsx, so it reloads through it.
	assert.match(rootError(), /<LastError error=\{error\} retry=\{reset\} \/>/);
});
