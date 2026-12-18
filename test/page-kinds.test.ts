/**
 * page-kinds.test.ts: the site owner's settings for a kind of page.
 * The layout is checked like a
 * page and kept in order (locked above, starting blocks, locked below);
 * locked blocks are drawn on every page and are never a member's; a save is
 * held to what the member may add, delete, move and hide; stored settings
 * that no longer pass fall back to the defaults; the table is server only;
 * the words are there in every language.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import { LOCALES } from "../lib/i18n/locales";
import {
	applyEditRules,
	composeBlocks,
	defaultKindSettings,
	editRulesFor,
	type KindSettings,
	kindIsEditable,
	lockedBlocks,
	sanitizeKindSettings,
	startingBlocks,
	storedKindSettings,
} from "../lib/pages/kind-settings";
import { MEMBER_KIND } from "../lib/pages/kinds";
import { type PageBlock, PageInputError } from "../lib/pages/types";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const text = (id: string, words = id, extra: Partial<PageBlock> = {}): PageBlock => ({ id, type: "text", props: { text: words }, ...extra });

function settings(layout: unknown[], permissions: Record<string, unknown> = {}): KindSettings {
	return sanitizeKindSettings(MEMBER_KIND, { layout, permissions });
}

test("defaults: anyone signed in, every member block, every change allowed, nothing locked", () => {
	const d = defaultKindSettings(MEMBER_KIND);
	assert.equal(d.permissions.create, "signed-in");
	assert.deepEqual(d.permissions.add, [...MEMBER_KIND.blockTypes]);
	assert.equal(d.permissions.remove && d.permissions.reorder && d.permissions.hide, true);
	assert.deepEqual(d.layout, []);
	assert.ok(kindIsEditable("member"));
	assert.ok(!kindIsEditable("homepage"), "the homepage is edited directly");
});

test("a layout is checked like a page and ordered: locked above, starting blocks, locked below", () => {
	const s = settings([text("foot", "Footer", { locked: "bottom" }), text("start"), text("notice", "Notice", { locked: "top" })]);
	assert.deepEqual(
		s.layout.map((b) => [b.id, b.locked ?? null]),
		[
			["notice", "top"],
			["start", null],
			["foot", "bottom"],
		],
	);
	assert.deepEqual(
		startingBlocks(s).map((b) => b.id),
		["start"],
	);
	assert.ok(startingBlocks(s).every((b) => !("locked" in b)));
	assert.throws(() => settings([{ id: "e", type: "editor", props: {} }]), PageInputError, "only the kind's own block types");
	assert.throws(() => settings([text("<b>")]), PageInputError);
});

test("permissions: unknown values are dropped, products are needed for 'products'", () => {
	// "anyone" (guests too) is a known value since stage 6; "everyone" is not.
	const s = settings([], { create: "everyone", add: ["text", "hero", "image"], remove: false, products: ["nope"] });
	assert.equal(s.permissions.create, "signed-in");
	assert.deepEqual(s.permissions.add, ["text", "image"]);
	assert.equal(s.permissions.remove, false);
	assert.deepEqual(s.permissions.products, []);
	assert.throws(() => settings([], { create: "products", products: [] }), PageInputError);
	const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
	assert.deepEqual(settings([], { create: "products", products: [id.toUpperCase(), id] }).permissions.products, [id]);
});

test("the owner chooses what happens to a page whose member's product ended; keep by default", () => {
	assert.equal(defaultKindSettings(MEMBER_KIND).permissions.lapsed, "keep");
	assert.equal(settings([], { lapsed: "delete" }).permissions.lapsed, "keep");
	for (const lapsed of ["keep", "edit", "hide"]) assert.equal(settings([], { lapsed }).permissions.lapsed, lapsed);
	const member = src("lib/pages/member.ts");
	assert.match(member, /lapsed !== "edit"/, "edit lets a member who has a page carry on");
	assert.match(member, /lapsed === "hide"[\s\S]*kind: "unavailable"/, "hide keeps visitors out");
});

test("locked blocks are drawn around the member's own and win an id clash", () => {
	const s = settings([text("top", "Top", { locked: "top" }), text("bottom", "Bottom", { locked: "bottom" })]);
	const shown = composeBlocks(s, [text("mine"), text("top", "Pretend")]);
	assert.deepEqual(
		shown.map((b) => b.id),
		["top", "mine", "bottom"],
	);
	assert.equal(shown[0].props.text, "Top");
	const { above, below } = lockedBlocks(s);
	assert.equal(above.length + below.length, 2);
	assert.deepEqual(composeBlocks(defaultKindSettings(MEMBER_KIND), [text("a")]), [text("a")]);
});

test("a save keeps to what the member may do; blocks added in the same save are theirs to change", () => {
	const before = [text("a"), text("b"), text("c")];
	const strict = settings([text("lock", "Lock", { locked: "bottom" })], { remove: false, reorder: false, hide: false, add: ["heading"] });

	assert.throws(() => applyEditRules(strict, before, [text("a"), text("b")]), /delete/);
	assert.throws(() => applyEditRules(strict, before, [text("b"), text("a"), text("c")]), /move/);
	assert.throws(() => applyEditRules(strict, before, [text("a", "a", { hidden: true }), text("b"), text("c")]), /hide/);
	assert.throws(() => applyEditRules(strict, before, [...before, text("d")]), /text block/);

	// A heading added between old blocks, then edited text: allowed.
	const heading: PageBlock = { id: "h", type: "heading", props: { text: "Hi", level: "2" } };
	const out = applyEditRules(strict, before, [text("a", "changed"), heading, text("b"), text("c"), text("lock", "Mine now")]);
	assert.deepEqual(
		out.map((b) => b.id),
		["a", "h", "b", "c"],
		"a block sent with a locked block's id is dropped",
	);
	assert.equal(out[0].props.text, "changed");
	// …and a new block that is hidden is refused when hiding is not allowed.
	assert.throws(() => applyEditRules(strict, before, [...before, { ...heading, hidden: true }]), /hide/);

	const open = defaultKindSettings(MEMBER_KIND);
	assert.deepEqual(applyEditRules(open, before, [text("c", "c", { hidden: true })]).length, 1);
	assert.deepEqual(editRulesFor(strict, before).had, ["a", "b", "c"]);
});

test("stored settings that no longer pass fall back, never failing a page", () => {
	const d = defaultKindSettings(MEMBER_KIND);
	assert.deepEqual(storedKindSettings(MEMBER_KIND, null), d);
	assert.deepEqual(storedKindSettings(MEMBER_KIND, { layout: "x", permissions: {} }), d);
	const kept = storedKindSettings(MEMBER_KIND, { layout: [text("a")], permissions: { create: "products", products: [] } });
	assert.deepEqual(kept.permissions, d.permissions, "permissions that fail go back to the defaults");
	assert.deepEqual(
		kept.layout.map((b) => b.id),
		["a"],
		"the layout stays",
	);
});

test("the table is the server's only, and member pages read the kind's settings", () => {
	assert.ok(schemaHasRls("page_kinds"));
	assert.doesNotMatch(schemaTableStatements("page_kinds"), /CREATE POLICY/);
	const member = src("lib/pages/member.ts");
	for (const call of ["applyEditRules(", "composeBlocks(", "requireMayCreate(userId", "startingBlocks("]) assert.ok(member.includes(call), call);
	const route = src("app/api/pages/admin/route.ts");
	assert.match(route, /case "kind":/);
	assert.match(route, /case "kind-reset":/);
	assert.ok(route.indexOf("siteOwnerForRequest(request)") < route.indexOf('case "kind":'), "owner checked first");
});

test("the member's new words are there in every language", () => {
	for (const locale of LOCALES) {
		const m = (JSON.parse(src(`lib/i18n/messages/${locale}/editorSettings.json`)) as { myPage: Record<string, unknown> }).myPage;
		for (const key of ["needs", "notAllowed", "keptAsIs", "keptHidden"]) assert.equal(typeof m[key], "string", `${locale} ${key}`);
		assert.match(String(m.needs), /\{products\}/, locale);
		assert.equal(typeof (m.editor as Record<string, unknown>).siteBlock, "string", locale);
		const pub = (JSON.parse(src(`lib/i18n/messages/${locale}/publicPages.json`)) as { memberPage: Record<string, unknown> }).memberPage;
		assert.equal(typeof pub.paused, "string", `${locale} paused`);
	}
});
