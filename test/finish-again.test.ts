/**
 * The write that ends a job is sent again while the site does not answer (patchUntilAnswered in
 * workers/ai-image-video/src/wake-cadence.mjs, finishJob in mcp-relay-client.ts). A finish whose files were
 * kept and whose row could not be written therefore comes a second time, and it needs the staged files again:
 * they go only once the row is written, or once it says that nobody waits for this finish.
 *
 * The routes run as they are, over a database held in memory (helpers/route-call.ts), our own storage, where a
 * machine stages its files, and a bucket of the install's that holds My Files.
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BOX_PAGE_COOKIE, signBoxPageNote } from "../lib/auth/box-session";
import { workflowMachineArgs, workflowPoolId, workflowSaveArgs, WORKFLOW_HOUSE } from "../lib/fleet/workflow-stamp";
import { SESSION_COOKIE, signSessionCookie } from "../lib/ghl/sso";
import { encryptStoredCredentials, storageCredentialsAad } from "../lib/storage/connections";
import { isOwnFolderFileUrl } from "../lib/storage/models";
import { isUnansweredPatch } from "../workers/ai-image-video/src/wake-cadence.mjs";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_APP_URL = "https://app.test";
process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "finish-again-test-secret";
process.env.GHL_WORKFLOW_ACTION_SECRET = "finish-again-action-secret";
process.env.WORKER_TOKEN_SECRET = "finish-again-worker-secret";
process.env.ACCOUNT_STORES = "s3";
process.env.ACCOUNT_S3_BUCKET = "my-files-test";
process.env.ACCOUNT_S3_ACCESS_KEY_ID = "test-key-id";
process.env.ACCOUNT_S3_SECRET_ACCESS_KEY = "test-secret";
process.env.ACCOUNT_S3_PUBLIC_URL = "https://my-files.test";

const BOB = "22222222-2222-4222-8222-222222222222";
const JOB = "11111111-1111-4111-8111-111111111111";
const at = new Date(Date.now() - 5_000).toISOString();

// Work a route leaves running after its reply (src/web/http.ts `after`): over before a test looks.
const afterReply: Array<Promise<unknown>> = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] = { get: () => ({ waitUntil: (work: Promise<unknown>) => afterReply.push(work) }) };

/** Bob keeps his files in an S3 folder of his own, the one place besides Hugging Face that takes a 3D model. */
const OWN_FOLDER = "44444444-4444-4444-8444-444444444444";
const ownFolder = (): Record<string, DbRow[]> => ({
	users: [{ id: BOB, output_destination: { v: 1, provider: "s3", connectionId: OWN_FOLDER, location: { bucket: "bobs-media", prefix: "", region: "eu-west-1" }, label: "s3://bobs-media/", keepCopy: false } }],
	storage_connections: [{
		id: OWN_FOLDER, user_id: BOB, provider: "s3", account_id: "111122223333", display_name: "Bob's S3", method: "keys", scopes: null, status: "ok", last_error: null, created_at: at,
		credentials_ciphertext: encryptStoredCredentials(
			{ v: 1, kind: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" } as never,
			storageCredentialsAad(BOB, "s3", "111122223333"),
		),
	}],
});

/**
 * One job a machine has finished, with its files staged under `names`. `unwritten`: how many writes that end the job
 * fail. `read`, `write`: what is waited for before a staged file is read, and before such a write.
 */
function world(
	over: DbRow,
	names: string[],
	unwritten: number,
	ended?: () => void,
	{ rows = {}, read, write }: { rows?: Record<string, DbRow[]>; read?: () => Promise<void>; write?: () => Promise<void> } = {},
) {
	const row: DbRow = {
		id: JOB, user_id: BOB, status: "running", attempts: 0, claimed_by: null, progress: null, result: null, error: null,
		created_at: at, updated_at: at, started_at: at, ...over,
	};
	const machine = String(row.instance_id);
	restDatabase({
		mcp_jobs: [row],
		users: [{ id: BOB }],
		worker_instances: [{ instance_id: machine, provider: "clore", enabled: true, status: "ready", dedicated_user_id: null, control_token: "its-token" }],
		...rows,
	});
	const database = globalThis.fetch;
	const staged = new Set(names.map((name) => `fleet/${BOB}/${name}`));
	const kept = new Set<string>();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = (init?.method ?? "GET").toUpperCase();
		const json = (answer: unknown, status = 200) => Response.json(answer, { status });
		if (/^(my-files-test|bobs-media)\.s3\./.test(url.host)) {
			if (method === "PUT") kept.add(url.pathname);
			return new Response(null, { status: method === "PUT" || kept.has(url.pathname) ? 200 : 404 });
		}
		if (url.pathname.startsWith("/storage/v1/object/")) {
			const path = url.pathname.replace(/^\/storage\/v1\/object\/(public\/)?post-media\/?/, "");
			if (method === "DELETE") return json((JSON.parse(String(init?.body)) as { prefixes: string[] }).prefixes.filter((p) => staged.delete(p)).map((name) => ({ name })));
			await read?.();
			return staged.has(path) ? new Response("the bytes", { headers: { "content-type": "video/mp4" } }) : json({ statusCode: "404", error: "not_found", message: "Object not found" }, 400);
		}
		// The write that ends the job: the row's own, or the one that names the holder's lease.
		const sent = typeof init?.body === "string" ? (JSON.parse(init.body) as DbRow) : {};
		const leased = url.pathname.endsWith("/rpc/finish_mcp_job");
		if (leased || (method === "PATCH" && url.pathname.endsWith("/mcp_jobs") && sent.finished_at)) {
			await write?.();
			if (unwritten-- > 0) return json({ code: "57014", message: "canceling statement due to statement timeout" }, 500);
			ended?.();
			if (!leased) return database(input, init);
			if (row.status !== "running") return json("finished");
			Object.assign(row, { status: sent.p_status, result: sent.p_result, error: sent.p_error });
			return json("ok");
		}
		return database(input, init);
	}) as typeof fetch;
	return { row, staged, kept };
}

const stagedUrl = (name: string) => `${TEST_SUPABASE_URL}/storage/v1/object/public/post-media/fleet/${BOB}/${name}`;

async function machineFinishes(body: DbRow) {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const answer = await callRoute(PATCH, "/api/worker/jobs?instanceId=clore-42", { method: "PATCH", headers: { authorization: "Bearer its-token" }, body: { jobId: JOB, status: "done", ...body } });
	await Promise.all(afterReply.splice(0));
	return answer;
}

for (const [how, lease] of [["by the row's own write", null], ["by the lease it holds", 3]] as const) {
	test(`a clip whose finish is written at the second try is where the job says (${how})`, async (t) => {
		if (lease) process.env.JOB_LEASES = "1";
		t.after(() => delete process.env.JOB_LEASES);
		const held = lease ? { lane: "comfy", lease_owner: "clore-42", lease_epoch: lease, lease_until: new Date(Date.now() + 60_000).toISOString() } : {};
		const finish = { result: { ok: true, url: stagedUrl(`${JOB}.mp4`), durationSec: 5 }, ...(lease ? { leaseEpoch: lease } : {}) };
		for (const unwritten of [0, 1, 2]) {
			const { row, staged, kept } = world({ tool: "editor_animate_scene", instance_id: "clore-42", args: { prompt: "a red kite" }, ...held }, [`${JOB}.mp4`], unwritten);
			for (let n = 0; n < unwritten; n++) {
				const answer = await machineFinishes(finish);
				assert.ok(isUnansweredPatch({ ok: false, status: answer.status }), "the machine sends it again");
				assert.deepEqual([row.status, staged.size], ["running", 1], `the file waits for try ${n + 2}`);
			}
			assert.equal((await machineFinishes(finish)).status, 200);
			const result = row.result as DbRow;
			assert.deepEqual([row.status, result.storageWarning, staged.size], ["done", undefined, 0], `${unwritten} writes failed`);
			const url = new URL(String(result.url));
			assert.deepEqual([url.origin, kept.has(url.pathname)], ["https://my-files.test", true], `${unwritten} writes failed: ${url}`);
		}
	});
}

test("a 3D model whose finish comes again while the first is still being worked on stays where the first kept it", async () => {
	const gate = () => {
		let open!: () => void;
		return { opened: new Promise<void>((done) => (open = done)), open };
	};
	const [secondLooks, firstIsOver] = [gate(), gate()];
	let reads = 0;
	const { row, kept } = world({ tool: "editor_generate_mesh", instance_id: "clore-42", args: { prompt: "a red kite" } }, [`${JOB}.glb`], 0, undefined, {
		rows: ownFolder(),
		// The first ends the job once the second is on its way, and the second reads the staged file once the first has removed it.
		write: () => secondLooks.opened,
		read: async () => {
			if (++reads === 1) return;
			secondLooks.open();
			await firstIsOver.opened;
		},
	});
	const finish = { result: { ok: true, url: stagedUrl(`${JOB}.glb`), glbUrl: stagedUrl(`${JOB}.glb`) } };
	const first = machineFinishes(finish).finally(firstIsOver.open);
	while (reads === 0) await new Promise((later) => setTimeout(later, 5));
	const second = await machineFinishes(finish);
	assert.deepEqual([(await first).status, second.status, second.json.skipped], [200, 200, true]);
	const result = row.result as DbRow;
	assert.deepEqual([row.status, result.ok, result.error], ["done", true, undefined]);
	assert.deepEqual([kept.size, isOwnFolderFileUrl(String(result.url)), result.glbUrl], [1, true, result.url]);
});

test("a job that a page finished gets its file's address when its result is read", async () => {
	const { finalizeGenerateImageResult } = await import("../lib/mcp/persist-generated");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const result = { ok: true, url: stagedUrl(`${JOB}.png`) };
	const { row, kept } = world({ tool: "editor_generate_image", instance_id: "clore-42", args: { prompt: "a red kite" }, status: "done", result }, [`${JOB}.png`], 0);
	await finalizeGenerateImageResult({ supabase: getServiceSupabase(), userId: BOB, tool: "editor_generate_image", args: { prompt: "a red kite" }, result, jobId: JOB });
	const url = new URL(String((row.result as DbRow).url));
	assert.deepEqual([url.origin, kept.has(url.pathname)], ["https://my-files.test", true]);
});

test("the staged file of a job that was cancelled while its files were kept goes too", async () => {
	const { row, staged } = world({ tool: "editor_animate_scene", instance_id: "clore-42", args: { prompt: "a red kite" } }, [`${JOB}.mp4`], 0, () => Object.assign(row, { status: "error", error: "Cancelled by caller" }));
	const answer = await machineFinishes({ result: { ok: true, url: stagedUrl(`${JOB}.mp4`) } });
	assert.deepEqual([answer.json.skipped, row.status, staged.size], [true, "error", 0]);
});

test("a workflow's step whose file cannot be kept says why, also when that is written at the second try", async () => {
	const { PATCH: byMachine } = await import("../app/api/worker/jobs/route");
	const { PATCH: byPage } = await import("../app/api/mcp/jobs/route");
	const machine = `${workflowPoolId("clore", "editor", "company", WORKFLOW_HOUSE)}-ab12`;
	const page = { cookie: `${SESSION_COOKIE}=${signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: 3600 })}; ${BOX_PAGE_COOKIE}=${signBoxPageNote({ userId: BOB, instanceId: machine })}` };
	const stamps = {
		...workflowMachineArgs(machine.slice(0, machine.lastIndexOf("-")), BOB),
		// A location that this site has no connection to.
		...workflowSaveArgs({ target: "highlevel", scope: "location", id: "loc1", location: "loc1" }, BOB),
	};
	const result = { ok: true, url: stagedUrl(`${JOB}.png`), lastFrameUrl: stagedUrl(`${JOB}-last.png`) };
	for (const [who, route, path, headers] of [
		["a machine", byMachine, `/api/worker/jobs?instanceId=${machine}`, { authorization: "Bearer its-token" }],
		["a machine's page", byPage, "/api/mcp/jobs", page],
	] as const) {
		const ends: unknown[] = [];
		for (const unwritten of [0, 1]) {
			const { row, staged } = world({ tool: "editor_generate_image", instance_id: machine, args: { prompt: "a red kite", ...stamps } }, [`${JOB}.png`, `${JOB}-last.png`], unwritten);
			for (let n = 0; n <= unwritten; n++) {
				const answer = await callRoute(route, path, { method: "PATCH", headers: { ...headers }, body: { jobId: JOB, status: "done", result } });
				await Promise.all(afterReply.splice(0));
				assert.deepEqual([answer.status, staged.size], n < unwritten ? [500, 2] : [200, 0], `${who}, try ${n + 1} of ${unwritten + 1}`);
			}
			ends.push([row.status, row.error]);
		}
		assert.deepEqual(ends[1], ends[0], who);
		assert.equal((ends[0] as unknown[])[0], "error", who);
		assert.doesNotMatch(String((ends[0] as unknown[])[1]), /could not be read/, who);
	}
});

test("a finished transcript is saved at the second try, and a job whose transcript could not be saved is not done", async () => {
	for (const refused of [0, 1, 2]) {
		const file: DbRow = { provider: "HighLevel", provider_file_id: "talk", filename: "talk.mp4", transcript_status: "processing", transcript_attempts: 1, created_by: BOB };
		const { row } = world({ tool: "source_transcribe", instance_id: "clore-42", args: { provider: "HighLevel", fileId: "talk", name: "talk.mp4" } }, [], 0, undefined, { rows: { external_media_transcripts: [file] } });
		const database = globalThis.fetch;
		const saved: unknown[] = [];
		let left = refused;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/external_media_transcripts")) {
				if (left-- > 0) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
				saved.push((JSON.parse(String(init.body)) as DbRow).transcript_text);
			}
			return database(input, init);
		}) as typeof fetch;
		const answer = await machineFinishes({ result: { ok: true, transcript: { text: "Good morning", words: [{ text: "Good", start: 0, end: 0.4 }, { text: "morning", start: 0.4, end: 1 }], language: "en" } } });
		assert.equal(answer.status, 200);
		const lost = refused === 2;
		assert.deepEqual([row.status, saved, file.transcript_status], lost ? ["error", [], "failed"] : ["done", ["Good morning"], "processing"], `${refused} writes failed`);
		if (lost) assert.match(String(row.error), /^The transcript could not be saved: canceling statement/);
		else assert.equal((row.result as DbRow).ok, true);
	}
});
