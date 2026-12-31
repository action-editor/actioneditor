import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildSignInCodeEmail, sendSignInCodeOurselves, signInCodeLink } from "../lib/auth/email-code";
import type { OutgoingEmail } from "../lib/email/types";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";
import { onSite, type SiteSetup } from "./helpers/site-setup";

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
// Without a link it says nothing of one.
const codeOnly = buildSignInCodeEmail({ code: "123456", link: null, siteName: "Action Editor" });
assert.equal(codeOnly.subject, msg.subject);
assert.ok(codeOnly.text.includes("123456") && codeOnly.html.includes("123456"));
assert.doesNotMatch(`${codeOnly.text}${codeOnly.html}`, /link|href|null/);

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

// The routes: the email that goes out, or what the database's mailer is told, by who asks at which address.
{
	const keys = ["PUBLIC_SUPABASE_URL", "SUPABASE_URL", "PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GHL_SHARED_SECRET", "RESEND_API_KEY", "AUTH_EMAIL_FROM"] as const;
	const before = keys.map((name) => [name, process.env[name]] as const);
	const realFetch = globalThis.fetch;
	const realWarn = console.warn;
	const log: string[] = [];
	console.warn = (...args: unknown[]) => void log.push(args.join(" "));
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_URL: TEST_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service", GHL_SHARED_SECRET: "test-secret", AUTH_EMAIL_FROM: "help@example.org" });
	const user = { id: "0a000000-0000-4000-8000-0000000000aa", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, identities: [], created_at: "2026-12-01T00:00:00Z" };
	const emails: { from: string; to: string[]; subject: string; text: string }[] = [];
	const told: (string | null)[] = [];
	let typed = "";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		if (url.host === "api.resend.com") {
			emails.push(JSON.parse(String(init?.body)));
			return answer({ id: "mail" });
		}
		assert.equal(url.origin, TEST_SUPABASE_URL);
		if (url.pathname === "/auth/v1/admin/generate_link") return answer({ ...user, action_link: "x", email_otp: "654321", hashed_token: "h-abc", verification_type: "magiclink", redirect_to: "" });
		if (["/auth/v1/otp", "/auth/v1/signup"].includes(url.pathname)) {
			told.push(url.searchParams.get("redirect_to"));
			return answer(url.pathname.endsWith("otp") ? {} : { ...user, confirmation_sent_at: "2026-12-30T00:00:00Z" });
		}
		// A password that is right, for an address nobody has shown to be theirs: no account has it yet.
		if (url.pathname === "/auth/v1/token") typed = JSON.parse(String(init?.body)).email;
		const person = { ...user, email: typed, email_confirmed_at: "2026-12-01T00:00:00Z" };
		if (url.pathname === "/auth/v1/token") return answer({ access_token: "e30.e30.c2ln", token_type: "bearer", expires_in: 3600, refresh_token: "r", user: person });
		if (["/auth/v1/user", `/auth/v1/admin/users/${user.id}`, "/auth/v1/logout"].includes(url.pathname)) return answer(person);
		if (url.pathname.startsWith("/rest/v1/")) return answer([]);
		throw new Error(`unexpected request to ${url}`);
	}) as typeof fetch;
	const { POST: sendCode } = await import("../app/api/auth/otp/send/route");
	const { POST: password } = await import("../app/api/auth/password/route");
	let people = 0;
	let saidWhy = false;
	const ask = (handler: unknown, host: string, body: Record<string, unknown> = {}) =>
		callRoute(handler, "/api/auth/x", { method: "POST", headers: { host, "x-forwarded-for": `10.0.0.${++people}` }, body: { email: `person${people}@example.org`, next: "/app", ...body } });
	const callback = (origin: string | null) => origin && `${origin}/api/auth/callback?next=%2Fapp`;
	const VIDEO = { env: { PUBLIC_APP_URL: "https://video.example.com" } };
	const TWO_DOMAINS = { env: { PUBLIC_APP_URL: "https://brand-a.example" }, settings: { name: "Brand Videos" }, workers: true };
	try {
		for (const [setup, host, leadsTo] of [
			[VIDEO, "video.example.com", "https://video.example.com"],
			// Somebody else asks for the person's code and writes a host of his own into the request.
			[VIDEO, "evil.example", "https://video.example.com"],
			[{ settings: { address: "https://video.example.com" } }, "evil.example", "https://video.example.com"],
			[{}, "evil.example", null],
			[{}, "localhost:3000", "https://localhost:3000"],
			// A white-label site with two domains on AI Studio: each person's email leads to the domain they are on.
			[TWO_DOMAINS, "brand-a.example", "https://brand-a.example"],
			[TWO_DOMAINS, "brand-b.example", "https://brand-b.example"],
		] as [SiteSetup, string, string | null][]) {
			await onSite(setup, async () => {
				const site = setup.settings?.name ?? "Action Editor";
				process.env.RESEND_API_KEY = "re_test";
				assert.equal((await ask(sendCode, host)).status, 200);
				// Whoever signs in with a password for an address that is not shown to be theirs has the same email sent to it.
				assert.deepEqual((await ask(password, host, { mode: "sign-in", password: "a-long-example-password" })).json, { pending: "confirm_email" });
				assert.equal(emails.length, 2);
				for (const mail of emails.splice(0)) {
					assert.equal(mail.from, `${site} <help@example.org>`);
					assert.equal(mail.subject, `654321 is your ${site} sign-in code`);
					assert.deepEqual(mail.text.match(/https?:\/\/\S+/g), leadsTo && [`${callback(leadsTo)}&token_hash=h-abc&type=magiclink`], `${host}: the link in the email`);
				}
				// With no email of the app's own, the database's mailer: told the same address, or none, and then it uses its own.
				delete process.env.RESEND_API_KEY;
				assert.equal((await ask(sendCode, host)).status, 200);
				assert.deepEqual((await ask(password, host, { mode: "sign-up", password: "a-long-example-password" })).json, { pending: "confirm_email" });
				assert.deepEqual((await ask(password, host, { mode: "sign-in", password: "a-long-example-password" })).json, { pending: "confirm_email" });
				assert.deepEqual(told.splice(0), [callback(leadsTo), callback(leadsTo), callback(leadsTo)], `${host}: what the database's mailer is told`);
				if (leadsTo) assert.equal(log.some((line) => line.includes("sign-in email")), saidWhy, "nothing is said where the link is there");
				else saidWhy = true;
			});
		}
		// Why an email went without its link stands in the server's log, once.
		assert.deepEqual(log.filter((line) => line.includes("sign-in email")), [
			"[app-auth] Set PUBLIC_APP_URL to this site's public address (https://…), or enter it in /admin → Site → Address: the link in a sign-in email needs it.",
		]);
	} finally {
		globalThis.fetch = realFetch;
		console.warn = realWarn;
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

console.log("sign-in-code-email: ok");
