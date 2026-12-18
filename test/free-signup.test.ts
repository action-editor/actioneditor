import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const load = () => import("../lib/plan/entitlements");
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("FREE_EDITOR_ACCESS=0 is the kill switch", async () => {
	const { freeEditorAccessEnabled } = await load();
	process.env.FREE_EDITOR_ACCESS = "0";
	assert.equal(freeEditorAccessEnabled(), false);
	delete process.env.FREE_EDITOR_ACCESS;
	assert.equal(freeEditorAccessEnabled(), true);
});

test("the login page signs people up free", () => {
	// The copy lives in the English messages; the page picks it when free sign-up is on.
	assert.match(src("src/screens/login.tsx"), /freeSignup \? t\("signUpFree"\)/);
	const login = src("lib/i18n/messages/en/login.json");
	assert.match(login, /"Sign up free"/);
	assert.match(login, /Already a member\?/);
	assert.match(login, /Free forever\. Edit, transcribe, and render in your browser\./);
	assert.doesNotMatch(login, /3-day trial/);
});

test("the guest backdrop blocks every same-origin API call and nothing else", async () => {
	const { isGuestBlockedUrl } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const origin = "https://actioneditor.com";
	assert.equal(isGuestBlockedUrl("/api/editor/shotstack-templates/x", origin), true);
	assert.equal(isGuestBlockedUrl("https://actioneditor.com/api/media/search?q=a", origin), true);
	assert.equal(isGuestBlockedUrl("/action-editor-demo/template.json", origin), false);
	assert.equal(isGuestBlockedUrl("/_next/static/chunk.js", origin), false);
	assert.equal(isGuestBlockedUrl("https://assets.cdn.filesafe.space/x/media/y.wav", origin), false);
	assert.equal(isGuestBlockedUrl("https://other.example/api/x", origin), false);
	// The public plugin directory (P4): reads only.
	assert.equal(isGuestBlockedUrl("/api/site/plugins", origin), false);
	assert.equal(isGuestBlockedUrl("/api/site/plugins/blocklist", origin), false);
	assert.equal(isGuestBlockedUrl("/api/site/plugins/com.example.hello/download?version=1.0.0", origin), false);
	assert.equal(isGuestBlockedUrl("/api/site/plugins/submit", origin, "POST"), true);
	assert.equal(isGuestBlockedUrl("/api/site/plugins/review", origin), true);
	assert.equal(isGuestBlockedUrl("/api/site/plugins", origin, "POST"), true);
});

test("the guest editor installs the guard before it loads the editor, and never saves", () => {
	const guest = src("components/action-editor-backdrop/guest-editor.tsx");
	assert.ok(guest.indexOf("installGuestFetchGuard();") < guest.indexOf("editor-host\")"));
	assert.match(guest, /guest\n/);
	assert.match(guest, /autoSaveManager\.pause\(\)/);
	assert.doesNotMatch(guest, /__guestDebug/);
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	// A guest's save goes to this browser, never to the templates API.
	assert.match(host, /if \(savesLocally\) \{\s*const localId = /);
	assert.match(host, /const presenceUserId = guest \? null : signedInUserId;/);
	const backdrop = src("components/action-editor-backdrop/index.tsx");
	assert.match(backdrop, /inert/);
	assert.match(backdrop, /pointer-events-none/);
	assert.match(backdrop, /ssr: false/);
	assert.match(src("components/action-editor-backdrop/can-run-live-editor.ts"), /prefers-reduced-motion/);
	assert.match(src("src/screens/login.tsx"), /<ActionEditorBackdrop \/>/);
});

test("the demo template plays silently and the poster exists", () => {
	const demo = JSON.parse(src("public/action-editor-demo/template.json")) as {
		timeline: { tracks: { clips: { asset: { type?: string } }[] }[] };
	};
	const types = demo.timeline.tracks.flatMap((t) => t.clips.map((c) => c.asset.type));
	// The backdrop scrubs rather than plays, so nothing is heard; no narration either.
	assert.ok(!types.includes("audio"), "no narration track on the login page");
	assert.ok(readFileSync(new URL("../public/action-editor-demo/poster.jpg", import.meta.url)).length > 10_000);
});
