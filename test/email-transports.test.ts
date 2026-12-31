import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { INTEGRATIONS } from "../integrations";
import { emailSendingOn, fromHeader, sendEmail } from "../lib/email/send";
import { activeEmailTransport, ALL_EMAIL_TRANSPORTS, getEmailTransport } from "../lib/email/transports";
import type { EmailTransport, OutgoingEmail } from "../lib/email/types";
import { onSite } from "./helpers/site-setup";

const RESEND_ENV = { RESEND_API_KEY: "re_test" };
const id = (env: Record<string, string | undefined>, transports?: readonly EmailTransport[]) =>
	activeEmailTransport(env, transports)?.id ?? null;

test("every transport is an email integration, and every email integration is a transport", () => {
	const emailIntegrations = INTEGRATIONS.filter((m) => m.kind === "email").map((m) => m.id).sort();
	assert.deepEqual(ALL_EMAIL_TRANSPORTS.map((t) => t.id).sort(), emailIntegrations);
	for (const t of ALL_EMAIL_TRANSPORTS) assert.equal(getEmailTransport(t.id), t);
	assert.equal(getEmailTransport("nope"), null);
});

test("a transport is on when its settings are set; EMAIL_TRANSPORT picks one or none", () => {
	assert.equal(id({}), null);
	assert.equal(id({ RESEND_API_KEY: "  " }), null);
	assert.equal(id(RESEND_ENV), "resend");
	assert.equal(id({ ...RESEND_ENV, EMAIL_TRANSPORT: " Resend " }), "resend");
	assert.equal(id({ ...RESEND_ENV, EMAIL_TRANSPORT: "none" }), null);
	assert.equal(id({ ...RESEND_ENV, EMAIL_TRANSPORT: "other" }), null);
	assert.equal(id({ ...RESEND_ENV, EMAIL_TRANSPORT: "" }), "resend");
});

test("with several set up, the first listed is used unless one is named", () => {
	const made = (name: string, on: boolean): EmailTransport => ({
		id: name,
		label: name,
		configured: () => on,
		send: async () => true,
	});
	// Both carry the id "resend": an id must be an integration whose `enabledWhen` the env meets.
	const first = made("resend", true);
	const second: EmailTransport = { ...made("resend", true), label: "second" };
	assert.equal(activeEmailTransport(RESEND_ENV, [first, second]), first);
	assert.equal(activeEmailTransport(RESEND_ENV, [made("resend", false), second]), second);
	// Its integration's own switch (the manifest's `enabledWhen`) still decides.
	assert.equal(activeEmailTransport({}, [first]), null);
});

test("sendEmail goes through the active transport, with the app's From header", async () => {
	const saved = {
		fetch: globalThis.fetch,
		key: process.env.RESEND_API_KEY,
		from: process.env.AUTH_EMAIL_FROM,
		pick: process.env.EMAIL_TRANSPORT,
	};
	const calls: { url: string; body: { from: string; to: string[] } }[] = [];
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	const message: OutgoingEmail = { to: "a@example.com", subject: "s", text: "t", html: "<p>t</p>" };
	try {
		process.env.RESEND_API_KEY = "re_test";
		process.env.AUTH_EMAIL_FROM = "hello@example.com";
		delete process.env.EMAIL_TRANSPORT;
		assert.equal(emailSendingOn(), true);
		assert.equal(await sendEmail(message), true);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://api.resend.com/emails");
		assert.match(calls[0].body.from, /<hello@example\.com>$/);
		assert.deepEqual(calls[0].body.to, ["a@example.com"]);

		process.env.EMAIL_TRANSPORT = "none";
		assert.equal(emailSendingOn(), false);
		assert.equal(await sendEmail(message), false);

		delete process.env.EMAIL_TRANSPORT;
		delete process.env.AUTH_EMAIL_FROM;
		assert.equal(emailSendingOn(), false);
		assert.equal(await sendEmail(message), false);
		assert.equal(calls.length, 1);
	} finally {
		globalThis.fetch = saved.fetch;
		for (const [name, value] of [
			["RESEND_API_KEY", saved.key],
			["AUTH_EMAIL_FROM", saved.from],
			["EMAIL_TRANSPORT", saved.pick],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("core names no transport: features send through lib/email/send.ts", () => {
	const send = readFileSync(new URL("../lib/email/send.ts", import.meta.url), "utf8");
	assert.doesNotMatch(send, /integrations\//);
	assert.match(readFileSync(new URL("../.env.example", import.meta.url), "utf8"), /EMAIL_TRANSPORT=/);
});

test("the emails of a site come from it and speak of it by its own name (/admin → Site), not the project's", async () => {
	const before = process.env.AUTH_EMAIL_FROM;
	process.env.AUTH_EMAIL_FROM = "help@example.org";
	try {
		await onSite({ settings: { name: "Brand Videos" } }, () => assert.equal(fromHeader(), "Brand Videos <help@example.org>"));
		await onSite({ env: { PUBLIC_APP_NAME: "Set by the install" } }, () => assert.equal(fromHeader(), "Set by the install <help@example.org>"));
		// A sign with a meaning of its own there would end the name, or the address, early.
		for (const [name, shown] of [
			['The "Best" <Videos>, Inc.', "The Best Videos Inc."],
			["Brand: Videos; more", "Brand Videos more"],
			["Studio (beta", "Studio beta"],
			["me@home.example", "me home.example"],
			["[Back\\slash]", "Back slash"],
			["動画 Vidéos & Co", "動画 Vidéos & Co"],
			["<>", "Action Editor"],
		])
			await onSite({ settings: { name } }, () => assert.equal(fromHeader(), `${shown} <help@example.org>`, name));
	} finally {
		if (before === undefined) delete process.env.AUTH_EMAIL_FROM;
		else process.env.AUTH_EMAIL_FROM = before;
	}
	// Every file with an email's words in it: the project's name only stands in for a site without one, and as the name of its first plan.
	for (const rel of [
		"integrations/highlevel-chat/service.ts",
		"lib/access/claim-email.ts",
		"lib/auth/email-code.ts",
		"lib/avatar/invites.ts",
		"lib/community/email.ts",
		"lib/community/store.ts",
		"lib/email/send.ts",
		"lib/email/test-email.ts",
		"lib/pages/member.ts",
		"lib/payments/prepaid-reminder.ts",
		"lib/team/seat-notice.ts",
	]) {
		const code = readFileSync(rel, "utf8").replace(/\/\*[\s\S]*?\*\/|(\|\||===) "Action Editor"/g, "");
		assert.doesNotMatch(code, /Action Editor/, rel);
	}
});
