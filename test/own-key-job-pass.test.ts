import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { jobPassAnswers, mintOwnKeyJobPass, verifyOwnKeyJobPass } from "../lib/llm/own-keys/job-pass";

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
	assert.match(pass, /return \{ pass, use, provider: ref\.provider, model, workflow: true \};/);
	// The forwarding route answers through the scope's key, from the row, never the bearer.
	const route = read("app/api/llm/own-key/job-complete/route.ts");
	assert.match(route, /\.select\("id, user_id, tool, status, instance_id, args"\)/);
	assert.match(route, /answer = await completeWithWorkflowKey\(db, ref, question, request\.signal, \{ job: workflowJobForUse\(check\.use\), jobId: claims\.jobId \}\);/);
	// Both page runners refuse a workflow's job that came without its key's pass.
	for (const file of ["app/(embeds)/worker/worker-bridge.ts", "packages/actioneditor-editor/services/mcp-relay-client.ts"]) {
		assert.match(read(file), /const keyless = workflowJobWithoutKey\([^)]*\);\s*if \(keyless\) throw new Error\(keyless\);/, file);
	}
	// A key that stops answering fails the step with the HighLevel wording, never a fallback.
	assert.match(read("lib/browser-ai/own-key-route.ts"), /if \(choice\.workflow\) return new OwnKeyError\(workflowKeyNote\(err\.code, provider\), err\.code, err\.status\);/);
	// Nobody is at a computer: a file without a transcript fails the step on the page too.
	assert.match(read("packages/actioneditor-editor/services/clip-ideas-browser-run.ts"), /if \(gate === "missing" && hasWorkflowKeyArg\(args\)\) \{\s*throw new Error\("This file has no completed transcript yet/);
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
	assert.match(read("lib/social/meta-llm.ts"), /const keyFailed = workflowKeyFailed\("contentWriting"\);\s*if \(keyFailed\) throw keyFailed;\s*console\.error\(`\[SocialMetaLLM\] Failed to generate \$\{platform\}:`, err\);\s*platforms\.push\(getDefaultPlatformMeta\(platform\)\);/);
	assert.match(read("lib/clip/ideas-run.ts"), /stopOnWorkflowKeyFailure\(\);\s*await port\.saveAnalysis\(/);
	// A rate-limited key resumes the paused step on Limit reached.
	assert.match(read("integrations/highlevel-workflows/resume.ts"), /isWorkflowKeyLimitNote\(job\.error\) \? "limit_reached" : "failed"/);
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
	assert.equal(touched, 0);
	const src = readFileSync("lib/mcp/tools/ai-models.ts", "utf8");
	assert.match(src, /const viaWorkflowKey = hasWorkflowKeyArg\(args\) \? await workflowKeyTranslator\(args, ctx\) : null;/);
	assert.match(src, /return await translateWithKey\(ctx\.supabase as never, ref, text, target, source\);/);
	assert.match(src, /source !== target && graphics\.length === 0 && !viaWorkflowKey/);
});
