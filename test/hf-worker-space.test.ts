import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	createWorkerSpace,
	hfAccountOf,
	spaceIdForAddress,
	spacePass,
	wakeSleepingSpace,
	WORKER_SPACE_TEMPLATE_ID,
	workerSpaceNames,
	workerSpaceUrl,
} from "../lib/compute/hf-worker-space";
import { HF_BASE_SCOPES, HF_SPACE_SCOPE, hfMayWakeAnySpace, hfSignInScopes } from "../lib/compute/hf-oauth";
import { type OwnCloudConnection, wakeOwnCloud } from "../lib/fleet/own-cloud";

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

test("a Space opens the editor of the site it is linked to", async () => {
	const { editorOrigin } = await import("../workers/browser-editor-space/node-direct/editor-tab");
	assert.equal(editorOrigin({ AE_APP_URL: "https://video.example.com/" }), "https://video.example.com");
	assert.equal(editorOrigin({ AE_APP_URL: "https://video.example.com", AE_EDITOR_ORIGIN: "http://localhost:3000" }), "http://localhost:3000");
	// Linked to a dev server, or with nothing named: the project's site.
	assert.equal(editorOrigin({ AE_APP_URL: "http://127.0.0.1:4000" }), "https://www.actioneditor.com");
	assert.equal(editorOrigin({}), "https://www.actioneditor.com");
	assert.throws(() => editorOrigin({ AE_EDITOR_ORIGIN: "http://video.example.com" }), /https address/);
	assert.match(readFileSync("workers/browser-editor-space/node-direct/main.ts", "utf8"), /const origin = editorOrigin\(process\.env\);/);
});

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

// ─── Waking a private Space ─────────────────────────────────────────────────

const ADDRESS = "https://film-club-video-worker-two.hf.space";
const whoami = { status: 200, body: { name: "someone", orgs: [{ name: "film-club" }] } };
const spaces = { status: 200, body: [{ id: "film-club/video-worker" }, { id: "film-club/video-worker-two" }] };

test("a Space's id is found from its address among the account's and its organisations' Spaces", async () => {
	const calls: Call[] = [];
	assert.equal(await spaceIdForAddress("hf_tok", ADDRESS, fakeFetch([whoami, spaces], calls)), "film-club/video-worker-two");
	// The account's own name does not start the address, so only the organisation's Spaces are listed.
	assert.equal(calls.length, 2);
	assert.match(calls[1]?.url ?? "", /\/api\/spaces\?author=film-club&limit=1000$/);
	assert.equal((calls[1]?.init?.headers as Record<string, string>).authorization, "Bearer hf_tok");
	assert.equal(await spaceIdForAddress("hf_tok", ADDRESS, fakeFetch([whoami, { status: 200, body: [] }], [])), null);
	assert.equal(await spaceIdForAddress("hf_tok", ADDRESS, fakeFetch([{ status: 401 }], [])), null);
});

test("a sleeping Space is restarted; a running or paused one is left as it is", async () => {
	const calls: Call[] = [];
	const asleep = fakeFetch([whoami, spaces, { status: 200, body: { stage: "SLEEPING" } }, { status: 200 }], calls);
	assert.equal(await wakeSleepingSpace("hf_tok", ADDRESS, asleep), "restarted");
	assert.equal(calls[3]?.url, "https://huggingface.co/api/spaces/film-club/video-worker-two/restart");
	assert.equal(calls[3]?.init?.method, "POST");
	assert.equal(await wakeSleepingSpace("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 200, body: { stage: "RUNNING" } }], [])), "awake");
	assert.equal(await wakeSleepingSpace("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 200, body: { stage: "PAUSED" } }], [])), "paused");
	assert.equal(
		await wakeSleepingSpace("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 200, body: { stage: "SLEEPING" } }, { status: 403 }], [])),
		"refused",
	);
});

function fakeSupabase(updates: Array<Record<string, unknown>>) {
	const chain = { eq: () => chain, then: (ok: (v: unknown) => void) => ok({ error: null }) };
	return { from: () => ({ update: (row: Record<string, unknown>) => (updates.push(row), chain) }) } as never;
}

const space: OwnCloudConnection = {
	userId: "u1",
	host: "hf_space",
	instanceId: "hfspace-u1",
	podId: null,
	gpu: null,
	wakeUrl: ADDRESS,
	secretCiphertext: null,
	idleMinutes: 15,
	enabled: true,
	lastWakeAt: null,
	lastError: null,
};

test("waking a private Space: the visit carries the owner's sign-in, then a sleeping Space is restarted", async () => {
	const calls: Call[] = [];
	const updates: Array<Record<string, unknown>> = [];
	const fetchImpl = fakeFetch([{ status: 200 }, whoami, spaces, { status: 200, body: { stage: "SLEEPING" } }, { status: 200 }], calls);
	const woke = await wakeOwnCloud(fakeSupabase(updates), space, Date.now(), fetchImpl, async () => "hf_tok");
	assert.deepEqual(woke, { woke: true });
	assert.equal(calls[0]?.url, ADDRESS);
	assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, "Bearer hf_tok");
	assert.ok(calls.some((c) => c.url.endsWith("/restart")));
	assert.equal(updates[0]?.last_error, null);
});

test("a private Space with no sign-in says how to wake it; the sign-in never goes to another address", async () => {
	const updates: Array<Record<string, unknown>> = [];
	const woke = await wakeOwnCloud(fakeSupabase(updates), space, Date.now(), fakeFetch([{ status: 404 }], []), async () => null);
	assert.equal(woke.woke, false);
	assert.match(String(woke.error), /private.*Hugging Face sign-in/);
	assert.match(String(updates[0]?.last_error), /private/);
	const calls: Call[] = [];
	let asked = false;
	await wakeOwnCloud(fakeSupabase([]), { ...space, wakeUrl: "https://example.com/wake" }, Date.now(), fakeFetch([{ status: 200 }], calls), async () => {
		asked = true;
		return "hf_tok";
	});
	assert.equal(asked, false, "no sign-in is looked up for an address that is not a Space's");
	assert.equal(calls[0]?.init?.headers, undefined);
});

test("a Space the sign-in cannot see says so, instead of waiting in silence (2026-12-22 live test)", async () => {
	const updates: Array<Record<string, unknown>> = [];
	// A sign-in with contribute-repos only: the account's Space list leaves out a private Space it did not make.
	const fetchImpl = fakeFetch([{ status: 404 }, whoami, { status: 200, body: [] }], []);
	const woke = await wakeOwnCloud(fakeSupabase(updates), space, Date.now(), fetchImpl, async () => "hf_tok");
	assert.equal(woke.woke, false);
	assert.match(String(woke.error), /can't see this Space/);
	assert.match(String(updates[0]?.last_error), /Let Action Editor wake my private Space/);
});

test("wake access is asked for on request and kept by later sign-ins", () => {
	const usual = [...HF_BASE_SCOPES, HF_SPACE_SCOPE];
	assert.deepEqual(hfSignInScopes(null), usual);
	assert.deepEqual(hfSignInScopes(usual), usual, "an ordinary sign-in again asks for nothing more");
	const wake = hfSignInScopes(usual, true);
	assert.ok(hfMayWakeAnySpace(wake));
	assert.deepEqual(hfSignInScopes(wake), wake, "a sign-in again keeps wake access");
	assert.equal(hfMayWakeAnySpace(["read-repos"]), false, "reading alone cannot restart a Space");
});

test("a refused restart carries Hugging Face's own answer into the reason (2026-12-22 live test)", async () => {
	const answers: string[] = [];
	const refused = fakeFetch([whoami, spaces, { status: 200, body: { stage: "SLEEPING" } }, { status: 403, body: { error: "Insufficient scope" } }], []);
	assert.equal(await wakeSleepingSpace("hf_tok", ADDRESS, refused, (a) => answers.push(a)), "refused");
	assert.deepEqual(answers, ["403: Insufficient scope"]);
	const updates: Array<Record<string, unknown>> = [];
	const fetchImpl = fakeFetch([{ status: 404 }, whoami, spaces, { status: 200, body: { stage: "SLEEPING" } }, { status: 403, body: { error: "Insufficient scope" } }], []);
	const woke = await wakeOwnCloud(fakeSupabase(updates), space, Date.now(), fetchImpl, async () => "hf_tok");
	assert.match(String(woke.error), /it answered 403: Insufficient scope/);
	assert.match(String(updates[0]?.last_error), /Let Action Editor wake my private Space/);
});

test("wake access asks for manage-repos too, and a sign-in with part of it asks for all of it again", () => {
	const usual = [...HF_BASE_SCOPES, HF_SPACE_SCOPE];
	const before = [...usual, "read-repos", "write-repos"];
	assert.equal(hfMayWakeAnySpace(before), false, "without manage-repos a sleeping Space was not restarted");
	assert.ok(hfSignInScopes(before).includes("manage-repos"));
});

// ─── Calling a private Space ────────────────────────────────────────────────

test("a private Space is called with a short pass from the Hub, not with the sign-in", async () => {
	const calls: Call[] = [];
	const pass = await spacePass("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 200, body: { token: "aaa.bbb-1_2.ccc" } }], calls));
	assert.equal(pass, "aaa.bbb-1_2.ccc");
	assert.equal(calls[2]?.url, "https://huggingface.co/api/spaces/film-club/video-worker-two/jwt?expires_in=900");
	assert.equal((calls[2]?.init?.headers as Record<string, string>).authorization, "Bearer hf_tok");
	assert.ok(calls.every((c) => c.url.startsWith("https://huggingface.co/")), "the sign-in goes to Hugging Face only");
});

test("no pass when the sign-in cannot see the Space, is refused, or gets something that is not a pass", async () => {
	assert.equal(await spacePass("hf_tok", ADDRESS, fakeFetch([whoami, { status: 200, body: [] }], [])), null);
	assert.equal(await spacePass("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 403 }], [])), null);
	// It goes into a header: nothing with a line break or a second cookie in it.
	for (const token of ["a; other=1", "a\r\nX: y", "", 5]) {
		assert.equal(await spacePass("hf_tok", ADDRESS, fakeFetch([whoami, spaces, { status: 200, body: { token } }], [])), null, String(token));
	}
});

test("a RunPod machine is made with the key saved in Settings → Keys, or the one its predecessor was made with", () => {
	const route = readFileSync(new URL("../app/api/user/own-cloud/route.ts", import.meta.url), "utf8");
	assert.match(route, /getComputeSecrets\(supabase, userId, "runpod"\)/);
	assert.match(route, /ownCloudSecretOf\(existing\)/);
	assert.doesNotMatch(route, /body\.apiKey/, "no key is posted to this route any more");
});
