/**
 * page-app-blocks.test.ts: app blocks on a member's page:
 * clips, finished videos, an editor
 * template, a storyline. Picks hold only ids; app blocks are member pages'
 * own, never a kind's layout or the homepage; files are shown through
 * short-lived links that answer only while the page still shows them; a
 * visitor's copy of a template does not point back at it; the words are
 * there in every language.
 */

process.env.GHL_SHARED_SECRET ||= "test-secret-for-page-app-blocks";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import { blocksChoose, freshRead, MEDIA_LINK_SECONDS, mediaToken, readMediaToken } from "../lib/pages/app-blocks";
import { APP_BLOCK_TYPES, blockType } from "../lib/pages/blocks";
import { sanitizeKindSettings } from "../lib/pages/kind-settings";
import { HOMEPAGE_KIND, MEMBER_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { type PageBlock, PageInputError } from "../lib/pages/types";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const OWNER = "11111111-2222-4333-8444-555555555555";

test("app blocks are member pages' own: not the homepage's, and never in a kind's layout", () => {
	for (const type of APP_BLOCK_TYPES) {
		assert.ok(blockType(type), type);
		assert.ok(MEMBER_KIND.blockTypes.includes(type), `member pages hold ${type}`);
		assert.ok(!HOMEPAGE_KIND.blockTypes.includes(type), `the homepage does not hold ${type}`);
		assert.throws(
			() => sanitizeKindSettings(MEMBER_KIND, { layout: [{ id: "x", type, props: {} }], permissions: {} }),
			PageInputError,
			`${type} in a layout`,
		);
	}
});

test("a pick holds only ids, lowercased, once each, up to its cap", () => {
	const [clips] = sanitizePageBlocks(MEMBER_KIND, [{ id: "c", type: "clips", props: { title: "Mine", items: [A.toUpperCase(), A, B] } }]);
	assert.deepEqual(clips.props.items, [A, B]);
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, [{ id: "c", type: "clips", props: { items: ["../etc/passwd"] } }]), PageInputError);
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, [{ id: "t", type: "template", props: { template: [A, B] } }]), PageInputError, "a template block holds one");
	const many = Array.from({ length: 13 }, (_, i) => `0f8fad5b-d9cb-469f-a165-${String(i).padStart(12, "0")}`);
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, [{ id: "c", type: "clips", props: { items: many } }]), PageInputError);
	const [story] = sanitizePageBlocks(MEMBER_KIND, [{ id: "s", type: "storyline", props: { storyline: [B], show: "scenes" } }]);
	assert.deepEqual(story.props, { storyline: [B], title: "", show: "scenes" });
});

test("a file link is ours, names its owner and thing, and runs out", () => {
	const now = Date.UTC(2026, 11, 12, 12);
	const token = mediaToken(OWNER, "item", A, A, false, now);
	const t = readMediaToken(token, now + 1000);
	assert.equal(t?.u, OWNER);
	assert.equal(t?.i, A);
	assert.equal(t?.d, undefined);
	assert.equal(readMediaToken(token, now + (MEDIA_LINK_SECONDS + 5) * 1000), null, "expired");
	assert.equal(readMediaToken(`${token.slice(0, -2)}xx`, now), null, "tampered");
	assert.equal(readMediaToken(mediaToken(OWNER, "item", A, A, true, now), now)?.d, 1, "own view");
	assert.ok(MEDIA_LINK_SECONDS <= 24 * 3600, "short-lived");
});

test("a link answers only while the page's shown blocks still choose the thing", () => {
	const blocks: PageBlock[] = [
		{ id: "c", type: "clips", props: { title: "", items: [A] } },
		{ id: "s", type: "storyline", props: { storyline: [B], title: "", show: "scenes" }, hidden: true },
	];
	assert.ok(blocksChoose(blocks, "item", A));
	assert.ok(blocksChoose(blocks, "item-thumb", A));
	assert.ok(!blocksChoose(blocks, "render", A), "a clip is not an export");
	assert.ok(!blocksChoose(blocks, "item", B));
	assert.ok(!blocksChoose(blocks, "storyline-video", B), "a hidden block shows nothing");
});

test("a stored address is read afresh, or not at all", async () => {
	const db = {} as never;
	assert.deepEqual(await freshRead(db, "https://assets.cdn.filesafe.space/x/media/a.mp4"), { url: "https://assets.cdn.filesafe.space/x/media/a.mp4", portable: true });
	assert.equal(await freshRead(db, null), null);
	assert.equal(await freshRead(db, "http://example.com/a.mp4"), null, "not https");
	assert.equal(await freshRead(db, "local://abc"), null, "only on the member's computer");
	assert.equal(await freshRead(db, "https://other.supabase.co/storage/v1/object/public/b/a.mp4"), null, "another project's storage");
	assert.equal(await freshRead(db, "/api/storage/output/not-a-token"), null, "our route, a token that isn't ours");
	assert.equal(await freshRead(db, "/api/share-links/file/not-a-token"), null);
});

test("the routes check before they serve, save or copy", () => {
	const media = src("app/api/pages/media/[token]/route.ts");
	assert.match(media, /servePageMedia\(request, \(await params\)\.token, false, visibleMemberBlocks\)/);
	const lib = src("lib/pages/app-blocks.ts");
	assert.match(lib, /const t = readMediaToken\(token\);\s+if \(!t\) return null;\s+const blocks = await visibleBlocks\(t\.u, t\.d === 1\);\s+if \(!blocks \|\| !blocksChoose/);
	// A copy is the visitor's own and never points back at the member's template.
	const copy = lib.slice(lib.indexOf("export async function copyTemplateFromPage"));
	assert.match(copy, /user_id: viewerId/);
	assert.doesNotMatch(copy, /parent_template_id/);
	assert.match(copy, /b\.type === "template" && !b\.hidden/);
	const route = src("app/api/pages/copy/route.ts");
	assert.ok(route.indexOf("getSessionUserForRequest(request)") < route.indexOf("copyTemplateFromPage("), "signed in first");
	const member = src("lib/pages/member.ts");
	assert.match(member, /applyEditRules\(kind, before, sanitizePageBlocks\(MEMBER_KIND, raw\)\);\s+await checkAppRefs\(userId, blocks, before\);/);
	for (const r of ["src/routes/api/pages/media/$token/index.ts", "src/routes/api/pages/copy/index.ts"]) assert.match(src(r), /appRoute/, r);
});

test("app blocks' words are there in every language", () => {
	for (const locale of LOCALES) {
		const settings = JSON.parse(src(`lib/i18n/messages/${locale}/editorSettings.json`)) as {
			myPage: { editor: Record<string, string>; blocks: Record<string, Record<string, string>> };
		};
		for (const key of ["pickLoading", "pickNone", "pickFilter", "pickGone", "pickMax", "pickOff"]) assert.ok(settings.myPage.editor[key], `${locale} ${key}`);
		assert.match(settings.myPage.editor.pickMax, /plural/, locale);
		for (const type of APP_BLOCK_TYPES) assert.ok(settings.myPage.blocks[type]?._name, `${locale} ${type}`);
		const pub = JSON.parse(src(`lib/i18n/messages/${locale}/publicPages.json`)) as { memberPage: { app: Record<string, string> } };
		for (const key of ["unavailable", "openCopy", "signInToCopy", "templateGone", "storylineGone", "scene"]) assert.ok(pub.memberPage.app?.[key], `${locale} app.${key}`);
		assert.match(pub.memberPage.app.scene, /\{n\}/, locale);
	}
});
