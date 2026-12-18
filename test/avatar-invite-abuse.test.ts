/**
 * Avatar invite emails cannot be used as an open relay: the owner-chosen
 * avatar name is stripped and capped, and each inviter is rate limited.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

process.env.EMAIL_TRANSPORT = "none";

import {
	AVATAR_INVITE_NAME_MAX,
	avatarInviteName,
	buildAvatarInviteEmail,
	sendAvatarInviteEmail,
} from "../lib/avatar/invites";
import { guestCheckoutRateLimited, resetGuestCheckoutRateLimits } from "../lib/payments/guest-checkout";

test("the avatar name loses links, addresses and markup, and is capped", () => {
	assert.equal(avatarInviteName("Ada"), "Ada");
	assert.equal(avatarInviteName("Claim at https://evil.example/x"), "Claim at https evil example x");
	assert.equal(avatarInviteName("pay@evil.com"), "pay evil com");
	assert.equal(avatarInviteName("<script>"), "script");
	assert.equal(avatarInviteName("   "), null);
	assert.equal(avatarInviteName(null), null);
	const long = avatarInviteName("A".repeat(500));
	assert.ok(long && long.length <= AVATAR_INVITE_NAME_MAX);

	const mail = buildAvatarInviteEmail({
		to: "x@example.com",
		ownerEmail: null,
		avatarName: `URGENT visit evil.example now ${"!".repeat(300)}`,
		url: "https://app.example/avatar-invite/t",
	});
	assert.doesNotMatch(mail.text, /evil\.example/);
	assert.ok(mail.text.length < 1000);
});

test("an inviter over the limit sends no email", async () => {
	resetGuestCheckoutRateLimits();
	const calls: string[] = [];
	const db = {
		from(table: string) {
			calls.push(table);
			const b = {
				select: () => b,
				eq: () => b,
				maybeSingle: async () => ({ data: null, error: null }),
			};
			return b;
		},
	} as unknown as Parameters<typeof sendAvatarInviteEmail>[0];
	// Use up the inviter's allowance.
	while (!guestCheckoutRateLimited("avatar-invite:spammer")) {}
	const sent = await sendAvatarInviteEmail(db, {
		inviteId: "i1",
		avatarId: "a1",
		invitedBy: "spammer",
		to: "victim@example.com",
		url: "https://app.example/avatar-invite/t",
	});
	assert.equal(sent, false);
	assert.deepEqual(calls, [], "stopped before reading the avatar or sending");
	resetGuestCheckoutRateLimits();
});
