/**
 * Community: who sees and reads a
 * board (D1), who may post and why not, the first post that waits for
 * approval, names that never show an email, thread order, the reply email
 * and its unsubscribe link, and the server-only tables.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { schemaColumn, schemaHasRls, schemaHasTable, schemaPrivileges, schemaTable, schemaTableStatements } from "./helpers/schema-sql";

import { buildReplyEmail, replyEmailKey, unsubscribeToken, unsubscribeUser } from "@/lib/community/email";
import {
	authorInitials,
	authorName,
	CommunityInputError,
	canReadBoard,
	canSeeBoard,
	canSeeStatus,
	newPostStatus,
	POSTS_PER_HOUR,
	parseThreadSort,
	pastTime,
	postBody,
	postRefusal,
	sortThreads,
	threadTitle,
} from "@/lib/community/types";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "@/lib/site/settings";
import { salesPageColumnMissing } from "@/lib/access/sales";
import { lockedBoard } from "@/packages/actioneditor-editor/community/community-store";
import { ALL_ACCESS, addUnlocks, NO_ACCESS, SALES_PAGE_MAX } from "@/lib/access/types";

// The unsubscribe link is signed with the app's secret, read when it is made.
process.env.GHL_SHARED_SECRET ||= "test-secret-for-community-unsubscribe";

const BOARD = "11111111-1111-4111-8111-111111111111";
const OTHER_BOARD = "22222222-2222-4222-8222-222222222222";
const guest = { userId: null, owner: false, access: NO_ACCESS };
const member = { userId: "m", owner: false, access: NO_ACCESS };
const buyer = { userId: "b", owner: false, access: addUnlocks(NO_ACCESS, ["community:all"]) };
const owner = { userId: "o", owner: true, access: ALL_ACCESS };
const open = { id: BOARD, published: true, access: "open" as const };
const locked = { id: BOARD, published: true, access: "locked" as const };
const draft = { id: BOARD, published: false, access: "open" as const };

// A product for one board opens that board only; one for a course opens no board.
{
	const oneBoard = { userId: "x", owner: false, access: addUnlocks(NO_ACCESS, [`board:${BOARD}`]) };
	assert.equal(canReadBoard(oneBoard, locked), true);
	assert.equal(canReadBoard(oneBoard, { ...locked, id: OTHER_BOARD }), false);
	const course = { userId: "x", owner: false, access: addUnlocks(NO_ACCESS, [`course:${OTHER_BOARD}`, "training:all"]) };
	assert.equal(canReadBoard(course, locked), false);
	const all = { userId: "x", owner: false, access: addUnlocks(NO_ACCESS, ["everything"]) };
	assert.equal(canReadBoard(all, locked), true);
}

// D1: everyone sees that a published board is there; a locked one's threads need an unlock.
{
	assert.equal(canSeeBoard(guest, open), true);
	assert.equal(canSeeBoard(guest, locked), true);
	assert.equal(canSeeBoard(guest, draft), false);
	assert.equal(canSeeBoard(owner, draft), true);
	assert.equal(canReadBoard(guest, open), true);
	assert.equal(canReadBoard(member, locked), false);
	assert.equal(canReadBoard(buyer, locked), true);
	assert.equal(canReadBoard(owner, locked), true);
	assert.equal(canReadBoard(buyer, draft), false);
}

// Pending and hidden posts: their author and the owners only.
{
	assert.equal(canSeeStatus(guest, "visible", "m"), true);
	assert.equal(canSeeStatus(guest, "pending", "m"), false);
	assert.equal(canSeeStatus(member, "pending", "m"), true);
	assert.equal(canSeeStatus(member, "hidden", "m"), false);
	assert.equal(canSeeStatus(buyer, "pending", "m"), false);
	assert.equal(canSeeStatus(owner, "hidden", "m"), true);
}

// Why someone may not post, in order: sign in, locked, banned, muted, closed, too many.
{
	const ok = { banned: false, muted: false, recentPosts: 0 };
	assert.equal(postRefusal(guest, open, ok), "signIn");
	assert.equal(postRefusal(member, open, ok), null);
	assert.equal(postRefusal(member, locked, ok), "locked");
	assert.equal(postRefusal(buyer, locked, ok), null);
	assert.equal(postRefusal(member, open, { ...ok, banned: true, muted: true }), "banned");
	assert.equal(postRefusal(member, open, { ...ok, muted: true }), "muted");
	assert.equal(postRefusal(member, open, { ...ok, closed: true }), "closed");
	assert.equal(postRefusal(member, open, { ...ok, recentPosts: POSTS_PER_HOUR - 1 }), null);
	assert.equal(postRefusal(member, open, { ...ok, recentPosts: POSTS_PER_HOUR }), "rateLimited");
	// Owners are never refused, not even on a closed thread or past the limit.
	assert.equal(postRefusal(owner, draft, { banned: true, muted: true, closed: true, recentPosts: 99 }), null);
}

// A new member's first post waits when the site asks for it; owners and known members never wait.
{
	assert.equal(newPostStatus({ owner: false, approveFirstPost: true, authorHasVisiblePost: false }), "pending");
	assert.equal(newPostStatus({ owner: false, approveFirstPost: true, authorHasVisiblePost: true }), "visible");
	assert.equal(newPostStatus({ owner: false, approveFirstPost: false, authorHasVisiblePost: false }), "visible");
	assert.equal(newPostStatus({ owner: true, approveFirstPost: true, authorHasVisiblePost: false }), "visible");
	assert.equal(SITE_SETTING_DEFAULTS.communityApproveFirstPost, true);
	assert.equal(SITE_SETTING_DEFAULTS.communityReplyEmails, true);
	assert.equal(parseSiteSetting("communityApproveFirstPost", false), false);
	assert.equal(parseSiteSetting("communityReplyEmails", "no"), undefined);
}

// Names: the account's name, one line, else a plain word; never an address.
{
	assert.equal(authorName("  Ada \n Lovelace "), "Ada Lovelace");
	assert.equal(authorName(null), "Member");
	assert.equal(authorName(""), "Member");
	assert.equal(authorName("x".repeat(90)).length, 60);
	assert.equal(authorInitials("Ada Lovelace"), "AL");
	assert.equal(authorInitials("Member"), "ME");
	const store = readFileSync(new URL("../lib/community/store.ts", import.meta.url), "utf8");
	// The author map is built from name (and email only to tell owners apart): no email leaves it.
	assert.ok(!/email:\s*r\.email/.test(store), "an author carries an email");
}

// What people type: titles one line and bounded, posts trimmed and bounded.
{
	assert.equal(threadTitle("  Hello\n world "), "Hello world");
	assert.throws(() => threadTitle("   "), CommunityInputError);
	assert.throws(() => threadTitle("x".repeat(161)), CommunityInputError);
	assert.equal(postBody("\r\n hi \r\n"), "hi");
	assert.throws(() => postBody(""), CommunityInputError);
	assert.throws(() => postBody(42), CommunityInputError);
	assert.throws(() => postBody("x".repeat(20_001)), CommunityInputError);
}

// Order: pinned first, then newest activity or newest thread.
{
	const t = (id: string, pinned: boolean, created_at: string, last_post_at: string) => ({ id, pinned, created_at, last_post_at });
	const list = [
		t("old-busy", false, "2026-01-01", "2026-03-01"),
		t("new-quiet", false, "2026-02-01", "2026-02-01"),
		t("pinned", true, "2025-01-01", "2025-01-01"),
	];
	assert.deepEqual(
		sortThreads(list, "activity").map((x) => x.id),
		["pinned", "old-busy", "new-quiet"],
	);
	assert.deepEqual(
		sortThreads(list, "new").map((x) => x.id),
		["pinned", "new-quiet", "old-busy"],
	);
	assert.equal(parseThreadSort("new"), "new");
	assert.equal(parseThreadSort("drop table"), "activity");
}

// The reply email: escaped member text, an unsubscribe link that names one account and expires.
{
	const mail = buildReplyEmail({
		siteName: "Action Editor",
		threadTitle: 'Hi <script>alert(1)</script> "x"',
		replier: "Eve <b>",
		openUrl: "https://example.com/app?thread=1",
		unsubscribeUrl: "https://example.com/api/community/unsubscribe?t=abc",
	});
	assert.ok(!mail.html.includes("<script>"));
	assert.ok(!mail.html.includes("<b>"));
	assert.ok(mail.html.includes("unsubscribe"));
	assert.ok(mail.text.includes("https://example.com/api/community/unsubscribe?t=abc"));
	const now = Date.now();
	const token = unsubscribeToken("user-1", now);
	assert.equal(unsubscribeUser(token, now), "user-1");
	assert.equal(unsubscribeUser(token, now + 400 * 24 * 3_600_000), null);
	assert.equal(unsubscribeUser(`${token}x`, now), null);
	assert.equal(unsubscribeUser(null, now), null);
	// One email per thread and person an hour.
	assert.equal(replyEmailKey("t", "u", 3_600_000 * 5 + 10), replyEmailKey("t", "u", 3_600_000 * 5 + 3_000_000));
	assert.notEqual(replyEmailKey("t", "u", 3_600_000 * 5), replyEmailKey("t", "u", 3_600_000 * 6));
}

// A locked board gives nothing away: its threads, titles too, are never read for someone who may not see them.
{
	const store = readFileSync(new URL("../lib/community/store.ts", import.meta.url), "utf8");
	const list = store.slice(store.indexOf("export async function listThreads"), store.indexOf("export type ThreadAnswer"));
	assert.ok(list.indexOf("!canReadBoard(viewer, board)") > 0);
	assert.ok(list.indexOf("!canReadBoard(viewer, board)") < list.indexOf('.from("community_threads")'), "threads are read before the lock is checked");
	assert.ok(store.includes("{ found: true; open: false; board: BoardListItem }"), "a locked thread's answer carries more than its board");
	const route = readFileSync(new URL("../app/api/community/threads/[id]/route.ts", import.meta.url), "utf8");
	assert.match(route, /locked: true, board: got\.board, signedIn/);
	const board = { id: BOARD, open: false } as never;
	assert.equal(lockedBoard({ boards: [board], activeBoardId: BOARD }), board);
	assert.equal(lockedBoard({ boards: [{ id: BOARD, open: true } as never], activeBoardId: BOARD }), undefined);
	assert.equal(lockedBoard({ boards: [board], activeBoardId: null }), undefined);
}

// The sales page: text beside a board or course, no longer than the app allows. An older database keeps working until it is updated.
{
	for (const table of ["community_boards", "training_courses"]) {
		assert.equal(schemaColumn(table, "sales_page"), `"sales_page" "text" DEFAULT ''::"text" NOT NULL`);
		assert.ok(
			schemaTable(table).includes(`CONSTRAINT "${table}_sales_page_check" CHECK (("char_length"("sales_page") <= ${SALES_PAGE_MAX}))`),
			`${table}: the length the app allows`,
		);
	}
	assert.match(salesPageColumnMissing("Could not find the 'sales_page' column of 'community_boards' in the schema cache") ?? "", /Update database/);
	assert.equal(salesPageColumnMissing("duplicate key"), null);
}

// Deleting a thread: an owner any, a member only their own, nobody signed out.
{
	const store = readFileSync(new URL("../lib/community/store.ts", import.meta.url), "utf8");
	const fn = store.slice(store.indexOf("export async function deleteThread"), store.indexOf("/** Reports a post"));
	assert.match(fn, /if \(!viewer\.userId \|\|[^\n]*return false/);
	assert.match(fn, /if \(!viewer\.owner\) q = q\.eq\("author_id", viewer\.userId\)/);
}

// Posts are drawn from Markdown as React elements, never as HTML.
{
	for (const f of ["ThreadView.tsx", "CommunityPanel.tsx", "CommunityRailItems.tsx"]) {
		const src = readFileSync(new URL(`../packages/actioneditor-editor/community/${f}`, import.meta.url), "utf8");
		assert.ok(!src.includes("dangerouslySetInnerHTML"), `${f} sets HTML`);
	}
	const view = readFileSync(new URL("../packages/actioneditor-editor/community/ThreadView.tsx", import.meta.url), "utf8");
	assert.ok(view.includes("<LessonBody"), "posts are not drawn with LessonBody");
}

// No Realtime (owner rule): the community never opens a channel.
{
	for (const f of ["lib/community/store.ts", "packages/actioneditor-editor/community/community-store.ts", "packages/actioneditor-editor/community/ThreadView.tsx"]) {
		const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
		assert.ok(!/\.channel\(|realtime/i.test(src.replace(/No Realtime[^\n]*/g, "")), `${f} uses Realtime`);
	}
}

// The tables are server-only, like every other table.
{
	for (const table of ["community_boards", "community_threads", "community_posts", "community_reports", "community_bans", "community_email_optouts"]) {
		assert.ok(schemaHasTable(table), `${table} is not created`);
		assert.ok(schemaHasRls(table), `${table} has no RLS`);
		assert.ok(!/anon|authenticated|PUBLIC/.test(schemaPrivileges(table)), `${table} is not revoked`);
		assert.ok(!/CREATE POLICY/.test(schemaTableStatements(table)), `${table} has a policy`);
	}
}

// A time from a clock a few seconds ahead reads as now, never "in 15 seconds".
{
	const now = new Date("2026-12-11T22:00:00Z");
	assert.equal(pastTime("2026-12-11T22:00:15Z", now).getTime(), now.getTime());
	assert.equal(pastTime("2026-12-11T21:59:00Z", now).toISOString(), "2026-12-11T21:59:00.000Z");
}

// /app keeps its query on the way to the editor, so a reply email's /app?thread=… opens the thread.
{
	const tanstack = readFileSync("src/routes/workspace/index.tsx", "utf8");
	assert.match(tanstack, /location\.searchStr/);
	assert.match(tanstack, /redirect\(\{ href: `\/app\/media\$\{location\.searchStr \?\? ""\}` \}\)/);
}

console.log("community: ok");
