import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildSignInCodeEmail, sendSignInCodeOurselves, signInCodeLink } from "../lib/auth/email-code";
import type { OutgoingEmail } from "../lib/email/types";

const callbackUrl = "https://site.example/api/auth/callback?next=%2Fapp";

// The link: the callback with the token added, its own query kept.
const link = signInCodeLink(callbackUrl, "hash123", "magiclink");
assert.equal(link, "https://site.example/api/auth/callback?next=%2Fapp&token_hash=hash123&type=magiclink");

// The message: code in the subject and first in the body; the link second.
const msg = buildSignInCodeEmail({ code: "123456", link, siteName: "Action Editor" });
assert.equal(msg.subject, "123456 is your Action Editor sign-in code");
assert.ok(msg.text.indexOf("123456") < msg.text.indexOf(link));
assert.ok(msg.html.includes("123456"));
assert.ok(msg.html.includes("token_hash=hash123&amp;type=magiclink"));

/** A stand-in for the service client's auth.admin. */
function fakeService(opts: { exists: boolean; verification?: "magiclink" | "signup" }) {
	const calls: string[] = [];
	let exists = opts.exists;
	const service = {
		auth: {
			admin: {
				generateLink: async ({ email }: { email: string }) => {
					calls.push(`generate:${email}`);
					if (!exists) return { data: { properties: null, user: null }, error: { code: "user_not_found", status: 404, message: "User not found" } };
					return { data: { properties: { email_otp: "654321", hashed_token: "h-abc", verification_type: opts.verification ?? "magiclink" } }, error: null };
				},
				createUser: async ({ email, email_confirm }: { email: string; email_confirm: boolean }) => {
					calls.push(`create:${email}:${email_confirm}`);
					exists = true;
					return { data: { user: { id: "u1" } }, error: null };
				},
			},
		},
	} as unknown as SupabaseClient;
	return { service, calls };
}

const outbox: OutgoingEmail[] = [];
const send = async (m: OutgoingEmail) => (outbox.push(m), true);

// Sending off: falls back without touching the database.
{
	const { service, calls } = fakeService({ exists: true });
	assert.equal(await sendSignInCodeOurselves({ email: "a@example.org", callbackUrl, createUser: true, service, send, sendingOn: () => false }), "fallback");
	assert.deepEqual(calls, []);
}

// An existing address: one code, sent through the app's email.
{
	const { service, calls } = fakeService({ exists: true });
	assert.equal(await sendSignInCodeOurselves({ email: "a@example.org", callbackUrl, createUser: true, service, send, sendingOn: () => true }), "sent");
	assert.deepEqual(calls, ["generate:a@example.org"]);
	const m = outbox.pop();
	assert.equal(m?.to, "a@example.org");
	assert.ok(m?.subject.startsWith("654321 "));
	assert.ok(m?.text.includes("token_hash=h-abc&type=magiclink"));
}

// A new address: made unconfirmed, then the code; a sign-up token makes a sign-up link.
{
	const { service, calls } = fakeService({ exists: false, verification: "signup" });
	assert.equal(await sendSignInCodeOurselves({ email: "new@example.org", callbackUrl, createUser: true, service, send, sendingOn: () => true }), "sent");
	assert.deepEqual(calls, ["generate:new@example.org", "create:new@example.org:false", "generate:new@example.org"]);
	assert.ok(outbox.pop()?.text.includes("type=signup"));
}

// An email proof never makes a user.
{
	const { service, calls } = fakeService({ exists: false });
	assert.equal(await sendSignInCodeOurselves({ email: "new@example.org", callbackUrl, createUser: false, service, send, sendingOn: () => true }), "fallback");
	assert.deepEqual(calls, ["generate:new@example.org"]);
}

// The provider refusing falls back.
{
	const { service } = fakeService({ exists: true });
	assert.equal(await sendSignInCodeOurselves({ email: "a@example.org", callbackUrl, createUser: true, service, send: async () => false, sendingOn: () => true }), "fallback");
}

console.log("sign-in-code-email: ok");
