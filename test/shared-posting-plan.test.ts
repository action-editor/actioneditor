/**
 * Who may post where (lib/posting/shared-posting-plan.ts, lib/ghl/index.ts
 * ghlFetchForPosting, BulkGenerateSection, LocalPostsPanel): guests, Free and
 * paid all generate; posting for them needs their own HighLevel (any plan) or
 * a paid plan's accounts on our shared location. A Free account left with
 * shared-location accounts after a downgrade does not post through them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isCreatePostCall, postingTokenSource } from "../lib/ghl";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { postBodyAccountIds, sharedPostingAllowed } from "../lib/posting/shared-posting-plan";
import { toReviewNote } from "../packages/actioneditor-editor/editor/LocalPostsPanel";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("paid plans post through the shared location; Free does not, even with accounts left from a downgrade", () => {
	const none = new Map<string, number | null | undefined>();
	assert.equal(sharedPostingAllowed({ limit: 3, accountIds: ["a"], ownerLimits: none }), true); // Action Editor
	assert.equal(sharedPostingAllowed({ limit: 20, accountIds: ["a"], ownerLimits: none }), true); // Team
	assert.equal(sharedPostingAllowed({ limit: null, accountIds: ["a"], ownerLimits: none }), true); // older plans: no limit
	assert.equal(sharedPostingAllowed({ limit: 0, accountIds: ["a"], ownerLimits: none }), false); // Free, own account
	assert.equal(sharedPostingAllowed({ limit: 0, accountIds: [], ownerLimits: none }), false);
});

test("Free posts to accounts a paid owner shared, not to ones a Free owner did", () => {
	const shared = new Map<string, number | null | undefined>([
		["paid-owner", 3],
		["free-owner", 0],
		["mine", undefined],
	]);
	assert.equal(sharedPostingAllowed({ limit: 0, accountIds: ["paid-owner"], ownerLimits: shared }), true);
	assert.equal(sharedPostingAllowed({ limit: 0, accountIds: ["free-owner"], ownerLimits: shared }), false);
	// One account of their own in the post is enough to stop it.
	assert.equal(sharedPostingAllowed({ limit: 0, accountIds: ["paid-owner", "mine"], ownerLimits: shared }), false);
});

test("only creating a post is checked: reads, reschedules and cancels are not", () => {
	const loc = SHARED_GHL_LOCATION_ID;
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/posts`, { method: "POST" }), true);
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/posts/`, { method: "post" }), true);
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/posts/abc`, { method: "PUT" }), false);
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/posts/abc`, { method: "DELETE" }), false);
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/posts/list`, { method: "POST" }), false);
	assert.equal(isCreatePostCall(`/social-media-posting/${loc}/accounts`), false);
	assert.deepEqual(postBodyAccountIds(JSON.stringify({ accountIds: ["x", "", 3, "y"] })), ["x", "y"]);
	assert.deepEqual(postBodyAccountIds("not json"), []);
	assert.deepEqual(postBodyAccountIds(undefined), []);
});

test("the shared location's posts go through the plan check; the user's own HighLevel never does", () => {
	assert.equal(postingTokenSource("someone-elses-location"), "user-link");
	const ghl = read("lib/ghl/index.ts");
	const fn = ghl.slice(ghl.indexOf("export async function ghlFetchForPosting"));
	const ownReturn = fn.indexOf('=== "user-link") return ghlFetch(');
	const check = fn.indexOf("checkSharedPosting(");
	assert.ok(ownReturn > 0 && check > ownReturn, "own HighLevel returns before the plan check");
	assert.match(fn, /status: 402/);
	assert.match(read("lib/posting/shared-posting-plan.ts"), /if \(!entitlementsEnforced\(\)\) \{\s*console\.warn\("\[social\] would deny post"/);
});

test("To review says posting needs your own HighLevel or a paid plan", () => {
	const base = { files: false, machine: false, machineAccount: false, desktopBundled: false };
	const guest = toReviewNote({ ...base, guest: true });
	assert.match(guest, /sign up free and connect your own HighLevel, or choose a paid plan/);
	assert.doesNotMatch(guest, /sign up free to have them posted/);
	for (const note of [
		toReviewNote({ ...base, guest: false }),
		toReviewNote({ ...base, guest: true, desktopBundled: true }),
		toReviewNote({ ...base, guest: false, machine: true, machineAccount: true }),
		toReviewNote({ ...base, guest: false, machine: true }),
	]) {
		assert.match(note, /Posting for you needs your own HighLevel \(any plan\) or a paid plan\./);
	}
});

test("a guest's pipeline keeps sizes and template picks in this browser", () => {
	const src = read("packages/actioneditor-editor/editor/BulkGenerateSection.tsx");
	assert.match(src, /const pipelineOnDevice = guest \|\| \(!!pipelineId && isLocalPipelineId\(pipelineId\)\);/);
	// Adding a size: no PATCH, no server adapt.
	const add = src.slice(src.indexOf("const addPipelineSize"), src.indexOf("const submitCustomSize"));
	assert.ok(add.indexOf("if (pipelineOnDevice)") < add.indexOf('fetch("/api/pipeline-configs"'));
	// Picking a template: no PATCH, no fill-missing adapt.
	assert.match(src, /if \(!pipelineId \|\| pipelineOnDevice\) return;\s*const res = await fetch\("\/api\/pipeline-configs"/);
	assert.match(src, /if \(!pipelineId \|\| pipelineOnDevice \|\| isIdeaTemplateGroupId\(groupId\) \|\| !firstOnGroup\)/);
	// Blank at a size: made in this browser (the guest template route does not exist).
	const blank = src.slice(src.indexOf("const createForRatio"), src.indexOf("const adaptToRatio"));
	assert.match(blank, /pipelineOnDevice \|\| templatesApiIsLocal\(ctx\.templatesApiBase\)/);
	assert.match(blank, /writeLocalTemplate\(\{\s*id: newLocalTemplateId\(\),/);
	// Copying a size from another: a local copy at the new size.
	const adapt = src.slice(src.indexOf("const adaptToRatio"), src.indexOf("const setRatioAutoUpdate"));
	assert.ok(adapt.indexOf("if (pipelineOnDevice)") < adapt.indexOf("requestRatioAdapt("));
	// Sizing a blank on this device writes the template back here.
	const patch = src.slice(src.indexOf("const patchEdit"), src.indexOf("const createForRatio"));
	assert.ok(patch.indexOf("isLocalTemplateId(templateId)") < patch.indexOf("fetch("));
});
