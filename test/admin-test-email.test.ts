import assert from "node:assert/strict";
import { sendTestEmail } from "../lib/email/test-email";
import type { EmailTransport } from "../lib/email/types";

const sent: Array<{ to: string; from: string; subject: string; html: string }> = [];
const ok: EmailTransport = { id: "fake", label: "Fake", configured: () => true, send: async (m) => (sent.push(m), true) };
const refusing: EmailTransport = {
	id: "fake",
	label: "Fake",
	configured: () => true,
	send: async () => false,
	sendWithReason: async () => ({ ok: false, status: 403, reason: "The example.com domain is not verified." }),
};
const from = () => "Site <support@example.com>";
const site = "https://site.example";

assert.deepEqual(await sendTestEmail("nope", site, { from, transport: () => ok }), { ok: false, code: "badAddress" });
assert.deepEqual(await sendTestEmail("me@example.org", site, { from: () => null, transport: () => ok }), { ok: false, code: "noFrom" });
assert.equal((await sendTestEmail("me@example.org", site, { from, transport: () => null })).code, "noTransport");

const good = await sendTestEmail("Me@Example.org", site, { from, transport: () => ok });
assert.equal(good.ok, true);
assert.equal(good.code, "sent");
assert.equal(sent.length, 1);
assert.equal(sent[0]?.from, "Site <support@example.com>");
assert.ok(sent[0]?.html.includes("https://site.example"));

const bad = await sendTestEmail("me@example.org", "<b>x</b>", { from, transport: () => refusing });
assert.deepEqual(bad, { ok: false, code: "refused", from: "Site <support@example.com>", transport: "Fake", reason: "The example.com domain is not verified." });

console.log("admin-test-email: ok");
