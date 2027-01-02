/**
 * Who may call the HighLevel workflow routes, and for which location.
 *
 * HighLevel's X-GHL-Signature is one key for every marketplace app, and a
 * workflow body names no app, time or delivery id: a signed body is never a
 * proof here, only the X-AE-Workflow-Secret header is. After the header, a
 * trigger is kept only for a connected location with workflows on, and a
 * removal only takes a trigger of the location the call names.
 *
 * No network and no database: the routes are called with requests made here.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { headerNames, proveCall, refusalReason } from "../integrations/highlevel-workflows/auth";
import { parseSubscriptionChange, secretMatches } from "../integrations/highlevel-workflows/logic";
import { applySubscriptionChange, type LocationAccounts, workflowsOnAt } from "../integrations/highlevel-workflows/store";
import { verifyGhlWebhook } from "../lib/ghl/webhook-signature";
import { AppRequest } from "../src/web/http";

const SECRET = "workflow-secret-for-tests";
process.env.GHL_WORKFLOW_ACTION_SECRET = SECRET;
// The site's own shared location (package.json sets the same one for the whole chain).
process.env.GHL_SHARED_LOCATION_ID = "testSharedLocation01";

const h = (o: Record<string, string>) => new Headers(o);
const src = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

/** A request as the site's router hands it to a route. */
function request(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): AppRequest {
	return new AppRequest(`https://site.test${path}`, {
		method: init.method ?? "POST",
		headers: { "content-type": "application/json", ...(init.headers ?? {}) },
		...(init.body !== undefined ? { body: init.body } : {}),
	});
}

/** A signature that really verifies, made with a key of this test's own. */
function signedByTestKey(body: string) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const signature = sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	return { signature, verifies: (raw: string, sig: string | null) => verifyGhlWebhook(raw, sig, pem) };
}

test("the secret is compared in constant time, whatever length was sent", () => {
	assert.equal(secretMatches(SECRET, SECRET), true);
	assert.equal(secretMatches(`${SECRET}x`, SECRET), false, "longer");
	assert.equal(secretMatches(SECRET.slice(0, -1), SECRET), false, "a prefix");
	assert.equal(secretMatches("", SECRET), false);
	assert.equal(secretMatches(SECRET, ""), false);
	assert.equal(secretMatches(null, SECRET), false);
	assert.equal(secretMatches(SECRET, undefined), false);
	const logic = src("integrations/highlevel-workflows/logic.ts");
	const body = logic.slice(logic.indexOf("export function secretMatches"), logic.indexOf("// ── Subscriptions"));
	assert.match(body, /timingSafeEqual\(digest\(given\), digest\(expected\)\)/);
	assert.doesNotMatch(body, /\.length\s*[!=]==/, "no early exit on length");
});

test("only the secret header proves a call: a HighLevel signature alone is refused", () => {
	const body = JSON.stringify({ data: {}, extras: { locationId: "abcdefghij0123456789" }, meta: { key: "post_video" } });
	const { signature, verifies } = signedByTestKey(body);
	assert.equal(verifies(body, signature), true, "the signature in this test really verifies");
	assert.equal(proveCall(h({ "x-ae-workflow-secret": SECRET })), "secret");
	assert.equal(proveCall(h({ "x-ae-workflow-secret": SECRET, "x-ghl-signature": signature })), "secret");
	assert.equal(proveCall(h({ "x-ghl-signature": signature })), null, "signed, no secret");
	assert.equal(proveCall(h({ "x-ae-workflow-secret": "wrong", "x-ghl-signature": signature })), null);
	assert.equal(proveCall(h({})), null);
	// proveCall never sees the body, so no signed body can ever stand in for the secret.
	assert.equal(proveCall.length, 1);
	const auth = src("integrations/highlevel-workflows/auth.ts");
	const prove = auth.slice(auth.indexOf("export function proveCall"), auth.indexOf("export function refusalReason"));
	assert.doesNotMatch(prove, /verifyGhlWebhook|GHL_SIGNATURE_HEADER/);
});

test("off without the secret, whatever a call brings", () => {
	const before = process.env.GHL_WORKFLOW_ACTION_SECRET;
	try {
		delete process.env.GHL_WORKFLOW_ACTION_SECRET;
		assert.equal(proveCall(h({ "x-ae-workflow-secret": "" })), null);
		assert.equal(proveCall(h({ "x-ae-workflow-secret": "undefined" })), null);
		assert.match(refusalReason(h({}), "{}"), /workflows are off/);
	} finally {
		process.env.GHL_WORKFLOW_ACTION_SECRET = before;
	}
});

test("a refusal says which proof was missing, never a value", () => {
	const body = '{"extras":{"locationId":"abcdefghij0123456789"}}';
	const { signature, verifies } = signedByTestKey(body);
	assert.equal(refusalReason(h({}), body), "no X-AE-Workflow-Secret header");
	assert.match(refusalReason(h({ "x-ae-workflow-secret": "wrong-value" }), body), /does not match/);
	assert.doesNotMatch(refusalReason(h({ "x-ae-workflow-secret": "wrong-value" }), body), /wrong-value/);
	const signed = refusalReason(h({ "x-ghl-signature": signature }), body, verifies);
	assert.match(signed, /HighLevel signed the call/);
	assert.match(signed, /not enough/);
	assert.doesNotMatch(signed, new RegExp(signature.slice(0, 12).replace(/[+/]/g, ".")));
	// HighLevel's own keys did not make this test's signature.
	assert.equal(refusalReason(h({ "x-ghl-signature": signature }), body), "no X-AE-Workflow-Secret header");
	assert.equal(headerNames(h({ "x-ghl-signature": "x", cookie: "c", "x-ae-workflow-secret": "s" })), "x-ae-workflow-secret, x-ghl-signature");
});

test("routes: every workflow route refuses a call without the secret header, signed or not", async () => {
	const actions = await import("../integrations/highlevel-workflows/routes/actions");
	const subscriptions = await import("../integrations/highlevel-workflows/routes/subscriptions");
	const options = await import("../integrations/highlevel-workflows/routes/options");
	const keys = await import("../integrations/highlevel-workflows/routes/keys");
	// No location id in these bodies, so the refusal record reads no database.
	const body = JSON.stringify({ type: "INSTALL", appId: "another-app", locationId: "L1" });
	const signature = signedByTestKey(body).signature;
	const headers = { "x-ghl-signature": signature };
	assert.equal((await actions.POST(request("/api/highlevel-workflows/actions?action=post_video", { headers, body }))).status, 401);
	assert.equal((await subscriptions.POST(request("/api/highlevel-workflows/subscriptions", { headers, body }))).status, 401);
	// The options route reads the location from the address, which no signature covers.
	const victim = "/api/highlevel-workflows/options?source=social_accounts&locationId=abcdefghij0123456789";
	assert.equal((await options.POST(request(victim, { headers, body }))).status, 401);
	assert.equal((await options.GET(request(victim, { method: "GET", headers }))).status, 401);
	assert.equal((await options.GET(request(victim, { method: "GET" }))).status, 401);
	for (const entry of ["action=render_template", "trigger=post_published"]) assert.equal((await options.POST(request(`/api/highlevel-workflows/options?${entry}`, { headers, body }))).status, 401);
	assert.equal((await keys.POST(request("/api/highlevel-workflows/keys", { headers, body: '{"locationId":"L1"}' }))).status, 401);
	assert.equal((await actions.POST(request("/api/highlevel-workflows/actions?action=post_video", { headers: { "x-ae-workflow-secret": "wrong" }, body }))).status, 401);
});

test("routes: with the secret header a call is read (answers that need no database)", async () => {
	const actions = await import("../integrations/highlevel-workflows/routes/actions");
	const subscriptions = await import("../integrations/highlevel-workflows/routes/subscriptions");
	const options = await import("../integrations/highlevel-workflows/routes/options");
	const headers = { "x-ae-workflow-secret": SECRET };
	// The portal's "Test your request": no location, the sample reply.
	const sample = await actions.POST(request("/api/highlevel-workflows/actions?action=account_status", { headers, body: "{}" }));
	assert.equal(sample.status, 200);
	assert.equal(((await sample.json()) as { test?: boolean }).test, true);
	assert.equal((await actions.POST(request("/api/highlevel-workflows/actions?action=nope", { headers, body: "{}" }))).status, 404);
	assert.equal((await options.GET(request("/api/highlevel-workflows/options?source=nope&locationId=L1", { method: "GET", headers }))).status, 404);
	assert.equal((await options.GET(request("/api/highlevel-workflows/options?source=templates", { method: "GET", headers }))).status, 400);
	assert.equal((await options.POST(request("/api/highlevel-workflows/options?action=nope", { headers, body: '{"extras":{"locationId":"L1"}}' }))).status, 404);
	assert.equal((await options.POST(request("/api/highlevel-workflows/options?trigger=post_published", { headers, body: '{"data":{},"meta":{"key":"post_published"}}' }))).status, 400);
	assert.equal((await subscriptions.POST(request("/api/highlevel-workflows/subscriptions", { headers, body: '{"type":"INSTALL"}' }))).status, 400);
	// A trigger that is not one of ours is not kept, whatever location it names.
	const foreign = JSON.stringify({
		triggerData: { id: "sub1", key: "someone_elses_trigger", eventType: "CREATED", targetUrl: "https://services.leadconnectorhq.com/x" },
		extras: { locationId: "abcdefghij0123456789" },
	});
	assert.equal((await subscriptions.POST(request("/api/highlevel-workflows/subscriptions", { headers, body: foreign }))).status, 404);
});

// ── Subscriptions: which location a trigger may be kept or removed for ──────

interface Op {
	table: string;
	op: "select" | "delete" | "upsert";
	filters: Record<string, unknown>;
	row?: Record<string, unknown>;
}

/** A Supabase stand-in that records each statement and its filters. */
function recordingSupabase(held: { location_id: string } | null = null) {
	const ops: Op[] = [];
	const from = (table: string) => {
		const op: Op = { table, op: "select", filters: {} };
		ops.push(op);
		const builder: Record<string, unknown> = {};
		builder.select = () => builder;
		builder.delete = () => {
			op.op = "delete";
			return builder;
		};
		builder.upsert = (row: Record<string, unknown>) => {
			op.op = "upsert";
			op.row = row;
			return builder;
		};
		builder.eq = (column: string, value: unknown) => {
			op.filters[column] = value;
			return builder;
		};
		builder.maybeSingle = () => Promise.resolve({ data: held, error: null });
		builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(resolve);
		return builder;
	};
	return { supabase: { from } as never, ops };
}

const location = (locationId: string, shared = false): LocationAccounts => ({
	locationId,
	locationRowId: "row1",
	companyId: "co1",
	primaryUserId: "u1",
	userIds: new Set(["u1"]),
	shared,
});
const connected = (...ls: LocationAccounts[]) => async () => new Map(ls.map((l) => [l.locationId, l]));

const change = (eventType: string, locationId = "loc1", id = "sub1") => {
	const parsed = parseSubscriptionChange({
		triggerData: { id, key: "post_published", eventType, targetUrl: "https://services.leadconnectorhq.com/hooks/t" },
		extras: { locationId, workflowId: "wf1", companyId: "co1" },
	});
	assert.ok(parsed);
	return parsed;
};

test("workflows are on at a connected location, and at the shared one only when the site allows it", () => {
	const before = process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
	try {
		delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		assert.equal(workflowsOnAt(undefined), false, "not connected");
		assert.equal(workflowsOnAt(null), false);
		assert.equal(workflowsOnAt(location("loc1")), true);
		assert.equal(workflowsOnAt(location("shared", true)), false);
		process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = "1";
		assert.equal(workflowsOnAt(location("shared", true)), true);
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		else process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = before;
	}
});

test("subscriptions: a trigger is kept only for a connected location with workflows on", async () => {
	const ok = recordingSupabase();
	assert.equal(await applySubscriptionChange(ok.supabase, change("CREATED"), connected(location("loc1"))), "saved");
	const saved = ok.ops.find((o) => o.op === "upsert");
	assert.equal(saved?.row?.location_id, "loc1");
	assert.equal(saved?.row?.subscription_id, "sub1");

	// A location this site is not connected to: nothing is read or written.
	const unknown = recordingSupabase();
	assert.equal(await applySubscriptionChange(unknown.supabase, change("CREATED", "elsewhere"), connected(location("loc1"))), "refused");
	assert.deepEqual(unknown.ops, []);

	// The site's shared location with the switch off.
	const before = process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
	try {
		delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		const shared = recordingSupabase();
		assert.equal(await applySubscriptionChange(shared.supabase, change("UPDATED", "shared"), connected(location("shared", true))), "refused");
		assert.deepEqual(shared.ops, []);
		process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = "1";
		assert.equal(await applySubscriptionChange(recordingSupabase().supabase, change("UPDATED", "shared"), connected(location("shared", true))), "saved");
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		else process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = before;
	}
});

test("subscriptions: a call about one location never moves or removes another location's trigger", async () => {
	// sub1 belongs to loc1; a call for loc2 (also connected) names the same id.
	const taken = recordingSupabase({ location_id: "loc1" });
	assert.equal(await applySubscriptionChange(taken.supabase, change("UPDATED", "loc2"), connected(location("loc1"), location("loc2"))), "refused");
	assert.equal(taken.ops.some((o) => o.op === "upsert"), false);

	// Its own location may change it.
	const own = recordingSupabase({ location_id: "loc1" });
	assert.equal(await applySubscriptionChange(own.supabase, change("UPDATED", "loc1"), connected(location("loc1"))), "saved");

	// A removal is scoped to the location the call names, and needs no connection (an uninstall's clean-up).
	const removal = recordingSupabase();
	assert.equal(await applySubscriptionChange(removal.supabase, change("DELETED", "loc2"), connected()), "deleted");
	assert.deepEqual(removal.ops, [{ table: "ghl_workflow_subscriptions", op: "delete", filters: { subscription_id: "sub1", location_id: "loc2" } }]);
});

test("the other HighLevel-signed routes bind the body to this app or to a thread of ours", () => {
	// Install and uninstall events: our app id, a recent timestamp, one delivery each.
	const route = src("app/api/ghl/webhooks/route.ts");
	assert.match(route, /checkGhlWebhookEvent\(payload, \{ appId: ghlAppId\(\) \}\)/);
	assert.match(route, /firstSightOfGhlWebhook\(payload\.webhookId\)/);
	assert.ok(route.indexOf("checkGhlWebhookEvent(") < route.indexOf('payload.type === "INSTALL"'));
	// Team replies: stored only for a location and contact a question of ours opened, once per message.
	const service = src("integrations/highlevel-chat/service.ts");
	const record = service.slice(service.indexOf("export async function recordTeamReply"));
	assert.match(record, /\.eq\("location_id", reply\.locationId\)/);
	assert.match(record, /\.eq\("contact_id", reply\.contactId\)/);
	assert.match(record, /23505/);
});
