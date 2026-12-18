/**
 * salad-deploy.test.ts — the deploy only counts if the group actually moves.
 *
 * Three commits in a row deployed nothing on 2026-08-09 while every build went
 * green. The reason was not credentials or a wrong field name: patching a Salad
 * container group while a deployment is already in flight returns **200 with the
 * image silently dropped**. The group kept serving `sha-d56baaf`, and the only
 * outward sign was `pending_change` staying true.
 *
 * These tests pin the two things that make the deploy honest — waiting for the
 * group to be quiet before patching, and the shape of the patch itself.
 */

import assert from "node:assert/strict";
import test from "node:test";

const DEPLOY = "../workers/ai-image-video/scripts/deploy-salad.mjs";

async function loadDeploy() {
	return (await import(
		`${DEPLOY}?t=${Math.random()}`
	)) as typeof import("../workers/ai-image-video/scripts/deploy-salad.mjs");
}

test("the patch nests the fields Salad only accepts under container", async () => {
	// Salad returns priority at the top level on read but requires it under
	// `container` on write, so a patch built to mirror the read is dropped.
	const { buildPatch } = await loadDeploy();
	const patch = buildPatch({
		image: "ghcr.io/o/i:sha-abc1234",
		username: "someone",
		password: "token",
	});

	assert.deepEqual(patch, {
		container: {
			image: "ghcr.io/o/i:sha-abc1234",
			priority: "low",
			image_caching: true,
			registry_authentication: {
				basic: { username: "someone", password: "token" },
			},
		},
		replicas: 2,
	});
});

test("no pull token means no credentials block, not an empty one", async () => {
	// An empty basic block is worse than none: Salad rejects the whole patch on a
	// malformed credential, so a public package would stop deploying.
	const { buildPatch } = await loadDeploy();
	const patch = buildPatch({ image: "ghcr.io/o/i:sha-abc1234" });
	assert.equal(patch.container.registry_authentication, undefined);
	assert.equal(patch.container.priority, "low");
	assert.equal(patch.replicas, 2);
});

test("SALAD_REPLICAS override replaces the default of 2", async () => {
	const { buildPatch } = await loadDeploy();
	const patch = buildPatch({ image: "ghcr.io/o/i:sha-abc1234", replicas: 3 });
	assert.equal(patch.replicas, 3);
});

test("a deploy in flight is waited out, not patched over", async () => {
	const { waitForQuiet } = await loadDeploy();
	const states = [
		{ pending_change: true, current_state: { description: "Pulling, 40%" } },
		{ pending_change: true, current_state: { description: "Pulling, 90%" } },
		{ pending_change: false, current_state: { status: "running" } },
	];
	let calls = 0;
	const group = await waitForQuiet({
		pollMs: 1,
		getGroupImpl: async () => states[Math.min(calls++, states.length - 1)],
		log: () => {},
	});

	assert.equal(group.pending_change, false);
	assert.equal(calls, 3, "it must keep polling until the group reports quiet");
});

test("a group that never settles fails the deploy instead of reporting success", async () => {
	// The alternative is the original bug: patch anyway, get a 200, report a deploy
	// that did not happen.
	const { waitForQuiet } = await loadDeploy();
	await assert.rejects(
		waitForQuiet({
			timeoutMs: 5,
			pollMs: 1,
			getGroupImpl: async () => ({
				pending_change: true,
				current_state: { description: "Pulling, 40%" },
			}),
			log: () => {},
		}),
		/still had an update in flight/,
	);
});
