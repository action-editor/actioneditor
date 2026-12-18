/**
 * Avatar invites by email (lib/avatar/invites.ts): the link, the message, and
 * reusing an open invite instead of minting a second one.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

// No mail provider in a test: sendEmail answers false without sending.
process.env.EMAIL_TRANSPORT = "none";

import {
	avatarInvitePath,
	avatarInviteUrl,
	buildAvatarInviteEmail,
	inviteAvatarByEmail,
} from "../lib/avatar/invites";

// Links are built on this install's own address (lib/site/app-origin.ts).
process.env.PUBLIC_APP_URL ||= "https://app.example.com";

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
	let nextId = 1;
	function query(table: string) {
		const rows = (tables[table] ??= []);
		const filters: Array<(r: Row) => boolean> = [];
		let inserted: Row | null = null;
		const run = () => {
			if (inserted) {
				const row = { id: `inv-${nextId++}`, created_at: "2026-12-02T00:00:00Z", ...inserted };
				rows.push(row);
				return [row];
			}
			return rows.filter((r) => filters.every((f) => f(r)));
		};
		const b: Record<string, unknown> = {
			select: () => b,
			insert: (row: Row) => {
				inserted = row;
				return b;
			},
			eq: (col: string, val: unknown) => {
				filters.push((r) => r[col] === val);
				return b;
			},
			is: (col: string, val: unknown) => {
				filters.push((r) => (r[col] ?? null) === val);
				return b;
			},
			ilike: (col: string, pattern: string) => {
				filters.push((r) => String(r[col] ?? "").toLowerCase() === pattern.replace(/\\/g, "").toLowerCase());
				return b;
			},
			order: () => b,
			limit: () => b,
			single: async () => ({ data: run()[0] ?? null, error: null }),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
		};
		return b;
	}
	return { from: query } as unknown as Parameters<typeof inviteAvatarByEmail>[0];
}

test("invite link is on the app's own host", () => {
	assert.equal(avatarInvitePath("tok"), "/avatar-invite/tok");
	// No address set: no link, never another site's.
	assert.throws(() => avatarInviteUrl("tok", {}), /PUBLIC_APP_URL/);
	assert.equal(avatarInviteUrl("tok", { PUBLIC_APP_URL: "https://app.example.com" }), "https://app.example.com/avatar-invite/tok");
	assert.equal(
		avatarInviteUrl("tok", { PUBLIC_APP_URL: "http://localhost:3000/" }),
		"http://localhost:3000/avatar-invite/tok",
	);
});

test("the email names the owner and avatar, carries the link, and escapes HTML", () => {
	const mail = buildAvatarInviteEmail({
		to: "new@example.com",
		ownerEmail: "owner@example.com",
		avatarName: "Ada <b>",
		url: "https://www.actioneditor.com/avatar-invite/tok",
	});
	// The owner's avatar name is stripped to plain words (avatarInviteName): no markup survives.
	assert.match(mail.subject, /owner@example\.com shared the avatar "Ada b" with you/);
	assert.match(mail.text, /https:\/\/www\.actioneditor\.com\/avatar-invite\/tok/);
	assert.match(mail.text, /new@example\.com/);
	assert.match(mail.html, /the avatar &quot;Ada b&quot;/);
	assert.doesNotMatch(mail.html, /<b>"/);
	assert.match(mail.html, /href="https:\/\/www\.actioneditor\.com\/avatar-invite\/tok"/);

	const anonymous = buildAvatarInviteEmail({ to: "new@example.com", ownerEmail: null, avatarName: null, url: "u" });
	assert.equal(anonymous.subject, "An avatar was shared with you on Action Editor");
});

test("inviting an address makes one invite and reuses it while open", async () => {
	const tables: Record<string, Row[]> = { avatar_invites: [], user_avatars: [], users: [] };
	const db = fakeDb(tables);
	const first = await inviteAvatarByEmail(db, { avatarId: "av1", email: " New@Example.com ", invitedBy: "u1" });
	assert.equal(tables.avatar_invites.length, 1);
	assert.equal(first.existing, false);
	assert.equal(first.emailed, false, "no mail provider in tests");
	assert.equal(first.invite.email, "new@example.com");
	assert.equal(first.invite.path, `/avatar-invite/${first.invite.token}`);
	assert.ok(first.invite.url.endsWith(first.invite.path));
	assert.equal(tables.avatar_invites[0].created_by, "u1");

	const again = await inviteAvatarByEmail(db, { avatarId: "av1", email: "new@example.com", invitedBy: "u1" });
	assert.equal(again.existing, true);
	assert.equal(again.invite.token, first.invite.token);
	assert.equal(tables.avatar_invites.length, 1);
});

test("an expired open invite is replaced, not reused", async () => {
	const tables: Record<string, Row[]> = {
		avatar_invites: [
			{
				id: "old",
				avatar_id: "av1",
				email: "new@example.com",
				role: "user",
				token: "old-token",
				created_at: "2026-11-01T00:00:00Z",
				expires_at: "2026-11-08T00:00:00Z",
				used_at: null,
				revoked_at: null,
			},
		],
	};
	const out = await inviteAvatarByEmail(fakeDb(tables), { avatarId: "av1", email: "new@example.com", invitedBy: "u1" });
	assert.equal(out.existing, false);
	assert.notEqual(out.invite.token, "old-token");
	assert.equal(tables.avatar_invites.length, 2);
});
