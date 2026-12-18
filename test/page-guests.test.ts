/**
 * page-guests.test.ts: guest pages. The owner may let anyone make a member page (never a plan); a guest's
 * edit key is random, only its hash is kept, and the visitor's address is
 * kept only as a keyed hash; a guest page takes no app blocks; the API keeps
 * the key in an http-only cookie scoped to the pages API; the schema lets
 * a handle name a page and keeps claim_handle from treating a guest's name as
 * free; one browser keeps up to 5 guest pages' keys, a guest may delete
 * theirs and abandoned drafts are swept; the panel's words are there in
 * every language.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaColumn, schemaFunction, schemaHasFunction, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";
import { LOCALES } from "../lib/i18n/locales";
import { APP_BLOCK_TYPES } from "../lib/pages/blocks";
import {
	GUEST_KEYS_PER_BROWSER,
	GUEST_PAGE_COOKIE_PATH,
	guestKeyHash,
	guestOrigin,
	guestRules,
	isGuestKey,
	newGuestKey,
	readGuestKeys,
	refuseAppBlocks,
	withCurrent,
	writeGuestKeys,
} from "../lib/pages/guest";
import { defaultKindSettings, sanitizeKindSettings } from "../lib/pages/kind-settings";
import { MEMBER_KIND, PROMOTION_KIND } from "../lib/pages/kinds";
import { PageInputError } from "../lib/pages/types";

test("edit keys are random and url-safe; only a hash is stored", () => {
	const a = newGuestKey();
	const b = newGuestKey();
	assert.notEqual(a, b);
	assert.ok(isGuestKey(a) && isGuestKey(b));
	assert.equal(isGuestKey("short"), false);
	assert.equal(isGuestKey(`${a}x`), false);
	assert.equal(isGuestKey(null), false);
	assert.match(guestKeyHash(a), /^[0-9a-f]{64}$/);
	assert.equal(guestKeyHash(a), guestKeyHash(a));
	assert.notEqual(guestKeyHash(a), guestKeyHash(b));
	assert.ok(!guestKeyHash(a).includes(a));
});

test("a visitor's address is kept only as a keyed hash", () => {
	const h = guestOrigin("203.0.113.7");
	assert.equal(h, guestOrigin("203.0.113.7"));
	assert.notEqual(h, guestOrigin("203.0.113.8"));
	assert.ok(!h.includes("203.0.113.7"));
	assert.ok(h.length <= 100);
});

test("anyone may make a member page only when the owner says so, and never a plan", () => {
	assert.equal(defaultKindSettings(MEMBER_KIND).permissions.create, "signed-in");
	const member = sanitizeKindSettings(MEMBER_KIND, { layout: [], permissions: { create: "anyone" } });
	assert.equal(member.permissions.create, "anyone");
	const plan = sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { create: "anyone" } });
	assert.equal(plan.permissions.create, "signed-in");
});

test("a guest page takes no app blocks", () => {
	const settings = defaultKindSettings(MEMBER_KIND);
	const rules = guestRules(settings, []);
	for (const t of APP_BLOCK_TYPES) assert.ok(!rules.add.includes(t), t);
	assert.ok(rules.add.includes("text"));
	assert.throws(() => refuseAppBlocks([{ id: "a", type: "clips", props: {} }]), PageInputError);
	refuseAppBlocks([{ id: "b", type: "text", props: { text: "hi" } }]);
});

test("the API keeps the key in an http-only cookie on the pages API, and moves the page on sign-in", () => {
	assert.equal(GUEST_PAGE_COOKIE_PATH, "/api/pages");
	const route = readFileSync("app/api/pages/mine/route.ts", "utf8");
	assert.match(route, /HttpOnly; SameSite=Lax/);
	assert.match(route, /adoptGuestPage\(/);
	assert.match(route, /case "open"|action === "open"/);
	const guest = readFileSync("lib/pages/guest.ts", "utf8");
	assert.match(guest, /GUEST_PAGES_PER_DAY = 3/);
	assert.match(guest, /refuseAppBlocks\(sent\)/);
});

test("the schema lets a handle name a page and guards guest names in claim_handle", () => {
	const handles = schemaTableStatements("handles");
	assert.equal(schemaColumn("handles", "user_id"), '"user_id" "uuid"', "a handle need not be a member's");
	assert.equal(schemaColumn("handles", "page_id"), '"page_id" "uuid"');
	assert.match(handles, /FOREIGN KEY \("page_id"\) REFERENCES "public"\."pages"\("id"\) ON DELETE CASCADE;/);
	assert.match(handles, /CHECK \(\(\("user_id" IS NOT NULL\) OR \("page_id" IS NOT NULL\)\)\)/);
	assert.match(schemaFunction("claim_handle"), /existing\.user_id is distinct from p_user/);
	assert.ok(schemaHasFunction("claim_guest_handle"));
	for (const fn of ["claim_handle", "claim_guest_handle", "stale_guest_handle"]) {
		const grants = schemaPrivileges(fn);
		assert.match(grants, new RegExp(`^REVOKE ALL ON FUNCTION "public"\\."${fn}"\\(.*\\) FROM PUBLIC;$`, "m"), fn);
		assert.doesNotMatch(grants, /TO "(anon|authenticated)"/, fn);
	}
});

test("public pages and admin know guest names", () => {
	const member = readFileSync("lib/pages/member.ts", "utf8");
	assert.match(member, /pageOfHandle\(row\)/);
	assert.match(member, /guest: h\.user_id === null/);
	const panel = readFileSync("packages/actioneditor-editor/editor/settings/MyPagePanel.tsx", "utf8");
	assert.match(panel, /page-key=/);
	assert.match(panel, /action: "open"/);
});

test("one browser keeps up to 5 guest pages, the open one first", () => {
	const [a, b, c, d, e, f] = Array.from({ length: 6 }, () => newGuestKey());
	// A cookie from before (one key) still reads.
	assert.deepEqual(readGuestKeys(a), { current: a, others: [] });
	assert.deepEqual(readGuestKeys(""), { current: null, others: [] });
	assert.deepEqual(readGuestKeys("junk.also-junk"), { current: null, others: [] });
	// Starting a new page: nothing open, the rest kept.
	const fresh = withCurrent({ current: a, others: [b] }, null);
	assert.deepEqual(fresh, { current: null, others: [a, b] });
	assert.equal(writeGuestKeys(fresh), `.${a}.${b}`);
	assert.deepEqual(readGuestKeys(`.${a}.${b}`), fresh);
	// Switching moves the open one to the front of the others.
	assert.deepEqual(withCurrent({ current: a, others: [b, c] }, c), { current: c, others: [a, b] });
	// Never more than five, and no key twice.
	const many = writeGuestKeys({ current: a, others: [b, c, d, e, f, a] });
	assert.equal(many.split(".").length, GUEST_KEYS_PER_BROWSER);
	assert.deepEqual(readGuestKeys(many), { current: a, others: [b, c, d, e] });
	assert.equal(writeGuestKeys({ current: null, others: [] }), "");
});

test("a guest may delete their page; abandoned drafts are swept when a page is made", () => {
	const route = readFileSync("app/api/pages/mine/route.ts", "utf8");
	for (const action of ["switch", "delete", "new"]) assert.match(route, new RegExp(`"${action}"`));
	const guest = readFileSync("lib/pages/guest.ts", "utf8");
	assert.match(guest, /await sweepAbandonedGuestDrafts\(\)/);
	assert.match(guest, /\.eq\("status", "draft"\)/);
	const admin = readFileSync("app/api/pages/admin/route.ts", "utf8");
	assert.match(admin, /case "delete-guest"/);
	// The owner's Delete never takes a member's page.
	const member = readFileSync("lib/pages/member.ts", "utf8");
	assert.match(member, /deleteGuestPageByHandle[\s\S]*?\.is\("owner_user_id", null\)/);
});

test("the guest panel's words are there in every language", () => {
	const keys = Object.keys(JSON.parse(readFileSync("lib/i18n/messages/en/editorSettings.json", "utf8")).myPage.guest);
	assert.ok(keys.length >= 10);
	for (const loc of LOCALES) {
		const guest = JSON.parse(readFileSync(`lib/i18n/messages/${loc}/editorSettings.json`, "utf8")).myPage.guest ?? {};
		for (const k of keys) assert.ok(typeof guest[k] === "string" && guest[k].length > 0, `${loc}: myPage.guest.${k}`);
	}
});
