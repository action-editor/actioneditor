import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWorkerSpace, hfAccountOf, WORKER_SPACE_TEMPLATE_ID, workerSpaceNames, workerSpaceUrl } from "../lib/compute/hf-worker-space";

type Call = { url: string; init?: RequestInit };

function fakeFetch(answers: Array<{ status: number; body?: unknown }>, calls: Call[]): typeof fetch {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		const a = answers.shift() ?? { status: 500 };
		return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
}

const pro = { name: "Jo_Doe", isPro: true };
const base = { token: "hf_tok", account: pro, apiKey: "ec_key", appUrl: "https://www.actioneditor.com" };

test("the template is our public worker Space", () => {
	assert.equal(WORKER_SPACE_TEMPLATE_ID, "actioneditor/action-editor-worker");
});

test("a Space's address follows Hugging Face's naming", () => {
	assert.equal(workerSpaceUrl("actioneditor/action-editor-worker"), "https://actioneditor-action-editor-worker.hf.space");
	assert.equal(workerSpaceUrl("Jo_Doe/action-editor-worker-2"), "https://jo-doe-action-editor-worker-2.hf.space");
});

test("duplicating sends the key as a secret and the site as a variable, on free CPU hardware", async () => {
	const calls: Call[] = [];
	const made = await createWorkerSpace(base, fakeFetch([{ status: 200, body: { url: "https://huggingface.co/spaces/Jo_Doe/action-editor-worker" } }], calls));
	assert.deepEqual(made, { ok: true, spaceId: "Jo_Doe/action-editor-worker", spaceUrl: "https://jo-doe-action-editor-worker.hf.space" });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://huggingface.co/api/spaces/actioneditor/action-editor-worker/duplicate");
	assert.equal(calls[0].init?.method, "POST");
	assert.equal((calls[0].init?.headers as Record<string, string>).authorization, "Bearer hf_tok");
	const body = JSON.parse(String(calls[0].init?.body));
	assert.equal(body.repository, "Jo_Doe/action-editor-worker");
	assert.equal(body.hardware, "cpu-basic");
	assert.deepEqual(
		body.secrets.map((s: { key: string; value: string }) => [s.key, s.value]),
		[["AE_API_KEY", "ec_key"]],
	);
	assert.deepEqual(body.variables, [{ key: "AE_APP_URL", value: "https://www.actioneditor.com" }]);
	// Public like the template: the site calls the Space's control routes at its hf.space address.
	assert.equal("private" in body || "visibility" in body, false);
});

test("a taken name moves on to the next", async () => {
	const calls: Call[] = [];
	const made = await createWorkerSpace(base, fakeFetch([{ status: 409 }, { status: 200 }], calls));
	assert.equal(made.ok && made.spaceId, "Jo_Doe/action-editor-worker-2");
	assert.equal(calls.length, 2);
});

test("every name taken says so, after five tries", async () => {
	const calls: Call[] = [];
	const made = await createWorkerSpace(base, fakeFetch(Array(9).fill({ status: 409 }), calls));
	assert.equal(made.ok, false);
	assert.equal(!made.ok && made.reason, "taken");
	assert.equal(calls.length, workerSpaceNames().length);
	assert.equal(workerSpaceNames().length, 5);
});

test("an account without PRO is told before anything is made", async () => {
	const calls: Call[] = [];
	const made = await createWorkerSpace({ ...base, account: { name: "free", isPro: false } }, fakeFetch([], calls));
	assert.equal(!made.ok && made.reason, "needs_pro");
	assert.equal(calls.length, 0);
});

test("a sign-in that may not create a repository asks for it", async () => {
	const made = await createWorkerSpace(base, fakeFetch([{ status: 403, body: { error: "no" } }], []));
	assert.equal(!made.ok && made.reason, "needs_scope");
});

test("other refusals carry Hugging Face's words; no answer is unreachable", async () => {
	const refused = await createWorkerSpace(base, fakeFetch([{ status: 400, body: { error: "Invalid hardware" } }], []));
	assert.equal(!refused.ok && refused.reason, "refused");
	assert.match(!refused.ok ? refused.message : "", /Invalid hardware/);
	const gone = await createWorkerSpace(base, (async () => {
		throw new Error("offline");
	}) as typeof fetch);
	assert.equal(!gone.ok && gone.reason, "unreachable");
});

test("the account comes from whoami-v2, with PRO", async () => {
	const calls: Call[] = [];
	const who = await hfAccountOf("hf_tok", fakeFetch([{ status: 200, body: { name: "Jo_Doe", isPro: true } }], calls));
	assert.deepEqual(who, { name: "Jo_Doe", isPro: true });
	assert.equal(calls[0].url, "https://huggingface.co/api/whoami-v2");
	assert.equal(await hfAccountOf("bad", fakeFetch([{ status: 401 }], [])), null);
});

test("the route makes keys only for a person's own session, and drops a key whose Space was not made", () => {
	const route = readFileSync(new URL("../app/api/user/own-cloud/route.ts", import.meta.url), "utf8");
	assert.match(route, /personSessionRefusal/);
	assert.match(route, /revoked_at/);
	const panel = readFileSync(new URL("../packages/actioneditor-editor/editor/settings/OwnCloudPanel.tsx", import.meta.url), "utf8");
	// A sign-in kept in this browser makes the Space from the tab: that token never reaches our server.
	assert.match(panel, /setUpSpaceHere/);
	assert.match(panel, /action: "key"/);
});
