import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ADMIN_TTL_MS, adminCookieFrom, adminCookieHeader, adminCookieValid, adminSignInMissing, mintAdminCookie } from "../lib/admin/session";
import { currentStep, doneSteps, siteOriginFrom, TUTORIALS, tutorialById } from "../lib/setup/tutorials";
import { framePolicyFor } from "../lib/site/security-headers";

// Signing reads the secret when it signs, so setting it here is in time.
process.env.GHL_SHARED_SECRET = "test-secret-for-admin-session-0123456789";

const TOKEN = "a".repeat(40);
const base = { SETUP_TOKEN: TOKEN };
const withEmails = { ...base, ADMIN_EMAILS: "owner@example.com" };

test("a cookie made with the token counts until it expires", () => {
	const now = 1_000_000;
	const c = mintAdminCookie(null, base, now);
	assert.ok(adminCookieValid(c, null, base, now + 1000));
	assert.ok(!adminCookieValid(c, null, base, now + ADMIN_TTL_MS + 1));
});

test("changing the setup token signs every admin out", () => {
	const c = mintAdminCookie(null, base);
	assert.ok(!adminCookieValid(c, null, { SETUP_TOKEN: "b".repeat(40) }));
});

test("no usable setup token: no admin cookie counts", () => {
	const c = mintAdminCookie(null, base);
	assert.ok(!adminCookieValid(c, null, {}));
	assert.ok(!adminCookieValid(c, null, { SETUP_TOKEN: "short" }));
});

test("once ADMIN_EMAILS is set the cookie counts only for the account it was made for", () => {
	const c = mintAdminCookie("user-1", withEmails);
	assert.ok(adminCookieValid(c, "user-1", withEmails));
	assert.ok(!adminCookieValid(c, "user-2", withEmails));
	assert.ok(!adminCookieValid(c, null, withEmails));
	// One made before the list existed does not carry over.
	assert.ok(!adminCookieValid(mintAdminCookie(null, base), "user-1", withEmails));
});

test("a tampered or foreign value does not count", () => {
	const c = mintAdminCookie(null, base);
	const [payload, sig] = c.split(".");
	assert.ok(!adminCookieValid(`${payload}x.${sig}`, null, base));
	assert.ok(!adminCookieValid("nonsense", null, base));
	assert.ok(!adminCookieValid(null, null, base));
});

test("the cookie is HttpOnly, SameSite=Strict, and cleared with Max-Age=0", () => {
	const set = adminCookieHeader("v");
	assert.match(set, /^ae_admin=v; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
	assert.match(adminCookieHeader("", false), /Max-Age=0$/);
	assert.equal(adminCookieFrom("a=1; ae_admin=xyz.abc; b=2"), "xyz.abc");
	assert.equal(adminCookieFrom("a=1"), null);
});

test("owner pages need the admin sign-in only on an install with a setup token", () => {
	const saved = { ...process.env };
	try {
		delete process.env.SETUP_TOKEN;
		assert.equal(adminSignInMissing(null, "user-1"), null);
		process.env.SETUP_TOKEN = TOKEN;
		process.env.ADMIN_EMAILS = "owner@example.com";
		assert.equal(adminSignInMissing(null, "user-1")?.code, "admin_sign_in");
		assert.equal(adminSignInMissing(mintAdminCookie("user-1"), "user-1"), null);
	} finally {
		process.env = saved;
	}
});

test("owner APIs and actions check the admin sign-in", () => {
	const read = (f: string) => readFileSync(join(import.meta.dirname, "..", f), "utf8");
	assert.match(read("lib/site/owner.ts"), /adminSignInMissing\(/);
	assert.match(read("app/(workspace)/workspace/settings/setup/setup-actions.ts"), /adminSignInMissing\(/);
	assert.match(read("src/routes/api/setup/keys.ts"), /checkSetupAccess\(request\)/);
});

test("admin tutorials: every step has its words, and its label placeholders are known", () => {
	const messages = JSON.parse(readFileSync(join(import.meta.dirname, "../lib/i18n/messages/en/installSetup.json"), "utf8"));
	const screen = readFileSync(join(import.meta.dirname, "../src/screens/admin-tutorials.tsx"), "utf8");
	for (const tutorial of TUTORIALS) {
		const steps = messages.tutorials[tutorial.id].steps;
		assert.deepEqual(Object.keys(steps), tutorial.steps.map((s) => s.id));
		for (const s of tutorial.steps) {
			assert.deepEqual(Object.keys(steps[s.id].do), Array.from({ length: s.actions }, (_, i) => String(i + 1)), `${tutorial.id}.${s.id}`);
			for (const [, name] of JSON.stringify(steps[s.id]).matchAll(/\{(\w+)\}/g)) assert.match(screen, new RegExp(`^\\t\\t${name}: t`, "m"));
		}
	}
});

test("admin tutorials: where someone carries on", () => {
	const setup = tutorialById("setup");
	assert.ok(setup);
	assert.equal(tutorialById("nope"), null);
	const visitor = doneSteps(setup, [], { own: false, signedIn: false, owner: false });
	assert.equal(currentStep(setup, null, visitor).id, "project");
	// On a site of their own, what it took to get one is done.
	const own = doneSteps(setup, ["gone"], { own: true, signedIn: false, owner: false });
	assert.equal(currentStep(setup, null, own).id, "signin");
	assert.equal(currentStep(setup, null, doneSteps(setup, [], { own: true, signedIn: true, owner: false })).id, "database");
	assert.equal(currentStep(setup, "keys", own).id, "keys");
	assert.equal(currentStep(setup, null, new Set(setup.steps.map((s) => s.id))).id, "publish");
});

test("admin tutorials: the address leading to someone's site is an https origin or nothing", () => {
	assert.equal(siteOriginFrom(" mine.vibepreview.app/admin "), "https://mine.vibepreview.app");
	assert.equal(siteOriginFrom("https://www.example.com/x?y"), "https://www.example.com");
	for (const bad of ["", "mine", "javascript:alert(1)", "http://mine.example.com", "https://a:b@example.com"]) assert.equal(siteOriginFrom(bad), null, bad);
});

test("the chat never runs on the admin page: a frame of Action Editor's /help/chat, which any site may show", () => {
	const screen = readFileSync(join(import.meta.dirname, "../src/screens/admin-tutorials.tsx"), "utf8");
	assert.doesNotMatch(screen + readFileSync(join(import.meta.dirname, "../src/routes/admin.tsx"), "utf8"), /loadChatWidget/);
	assert.match(screen, /isProjectHome\(location\.origin\)\)\) \{\s*window\.open\(src, "_blank", "noopener/);
	assert.equal(framePolicyFor("/help/chat"), "open");
	assert.equal(framePolicyFor("/help/chat/x"), "self");
	assert.equal(framePolicyFor("/admin"), "self");
});

test("admin tutorials: what a step outlines is on its page", () => {
	const root = join(import.meta.dirname, "..");
	const settings = "app/(workspace)/workspace/settings";
	const pages = ["src/routes/admin.tsx", "src/screens/install-setup.tsx", "src/screens/admin-access.tsx", `${settings}/setup/setup-client.tsx`, `${settings}/site/site-client.tsx`]
		.map((p) => readFileSync(join(root, p), "utf8"))
		.join("\n")
		// Built from a name: the two files sections, and a provider's card with its kind (payment, email).
		.replace("const titleId = `setup-${kind}-title`", 'id="setup-files-title"')
		.replace("data-tutorial={`setup-${provider.kind}`}", 'data-tutorial="setup-payment" data-tutorial="setup-email"');
	for (const tutorial of TUTORIALS) {
		for (const s of tutorial.steps) {
			if (s.tab) assert.ok(s.target, `${tutorial.id}.${s.id} opens a tab without saying where to look`);
			if (s.target) assert.ok(pages.includes(`id="${s.target}"`) || pages.includes(`data-tutorial="${s.target}"`), s.target);
		}
	}
});
