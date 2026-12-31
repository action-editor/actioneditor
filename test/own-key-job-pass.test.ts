import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { jobPassAnswers, mintOwnKeyJobPass, ownKeyGrantForJob, verifyOwnKeyJobPass } from "../lib/llm/own-keys/job-pass";
import { workflowKeyArgs } from "../lib/llm/own-keys/job-tools";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

// The secret is read when a pass is made or checked.
process.env.WORKER_TOKEN_SECRET = "test-secret-for-own-key-job-pass";

const job = { userId: "u1", jobId: "j1", instanceId: "salad-abc" };
const row = { id: "j1", user_id: "u1", tool: "clip_generate_ideas", status: "running", instance_id: "salad-abc" };

test("a pass names one job, its owner and the machine, and ends", () => {
	const pass = mintOwnKeyJobPass({ ...job, now: 1_000, ttlMs: 60_000 });
	assert.deepEqual(verifyOwnKeyJobPass(pass, 2_000), { purpose: "own-key-job", ...job, exp: 61_000 });
	assert.equal(verifyOwnKeyJobPass(pass, 61_001), null, "expired");
	const [body, sig] = pass.split(".");
	const forged = Buffer.from(JSON.stringify({ purpose: "own-key-job", ...job, userId: "u2", exp: 61_000 })).toString("base64url");
	assert.equal(verifyOwnKeyJobPass(`${forged}.${sig}`, 2_000), null, "another account");
	assert.equal(verifyOwnKeyJobPass(`${body}.${sig}x`, 2_000), null);
	assert.equal(verifyOwnKeyJobPass(`${body}.${sig}.x`, 2_000), null);
	assert.equal(verifyOwnKeyJobPass(null), null);
	// Another purpose's token signed with the same secret is not a pass.
	const other = Buffer.from(JSON.stringify({ purpose: "worker-artifact", ...job, exp: 61_000 })).toString("base64url");
	const otherSig = createHmac("sha256", process.env.WORKER_TOKEN_SECRET as string).update(other).digest("base64url");
	assert.equal(verifyOwnKeyJobPass(`${other}.${otherSig}`, 2_000), null);
});

test("the job row decides: running, same owner, same machine, a tool a key answers", () => {
	const claims = { purpose: "own-key-job" as const, ...job, exp: Date.now() + 1000 };
	assert.deepEqual(jobPassAnswers(claims, row), { ok: true, userId: "u1", use: "clipping" });
	assert.deepEqual(jobPassAnswers(claims, { ...row, tool: "generate_social_meta" }), { ok: true, userId: "u1", use: "contentWriting" });
	assert.equal(jobPassAnswers(claims, null).ok, false);
	assert.equal(jobPassAnswers(claims, { ...row, status: "done" }).ok, false);
	assert.equal(jobPassAnswers(claims, { ...row, user_id: "u2" }).ok, false);
	assert.equal(jobPassAnswers(claims, { ...row, instance_id: "salad-other" }).ok, false);
	assert.equal(jobPassAnswers(claims, { ...row, tool: "editor_export_video" }).ok, false);
});

test("the forwarding route takes the account and the use from the row, never the body", () => {
	const route = readFileSync("app/api/llm/own-key/job-complete/route.ts", "utf8");
	assert.match(route, /verifyOwnKeyJobPass\(/);
	assert.match(route, /jobPassAnswers\(claims, row/);
	assert.match(route, /\{ \.\.\.raw, use: check\.use \}/);
	assert.match(route, /completeForUser\(db, check\.userId, check\.use, question, request\.signal\)/);
	assert.doesNotMatch(route, /readSessionCookie|ownKeyRouteUser/);
	assert.match(readFileSync("src/routes/api/llm/own-key/job-complete/index.ts", "utf8"), /\["POST"\]/);
});

test("on a page, a job's key answers its kind of work only while the job runs", async () => {
	const { jobKeyFor, parseJobKey, withJobKey, _resetJobKeysForTests } = await import("../lib/llm/own-keys/job-key");
	_resetJobKeysForTests();
	const claim = { pass: "p1", use: "clipping", provider: "anthropic", model: "claude-x" };
	assert.deepEqual(parseJobKey(claim), claim);
	assert.equal(parseJobKey({ ...claim, use: "director" }), null, "the Director never takes a job key");
	assert.equal(parseJobKey({ ...claim, provider: "other" }), null);
	assert.equal(parseJobKey(null), null);
	assert.equal(jobKeyFor("clipping"), null);
	const seen = await withJobKey(claim, async () => jobKeyFor("clipping"));
	assert.deepEqual(seen, { pass: "p1", provider: "anthropic", model: "claude-x" });
	assert.equal(jobKeyFor("clipping"), null, "gone when the job ends");
	await assert.rejects(withJobKey(claim, async () => {
		throw new Error("boom");
	}));
	assert.equal(jobKeyFor("clipping"), null, "gone when the job fails");
	assert.equal(await withJobKey(null, async () => jobKeyFor("clipping")), null, "a job with no key changes nothing");
});

test("the pass reaches a box page with its claim, and its prompts go through the forwarding route", () => {
	// Only a box page that names its machine; the grant (shared with the box's pending reply) mints it for that machine.
	const jobs = readFileSync("app/api/mcp/jobs/route.ts", "utf8");
	assert.match(jobs, /if \(!opts\.worker\) return null;\s*const \{ ownKeyGrantForJob \} = await import\("@\/lib\/llm\/own-keys\/job-pass"\);\s*return ownKeyGrantForJob\(supabase, opts\);/);
	const grant = readFileSync("lib/llm/own-keys/job-pass.ts", "utf8");
	assert.match(grant, /if \(!opts\.instanceId \|\| !opts\.jobId \|\| typeof opts\.tool !== "string"\) return null;/);
	assert.match(grant, /mintOwnKeyJobPass\(\{ userId: opts\.userId, jobId: opts\.jobId, instanceId: opts\.instanceId \}\)/);
	const relay = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
	assert.equal((relay.match(/withJobKeyRoute\(ownKey, \(\) => handler\(/g) ?? []).length, 2);
	const here = readFileSync("lib/llm/own-keys/here.ts", "utf8");
	assert.match(here, /const job = jobAnswer\(use\);\n\tif \(job\) return job;\n\tif \(!ownKeyAllowedHere\(\)\) return null;/);
	assert.match(here, /return completeViaJobKey\(key, request, signal\);/);
	const route = readFileSync("lib/browser-ai/own-key-route.ts", "utf8");
	assert.match(route, /return ownKeyAllowedHere\(\) \|\| \(isOwnKeyUse\(scope\) && jobKeyFor\(scope\) !== null\);/);
	// A box page still never uses an account's or a device's key directly.
	assert.match(route, /\(!ownKeyAllowedHere\(\) && route\.choice\.place !== "job"\)/);
	assert.match(readFileSync("lib/llm/own-keys/job-key.ts", "utf8"), /fetch\("\/api\/llm\/own-key\/job-complete"/);
});

test("a HighLevel workflow's job runs on a box page only through its key's pass, and fails without one", async () => {
	const { parseJobKey, workflowJobWithoutKey } = await import("../lib/llm/own-keys/job-key");
	const { workflowKeyArgs } = await import("../lib/llm/own-keys/job-tools");
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	const stamp = workflowKeyArgs({ scope: "company", id: "co1", provider: "anthropic" }, "u1");
	assert.ok(stamp);
	const grant = { pass: "p", use: "contentWriting", provider: "anthropic", model: "m", workflow: true };
	assert.equal(parseJobKey(grant)?.workflow, true, "the flag reaches the page");
	assert.equal(workflowJobWithoutKey(stamp, grant), null);
	assert.match(String(workflowJobWithoutKey(stamp, null)), /HighLevel workflow could not be used/);
	// A person's own-key pass does not stand in for the workflow's key.
	assert.match(String(workflowJobWithoutKey(stamp, { ...grant, workflow: undefined })), /HighLevel workflow/);
	// A job no workflow queued runs as before, with or without a pass.
	assert.equal(workflowJobWithoutKey({ fileId: "f" }, null), null);

	const read = (path: string) => readFileSync(path, "utf8");
	// The grant reads whose key from the row's signed stamp, and marks it a workflow's.
	const pass = read("lib/llm/own-keys/job-pass.ts");
	assert.match(pass, /const ref = workflowKeyRef\(args, opts\.userId\);\s*if \(!ref\) return null;/);
	assert.match(pass, /return \{ pass, use, provider, model, workflow: true, \.\.\.\(isHouseKeyRef\(ref\) \? \{ house: true as const \} : \{\}\) \};/);
	// The forwarding route answers through the scope's key, from the row, never the bearer.
	const route = read("app/api/llm/own-key/job-complete/route.ts");
	assert.match(route, /\.select\("id, user_id, tool, status, instance_id, args"\)/);
	assert.match(route, /answer = await completeWithWorkflowKey\(db, ref, question, request\.signal, \{ job: workflowJobForUse\(check\.use\), jobId: claims\.jobId \}\);/);
	// Both page runners refuse a workflow's job that came without its key's pass.
	for (const file of ["app/(embeds)/worker/worker-bridge.ts", "packages/actioneditor-editor/services/mcp-relay-client.ts"]) {
		assert.match(read(file), /const keyless = workflowJobWithoutKey\([^)]*\);\s*if \(keyless\) throw new Error\(keyless\);/, file);
	}
	// A key that stops answering fails the step with the HighLevel wording, never a fallback.
	assert.match(read("lib/browser-ai/own-key-route.ts"), /if \(choice\.workflow\) return new OwnKeyError\(workflowKeyNote\(err\.code, choice\.house \? null : provider\), err\.code, err\.status\);/);
	// Nobody is at a computer: a file without a transcript fails the step on the page too.
	assert.match(read("packages/actioneditor-editor/services/clip-ideas-browser-run.ts"), /const workflow = hasWorkflowKeyArg\(args\) \|\| hasWorkflowMachineArg\(args\);\s*if \(gate === "missing" && workflow\) \{\s*throw new Error\("This file has no completed transcript yet/);
});

test("a HighLevel workflow's job: every prompt goes to its key, and a failed key fails the job", async () => {
	const { withJobKey, workflowKeyFailed, _resetJobKeysForTests } = await import("../lib/llm/own-keys/job-key");
	const { completeForTask, withJobKeyRoute, ownKeyRouteActive, _resetOwnKeyRoutesForTests } = await import("../lib/browser-ai/own-key-route");
	const { isWorkflowKeyLimitNote } = await import("../lib/llm/own-keys/job-tools");
	_resetJobKeysForTests();
	_resetOwnKeyRoutesForTests();
	const realFetch = globalThis.fetch;
	const sent: Array<{ url: string; pass: string }> = [];
	let reply: () => Response = () => Response.json({ text: "from the key" });
	globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
		sent.push({ url: String(url), pass: String(init?.headers?.Authorization ?? "") });
		return reply();
	}) as typeof fetch;
	let deviceAsked = 0;
	const device = async () => {
		deviceAsked++;
		return "from the machine";
	};
	try {
		const workflow = { pass: "wp", use: "clipping", provider: "anthropic", model: "claude-x", workflow: true };
		const own = { pass: "op", use: "clipping", provider: "openai", model: "gpt-x" };

		// No lease is open (a clip-ideas run labels cards and types links outside its detection
		// lease): the workflow's prompt still goes to the key, and the machine's model is not asked.
		const out = await withJobKey(workflow, () => completeForTask("clipping", device, "label these"));
		assert.equal(out, "from the key");
		assert.equal(deviceAsked, 0);
		assert.deepEqual(sent, [{ url: "/api/llm/own-key/job-complete", pass: "Bearer wp" }]);
		assert.equal(ownKeyRouteActive("clipping"), false, "the route was opened for that one prompt");

		// A person's own job with a pass and no lease open asks what it asked before.
		assert.equal(await withJobKey(own, () => completeForTask("clipping", device, "p")), "from the machine");
		assert.equal(deviceAsked, 1);
		// No job at all: the device, as ever.
		assert.equal(await completeForTask("clipping", device, "p"), "from the machine");
		assert.equal(deviceAsked, 2);

		// The page runners hold the key's route for the whole job, so prompts between leases go to the key.
		sent.length = 0;
		const held = await withJobKeyRoute(own, async () => {
			assert.equal(ownKeyRouteActive("clipping"), true);
			return completeForTask("clipping", device, "p");
		});
		assert.equal(held, "from the key");
		assert.equal(sent[0]?.pass, "Bearer op");
		assert.equal(deviceAsked, 2);
		assert.equal(ownKeyRouteActive("clipping"), false, "closed when the job ends");
		assert.equal(await withJobKeyRoute(null, async () => ownKeyRouteActive("clipping")), false, "a job with no key opens nothing");

		// The key is rate limited on one prompt and the work goes on with a stand-in: the job still
		// fails, with the line the HighLevel step reports, and later prompts are not sent.
		reply = () => Response.json({ error: "429 from the provider", code: "rate_limited" }, { status: 429 });
		sent.length = 0;
		let during: unknown = null;
		const failing = withJobKeyRoute(workflow, async () => {
			const first = await completeForTask("clipping", device, "chunk 1").catch(() => "ideas cut at pauses");
			during = workflowKeyFailed("clipping");
			await completeForTask("clipping", device, "chunk 2").catch(() => "");
			return { ideas: [first] };
		});
		await assert.rejects(failing, (err: Error & { code?: string }) => {
			assert.equal(err.message, "The Claude key connected for HighLevel workflows reached its limit.");
			assert.equal(err.code, "rate_limited");
			assert.ok(isWorkflowKeyLimitNote(err.message), "the paused step reads it as Limit reached");
			return true;
		});
		assert.ok(during, "code that would save a stand-in can see the failure and stop");
		assert.equal(sent.length, 1, "the second prompt was not sent");
		assert.equal(deviceAsked, 2, "and no model on the machine answered");
		assert.equal(workflowKeyFailed("clipping"), null, "nothing is left after the job");
		assert.equal(isWorkflowKeyLimitNote("The Claude key connected for HighLevel workflows did not answer."), false);
		assert.equal(isWorkflowKeyLimitNote(null), false);

		// The same failure on a person's own job leaves today's fallback alone: the job goes on.
		const kept = await withJobKeyRoute(own, async () => completeForTask("clipping", device, "p").catch(() => "ideas cut at pauses"));
		assert.equal(kept, "ideas cut at pauses");
	} finally {
		globalThis.fetch = realFetch;
		_resetJobKeysForTests();
		_resetOwnKeyRoutesForTests();
	}

	const read = (path: string) => readFileSync(path, "utf8");
	// Captions and clip ideas stop before saving stock copy or pause-cut ideas for a workflow.
	assert.match(read("lib/social/meta-llm.ts"), /const writerFailed = workflowWriterFailed\("contentWriting"\);\s*if \(writerFailed\) throw writerFailed;\s*console\.error\(`\[SocialMetaLLM\] Failed to generate \$\{platform\}:`, err\);\s*platforms\.push\(getDefaultPlatformMeta\(platform\)\);/);
	assert.match(read("lib/clip/ideas-run.ts"), /stopOnWorkflowWriterFailure\(tagged\);\s*await port\.saveAnalysis\(/);
	// A rate-limited key resumes the paused step on Limit reached.
	assert.match(read("integrations/highlevel-workflows/resume.ts"), /isWorkflowKeyLimitNote\(job\.error\) \? "limit_reached" : "failed"/);
});

/** A paid run's stamp: this site's own key, and the run that counts what the key is asked. */
const paidStamp = () => {
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	return workflowKeyArgs({ scope: "company", id: "house", provider: "anthropic", charge: "c-1" }, "u1") as Record<string, unknown>;
};
/** This site's own machines for paid runs, and others that may hold a job of the same person's. */
const PAID_MACHINES = ["wf-clore-c-house-editor-ab12", "wf-hfspace-c-house"];
const OTHER_MACHINES = ["clore-42", "salad-abc", "wf-clore-c-co1-editor-ab12", "wf-hfspace-l-house", "wf-hfspace-c-household"];

test("this site's own key is granted, for a paid run, only to its own machines, and says whose key it is", async () => {
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const { seal } = await import("../lib/credentials/seal");
	const connected = (id: string, provider = "anthropic") => ({
		company_id: id, location_id: null, key_id: "", provider, status: "ok", set_by: null, details: { model: `${id}-model` },
		secret_sealed: seal("ghl-workflow-backends", `company:${id}:${provider}`, "a-key"),
	});
	const { client: db, tables } = fakeTables({ ghl_workflow_backends: [connected("house"), connected("co1")] });
	const grant = (args: Record<string, unknown> | null, instanceId: string) => ownKeyGrantForJob(db, { userId: "u1", jobId: "j1", tool: "generate_social_meta", instanceId, args });
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const paid = paidStamp();
	for (const machine of PAID_MACHINES) {
		const { pass, ...key } = (await grant(paid, machine)) ?? { pass: "" };
		assert.deepEqual(key, { use: "contentWriting", provider: "anthropic", model: "house-model", workflow: true, house: true }, machine);
		assert.equal(verifyOwnKeyJobPass(pass)?.instanceId, machine);
	}
	for (const machine of OTHER_MACHINES) assert.equal(await grant(paid, machine), null, machine);
	// An agency's key is granted as before, and is not said to be this site's.
	const { pass: _pass, ...theirs } = (await grant(workflowKeyArgs({ scope: "company", id: "co1", provider: "anthropic" }, "u1"), "wf-clore-c-co1-editor-ab12")) ?? { pass: "" };
	assert.deepEqual(theirs, { use: "contentWriting", provider: "anthropic", model: "co1-model", workflow: true });
	// With several accounts of this site's own, the first in the owner's order, whichever the stamp was made for.
	tables.ghl_workflow_backends.push(connected("house", "gemini"));
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaidAccounts: { order: ["gemini", "anthropic"] } });
	assert.equal((await grant(paid, PAID_MACHINES[0]))?.provider, "gemini");
});

test("the forwarding route refuses this site's own key to any other machine that holds the job", async () => {
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service-role" });
	const { POST } = await import("../app/api/llm/own-key/job-complete/route");
	const realFetch = globalThis.fetch;
	const ask = async (instanceId: string) => {
		const asked = restDatabase({ mcp_jobs: [{ id: "j1", user_id: "u1", tool: "generate_social_meta", status: "running", instance_id: instanceId, args: paidStamp() }] });
		const pass = mintOwnKeyJobPass({ userId: "u1", jobId: "j1", instanceId });
		const { status, json } = await callRoute(POST, "/api/llm/own-key/job-complete", { method: "POST", headers: { authorization: `Bearer ${pass}` }, body: { prompt: "Write a caption." } });
		return { status, code: json.code, read: [...new Set(asked.map((a) => a.url.pathname.split("/").pop()))] };
	};
	try {
		for (const machine of OTHER_MACHINES) assert.deepEqual(await ask(machine), { status: 403, code: "invalid", read: ["mcp_jobs"] }, machine);
		// On its own machine the key is looked for. This database has none.
		for (const machine of PAID_MACHINES) assert.equal((await ask(machine)).code, "no_key", machine);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a workflow's step that its machine's own model writes is never answered by the key of the person whose account it is in", async () => {
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service-role", GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests" });
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const { workflowMachineArgs } = await import("../lib/fleet/workflow-stamp");
	const { splitOwnKeyJobs } = await import("../lib/llm/own-keys/job-gate");
	const { POST } = await import("../app/api/llm/own-key/job-complete/route");
	const [machine] = PAID_MACHINES.slice(-1);
	const person = { user_llm_key_uses: [{ user_id: "u1", uses: { clipping: { provider: "anthropic", model: "m" }, contentWriting: { provider: "anthropic", model: "m" } } }], user_llm_keys: [{ user_id: "u1", provider: "anthropic", status: "ok" }] };
	const db = fakeTables(person).client;
	const step = { ...workflowMachineArgs(machine, "u1"), __ownMachineLanguage: true };
	for (const tool of ["generate_social_meta", "clip_generate_ideas"]) {
		const grant = (args: Record<string, unknown>) => ownKeyGrantForJob(db, { userId: "u1", jobId: "j1", tool, instanceId: machine, args });
		assert.deepEqual([(await grant({}))?.provider, await grant(step)], ["anthropic", null], tool);
		const [theirs, workflows] = [{ userId: "u1", tool, args: {} }, { userId: "u1", tool, args: step }];
		const { offered, keyed } = await splitOwnKeyJobs([theirs, workflows], db);
		assert.deepEqual([offered, [...keyed]], [[theirs, workflows], [theirs]], `${tool} is still handed over`);
	}
	// Nor through the route, with a pass that was made for the job all the same.
	const realFetch = globalThis.fetch;
	try {
		const asked = restDatabase({ ...person, mcp_jobs: [{ id: "j1", user_id: "u1", tool: "generate_social_meta", status: "running", instance_id: machine, args: step }] });
		const pass = mintOwnKeyJobPass({ userId: "u1", jobId: "j1", instanceId: machine });
		const { status, json } = await callRoute(POST, "/api/llm/own-key/job-complete", { method: "POST", headers: { authorization: `Bearer ${pass}` }, body: { prompt: "Write a caption." } });
		assert.deepEqual([status, json.code], [403, "invalid"]);
		assert.match(String(json.error), /written by the machine it runs on/);
		assert.deepEqual([...new Set(asked.map((a) => a.url.pathname.split("/").pop()))], ["mcp_jobs"], "no key is read");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a paid run's writing that fails names no key to check, and says nothing was charged", async () => {
	const { parseJobKey, withJobKey, workflowJobWithoutKey, _resetJobKeysForTests } = await import("../lib/llm/own-keys/job-key");
	const { completeForTask, withJobKeyRoute, _resetOwnKeyRoutesForTests } = await import("../lib/browser-ai/own-key-route");
	const { ownKeyHere } = await import("../lib/llm/own-keys/here");
	const { isWorkflowKeyLimitNote } = await import("../lib/llm/own-keys/job-tools");
	const grant = { pass: "wp", use: "contentWriting", provider: "anthropic", model: "m", workflow: true, house: true };
	assert.deepEqual(parseJobKey(grant), grant);
	assert.equal(workflowJobWithoutKey(paidStamp(), grant), null);
	assert.equal(workflowJobWithoutKey(paidStamp(), null), "Action Editor's AI could not be used. Nothing was charged.");
	// A stamp that cannot be read is not taken for a paid run's.
	for (const odd of ["typed", null, 7, [], { scope: "company" }, { scope: "company", id: 5 }]) {
		assert.match(String(workflowJobWithoutKey({ __workflowKey: odd }, null)), /AI key connected for this HighLevel workflow could not be used/, JSON.stringify(odd));
	}

	// On a site with a name of its own the page says that name, and the step that waits reads its line too.
	const { setPublicSite, publicSite } = await import("../lib/site/public-site");
	const { workflowKeyNote } = await import("../lib/llm/own-keys/job-tools");
	const product = publicSite();
	setPublicSite({ ...product, name: "Example Video" });
	try {
		assert.equal(workflowJobWithoutKey(paidStamp(), null), "Example Video's AI could not be used. Nothing was charged.");
		assert.match(String(workflowJobWithoutKey({ __workflowKey: {} }, null)), /Check it in Example Video's HighLevel settings/);
		assert.equal(workflowKeyNote("rate_limited", null), "Example Video's AI reached its limit. Nothing was charged.");
		assert.ok(isWorkflowKeyLimitNote(workflowKeyNote("rate_limited", null)));
		assert.equal(isWorkflowKeyLimitNote(workflowKeyNote("unavailable", null)), false);
	} finally {
		setPublicSite(product);
	}

	const silent = "Action Editor's AI did not answer. Nothing was charged.";
	const limit = "Action Editor's AI reached its limit. Nothing was charged.";
	assert.ok(isWorkflowKeyLimitNote(limit), "the step that waits reads it as Limit reached");
	const realFetch = globalThis.fetch;
	const device = async () => assert.fail("no model on the machine answers a workflow's prompt");
	const prompt = () => completeForTask("contentWriting", device, "p");
	try {
		for (const [status, code, line] of [[429, "rate_limited", limit], [409, "no_key", silent], [409, "key_refused", silent], [403, "invalid", silent], [502, "unavailable", silent]] as const) {
			_resetJobKeysForTests();
			_resetOwnKeyRoutesForTests();
			globalThis.fetch = (async () => Response.json({ error: "The Claude key is wrong", code }, { status })) as typeof fetch;
			const says = (err: Error) => {
				assert.equal(err.message, line, code);
				return true;
			};
			// Under the route the page runners hold for the whole job, on a prompt outside it, and
			// when the work went on after the prompt that failed.
			await assert.rejects(withJobKeyRoute(grant, prompt), says);
			await assert.rejects(withJobKey(grant, prompt), says);
			await assert.rejects(withJobKeyRoute(grant, () => prompt().catch(() => "stock copy")), says);
		}
		const here = await withJobKey(grant, async () => ownKeyHere("contentWriting"));
		assert.deepEqual(here, { provider: "anthropic", model: "m", place: "job", workflow: true, house: true }, "a lease on the job's key knows it too");
	} finally {
		globalThis.fetch = realFetch;
		_resetJobKeysForTests();
		_resetOwnKeyRoutesForTests();
	}
});

test("a saved translate call run from a workflow is answered by the scope's key or not at all", async () => {
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	const { aiModelTools } = await import("../lib/mcp/tools/ai-models");
	const translate = aiModelTools.find((t) => t.name === "translate");
	assert.ok(translate?.handler);
	// A stamp nobody signed here: refused, and nothing is asked of a tab, a machine or a box.
	let touched = 0;
	const supabase = new Proxy({}, { get: () => () => { touched++; throw new Error("the database was reached"); } });
	await assert.rejects(
		translate.handler({ text: "Hello", source: "en", target: "es", __workflowKey: "typed-by-hand" }, { userId: "u1", supabase } as never),
		/AI key connected for this HighLevel workflow could not be used/,
	);
	// On a site with a name of its own the person is sent to its settings, by that name.
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } = await import("../lib/site/settings");
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name: "Example Video" });
	await assert
		.rejects(translate.handler({ text: "Hello", source: "en", target: "es", __workflowKey: "typed-by-hand" }, { userId: "u1", supabase } as never), /Check it in Example Video's HighLevel settings/)
		.finally(() => setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS));
	// A paid translation is the workflow's own step's: a saved call never asks this site's key.
	await assert.rejects(
		translate.handler({ text: "Hello", source: "en", target: "es", ...paidStamp() }, { userId: "u1", supabase } as never),
		(err: Error & { status?: number }) => {
			assert.equal(err.status, 403);
			assert.match(err.message, /^A paid translation is made by the workflow's own Translate text step.*nothing was charged\.$/);
			return true;
		},
	);
	assert.equal(touched, 0);
	const src = readFileSync("lib/mcp/tools/ai-models.ts", "utf8");
	assert.match(src, /const viaWorkflowKey = hasWorkflowKeyArg\(args\) \? await workflowKeyTranslator\(args, ctx\) : null;/);
	assert.match(src, /return await translateWithKey\(ctx\.supabase as never, ref, text, target, source\);/);
	// Only a page knows this site's name by itself.
	assert.match(src, /workflowKeyNote\(known, workflowKeyLabel\(ref\), siteName\(\)\)/);
	assert.match(src, /source !== target && graphics\.length === 0 && !viaWorkflowKey/);
});
