/**
 * User graphic kinds ("Save as my graphic"): slots inferred from clips, the
 * Postgres row shape round-trip, sharing, the guest store key and the
 * Director's 40-kind cap.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	canUseUserKind,
	fromRow,
	getUserGraphicKind,
	listUserGraphicKinds,
	TEAM_SHARE,
	toRow,
	USER_GRAPHIC_KIND_SLUG,
} from "../lib/template/components/user-kinds-db";
import {
	capDirectorKinds,
	compactUserKind,
	DIRECTOR_KIND_CAP,
	GUEST_GRAPHICS_STORE_KEY,
	inferUserKind,
	isUserKindSlug,
	parseUserGraphicKind,
	type UserGraphicKind,
	userKindSlug,
} from "../lib/template/components/user-kinds";
import { directorGraphicKinds } from "../lib/template/components/graphics-catalog";
import { fakeTables } from "./helpers/fake-tables";

const SPEC = {
	enter: "fly-left",
	rest: "pip-tr",
	idle: "float",
	exit: "fly-back",
	frame: "rounded",
	path: "none",
	emphasis: "none",
	speed: "normal",
	shadow: true,
	avoidFace: true,
	sound: true,
	snapToBeat: true,
} as const;

test("slots are inferred from the clips: media → MEDIA, MEDIA_2…, text → TEXT_1…, the rest fixed", () => {
	const kind = inferUserKind({
		id: "Ab-12",
		name: "  Product pop ",
		clips: [
			{ id: "c1", kind: "video", src: "https://x/a.mp4", motion: SPEC, duration: 5, offsetSec: 10 },
			{ id: "c2", kind: "text", text: "New in", motion: { ...SPEC, enter: "pop" }, duration: 2, offsetSec: 10.5 },
			{ id: "c3", kind: "image", src: "https://x/b.png", motion: "custom", duration: 3, offsetSec: 11 },
			{ id: "c4", kind: "sticker", text: "🔥", duration: 2, offsetSec: 12 },
			{ id: "c5", kind: "text", text: "Only today", duration: 2, offsetSec: 12 },
		],
	});
	assert.equal(kind.slug, "user_ab_12");
	assert.equal(kind.name, "Product pop");
	assert.equal(kind.family, "graphic");
	assert.equal(kind.group, "media");
	assert.deepEqual(
		kind.slots.map((s) => [s.key, s.type]),
		[
			["MEDIA", "media"],
			["TEXT_1", "text"],
			["MEDIA_2", "media"],
			["TEXT_2", "text"],
		],
	);
	assert.deepEqual(kind.defaultMotion, SPEC, "the first clip's spec is the default motion");
	assert.equal(kind.defaultSeconds, 5, "the longest piece (MEDIA, 5 s from offset 0) sets the kind's length");
	assert.deepEqual(
		kind.pieces.map((p) => [p.slot ?? null, p.offsetSec, p.durationSec]),
		[
			["MEDIA", 0, 5],
			["TEXT_1", 0.5, 2],
			["MEDIA_2", 1, 3],
			[null, 2, 2],
			["TEXT_2", 2, 2],
		],
	);
	assert.equal(kind.pieces[2].motion, "custom");
	assert.equal(kind.pieces[3].text, "🔥");
	assert.equal(kind.directorPick, true);
	assert.equal(kind.useCount, 0);
	assert.throws(() => inferUserKind({ id: "x", name: "n", clips: [] }), /at least one clip/);

	const textOnly = inferUserKind({ id: "t", name: "Title", clips: [{ id: "a", kind: "text", text: "Hi", duration: 1.5 }] });
	assert.equal(textOnly.group, "text");
	assert.deepEqual(textOnly.defaultMotion, {}, "no spec on any clip leaves the Look to decide");
	assert.equal(textOnly.defaultSeconds, 1.5);
});

test("slugs and the guest store key", () => {
	assert.equal(GUEST_GRAPHICS_STORE_KEY, "ec.guest.graphics");
	assert.equal(userKindSlug("My Graphic!"), "user_my_graphic");
	assert.equal(userKindSlug("___"), "user_graphic");
	assert.equal(isUserKindSlug("user_x"), true);
	assert.equal(isUserKindSlug("floating_clip"), false);
	assert.throws(() => parseUserGraphicKind({ slug: "floating_clip" }), /user_/);
	assert.throws(() => parseUserGraphicKind("nope"), /object/);
});

test("the db row shape round-trips without a database", () => {
	const kind = inferUserKind({
		id: "rt1",
		name: "Round trip",
		preview: "https://cdn/x.jpg",
		colors: ["#fff", "#000"],
		now: new Date("2026-11-01T00:00:00Z"),
		clips: [{ id: "c1", kind: "video", src: "https://x/a.mp4", motion: SPEC, duration: 5 }],
	});
	const row = toRow(kind, "user-1", { ratio: "16:9" });
	assert.equal(row.kind_slug, USER_GRAPHIC_KIND_SLUG, "every user graphic hangs off the one anchor kind");
	assert.equal(row.family, "graphic");
	assert.equal(row.owner_id, "user-1");
	assert.equal(row.user_id, "user-1");
	assert.equal(row.is_builtin, false);
	assert.equal(row.ratio, "16:9");
	assert.ok(row.width > row.height, "16:9 dimensions");
	assert.deepEqual(row.shared_with, []);
	assert.equal(row.preview_url, "https://cdn/x.jpg");
	assert.equal(row.thumbnail_url, "https://cdn/x.jpg");
	assert.deepEqual(row.default_motion, SPEC);
	assert.equal(row.duration_seconds, 5);
	assert.deepEqual(row.kind_def, kind);
	assert.equal(toRow(kind, "user-1").ratio, "9:16", "default ratio");
	assert.equal(toRow(kind, "user-1", { ratio: "3:2" }).ratio, "9:16", "unknown ratios fall back");

	const back = fromRow({ ...JSON.parse(JSON.stringify(row)), id: "row-9", shared_with: ["team"] });
	assert.equal(back.slug, kind.slug);
	assert.equal(back.name, kind.name);
	assert.deepEqual(back.slots, kind.slots);
	assert.deepEqual(back.pieces, kind.pieces);
	assert.deepEqual(back.defaultMotion, SPEC);
	assert.equal(back.defaultSeconds, 5);
	assert.equal(back.preview, "https://cdn/x.jpg");
	assert.deepEqual(back.colors, ["#fff", "#000"]);
	assert.equal(back.createdAt, "2026-11-01T00:00:00.000Z");
	assert.equal(back.rowId, "row-9");
	assert.equal(back.ownerId, "user-1");
	assert.deepEqual(back.sharedWith, ["team"]);
	assert.equal(back.ratio, "16:9");
	const dataUrlKind = { ...kind, preview: "data:image/png;base64,AAAA" };
	assert.equal(toRow(dataUrlKind, "u").thumbnail_url, null, "a data URL preview is not a thumbnail URL");
	assert.equal(toRow(dataUrlKind, "u").preview_url, "data:image/png;base64,AAAA");
});

test("sharing: the owner, or a teammate of theirs; an old project entry grants nothing", () => {
	const old = { ownerId: "owner", sharedWith: ["project:p1"] };
	assert.equal(canUseUserKind(old, "owner", []), true);
	assert.equal(canUseUserKind(old, "mate", ["owner"]), false);
	const teamWide = { ownerId: "owner", sharedWith: [TEAM_SHARE] };
	assert.equal(canUseUserKind(teamWide, "mate", ["owner"]), true);
	assert.equal(canUseUserKind(teamWide, "other", []), false);
	assert.equal(canUseUserKind({ ownerId: "owner", sharedWith: [] }, "mate", ["owner"]), false, "a private one stays its owner's");
	assert.equal(canUseUserKind({ ownerId: null, sharedWith: [TEAM_SHARE] }, "other", []), false, "a row without an owner is nobody's");
});

/** Three accounts: ana and ben are one team, cleo is on her own. Everybody shared a graphic with their team, and ana kept one to herself. */
function accounts() {
	const saved = (owner: string, id: string, shared: string[], day: number) => ({
		...toRow(
			inferUserKind({ id, name: `${owner}'s ${id}`, now: new Date(Date.UTC(2026, 10, day)), clips: [{ id: "c", kind: "text", text: `By ${owner}`, duration: 2 }] }),
			owner,
		),
		id: `row-${owner}-${id}`,
		shared_with: shared,
	});
	const team = { id: "t1", owner_user_id: "ana", max_seats: 5 };
	return fakeTables({
		template_components: [
			saved("ana", "intro", [TEAM_SHARE], 1),
			saved("ana", "own", [], 2),
			saved("ben", "outro", [TEAM_SHARE], 3),
			saved("cleo", "intro", [TEAM_SHARE], 4),
		],
		team_members: [
			{ team_id: "t1", user_id: "ana", role: "owner", team },
			{ team_id: "t1", user_id: "ben", role: "member", team },
		],
	});
}

test("a graphic shared team-wide reaches the people on the owner's team, and nobody else", async () => {
	const db = accounts().client;
	const names = async (userId: string, owner?: "me" | "shared" | "all") => (await listUserGraphicKinds(db, userId, { owner })).map((k) => k.name);
	assert.deepEqual(await names("ana"), ["ben's outro", "ana's own", "ana's intro"], "newest first");
	assert.deepEqual(await names("ana", "me"), ["ana's own", "ana's intro"]);
	assert.deepEqual(await names("ana", "shared"), ["ben's outro"]);
	assert.deepEqual(await names("ben"), ["ben's outro", "ana's intro"], "not the one ana kept to herself");
	assert.deepEqual(await names("cleo"), ["cleo's intro"]);
	assert.deepEqual(await names("cleo", "shared"), [], "no team, nothing shared");
});

test("one saved graphic is read with its pieces, the reader's own before a teammate's of the same name", async () => {
	const db = accounts();
	const read = (userId: string, id: string) => getUserGraphicKind(db.client, userId, `user_${id}`);
	assert.deepEqual((await read("ben", "intro"))?.pieces.map((p) => p.text), ["By ana"]);
	assert.equal(await read("ben", "own"), null);
	assert.equal(await read("cleo", "outro"), null);
	assert.equal(await read("ana", "gone"), null);
	db.tables.template_components.push({ ...db.tables.template_components[2], id: "row-ana-outro", owner_id: "ana", shared_with: [] });
	assert.equal((await read("ana", "outro"))?.rowId, "row-ana-outro");
	assert.equal((await read("ben", "outro"))?.rowId, "row-ben-outro");
});

test("template_component_get answers a saved graphic by its slug, and template_component_share says when nobody else is there", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const db = accounts();
	const call = (tool: string, userId: string, args: Record<string, unknown>) => {
		const handler = getTool(tool)?.handler;
		assert.ok(handler);
		return handler(args, { userId, supabase: db.client } as never) as Promise<Record<string, unknown>>;
	};
	const got = await call("template_component_get", "ben", { id: "user_intro" });
	assert.deepEqual([got.id, got.kindSlug, got.ratio, got.mine, got.shared], ["row-ana-intro", "user_intro", "9:16", false, true]);
	const kind = got.kind as Record<string, unknown>;
	assert.deepEqual([kind.name, (kind.pieces as unknown[]).length], ["ana's intro", 1]);
	assert.equal("ownerId" in kind || "sharedWith" in kind, false, "whose it is, is said by mine");
	await assert.rejects(call("template_component_get", "cleo", { id: "user_outro" }), /No saved graphic "user_outro"/);

	const kept = await call("template_component_share", "ana", { slug: "user_own", teamWide: true });
	assert.deepEqual(kept, { ok: true, slug: "user_own", sharedWith: [TEAM_SHARE], teammates: 1 });
	const alone = await call("template_component_share", "cleo", { slug: "user_intro", teamWide: true });
	assert.equal(alone.teammates, 0);
	assert.match(String(alone.note), /Nobody else sees it yet/);
	const back = await call("template_component_share", "ana", { slug: "user_own" });
	assert.deepEqual(back, { ok: true, slug: "user_own", sharedWith: [], teammates: 0 }, "private again, and no note about a team");
});

test("the Director's enum stays at 40: builtin picks first, then user kinds, oldest unused dropped first", () => {
	const builtin = directorGraphicKinds();
	assert.ok(builtin.length < DIRECTOR_KIND_CAP);
	const room = DIRECTOR_KIND_CAP - builtin.length;
	const mk = (i: number, extra?: Partial<UserGraphicKind>): UserGraphicKind => ({
		...inferUserKind({
			id: `k${i}`,
			name: `K${i}`,
			now: new Date(Date.UTC(2026, 0, 1 + i)),
			clips: [{ id: "c", kind: "video", duration: 2 }],
		}),
		...extra,
	});
	const users: UserGraphicKind[] = [];
	for (let i = 0; i < room + 5; i++) users.push(mk(i));
	// The oldest kind was used yesterday; it must survive while unused newer ones go.
	users[0] = mk(0, { lastUsedAt: "2026-10-31T00:00:00Z", useCount: 3 });
	users[1] = mk(1, { lastUsedAt: "2026-06-01T00:00:00Z", useCount: 1 });
	const picked = capDirectorKinds(builtin, users);
	assert.equal(picked.length, DIRECTOR_KIND_CAP);
	assert.deepEqual(picked.slice(0, builtin.length), builtin);
	assert.equal(picked[builtin.length], "user_k0", "most recently used first");
	assert.equal(picked[builtin.length + 1], "user_k1");
	assert.ok(!picked.includes("user_k2"), "the oldest unused kinds are the ones dropped");
	assert.ok(!picked.includes("user_k6"));
	assert.ok(picked.includes(`user_k${room + 4}`), "the newest unused kind stays");
	assert.equal(capDirectorKinds(builtin, users.slice(0, 3)).length, builtin.length + 3, "under the cap nothing is dropped");
	assert.deepEqual(capDirectorKinds(builtin, users, builtin.length), builtin, "no room leaves only builtins");
});

test("the compact list shape marks user kinds", () => {
	const kind = inferUserKind({ id: "c1", name: "Compact", clips: [{ id: "a", kind: "text", text: "x", duration: 1 }] });
	const compact = compactUserKind(kind);
	assert.equal(compact.user, true);
	assert.equal(compact.slug, "user_c1");
	assert.deepEqual(Object.keys(compact).sort(), [
		"defaultMotion",
		"defaultSeconds",
		"description",
		"group",
		"minGapSec",
		"name",
		"slots",
		"slug",
		"user",
	]);
});
