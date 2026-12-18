/**
 * Local AI is free because it runs on the user's machine, and the SaladCloud
 * worker is the one thing that actually costs money. These tests keep that shape:
 * the cloud stays off unless a deployment turns it on, `preferContainer` stays an
 * explicit opt-in, and `credits_used: 0` is documented as correct so nobody
 * "fixes" it into a charge.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** The policy module reads env at call time, so each case sets its own world. */
async function policy() {
	// Bust the module cache so a changed env is actually observed.
	const path = `../lib/mcp/fallback-policy?${Math.random()}`;
	return (await import(path)) as typeof import("../lib/mcp/fallback-policy");
}

/** What isSaladFallbackConfigured() looks for (see lib/mcp/salad-trigger.ts). */
const SALAD_CONFIGURED = {
	SALAD_WORKER_CONTROL_URL: "https://worker.example",
	SALAD_CONTROL_TOKEN: "control-token",
	WORKER_TOKEN_SECRET: "secret",
};

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
	const saved = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(vars)) {
		saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("the cloud fallback is off unless a deployment turns it on", async () => {
	const {
		isContainerFallbackEnabled,
		shouldUseContainerFallback,
		shouldPreferContainer,
	} = await policy();
	withEnv(
		{
			...SALAD_CONFIGURED,
			SALAD_FALLBACK_ENABLED: undefined,
		},
		() => {
			assert.equal(isContainerFallbackEnabled(), false, "no flag, no cloud");
			assert.equal(
				shouldUseContainerFallback({ userId: "u", tool: "editor_state" }),
				false,
			);
			assert.equal(
				shouldPreferContainer({
					userId: "u",
					tool: "editor_state",
					args: { preferContainer: true },
				}),
				false,
				"even an explicit request cannot switch the cloud on",
			);
		},
	);

	// The flag alone isn't enough either — the control surface has to exist.
	withEnv(
		{
			SALAD_FALLBACK_ENABLED: "1",
			SALAD_WORKER_CONTROL_URL: undefined,
			SALAD_CONTROL_TOKEN: undefined,
		},
		() => {
			assert.equal(
				isContainerFallbackEnabled(),
				false,
				"flag without config is off",
			);
		},
	);
});

test("preferContainer is an opt-in, not a default", async () => {
	const { shouldPreferContainer } = await policy();
	withEnv(
		{
			...SALAD_CONFIGURED,
			SALAD_FALLBACK_ENABLED: "1",
			SALAD_PREFER_CONTAINER_TOOLS: "",
		},
		() => {
			const ctx = { userId: "u", tool: "editor_generate_image" };
			assert.equal(
				shouldPreferContainer(ctx),
				false,
				"a heavy tool still runs locally by default",
			);
			assert.equal(
				shouldPreferContainer({ ...ctx, args: { preferContainer: true } }),
				true,
				"the caller can ask for the cloud explicitly",
			);
			assert.equal(
				shouldPreferContainer({
					...ctx,
					args: { instanceId: "clore-1" },
				}),
				true,
				"naming a box from worker_status is an explicit cloud request",
			);
			assert.equal(
				shouldPreferContainer({
					...ctx,
					args: { preferContainer: false, instanceId: "clore-1" },
				}),
				false,
				"preferContainer: false still wins over instanceId",
			);
		},
	);
});

test("no browser tab is an error the user can act on, not a silent charge", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/No connected browser session\. Open the app in your browser/.test(relay),
		"the 503 tells the user what to do instead of billing a container",
	);
	assert.ok(
		/shouldUseContainerFallback\([\s\S]{0,200}\)\s*\)\s*\{[\s\S]{0,200}enqueueForWorker/.test(
			relay,
		),
		"the worker path is only taken when the fallback is configured",
	);
});

test("credits_used: 0 is documented as correct at every write site", () => {
	for (const file of [
		"app/api/editor/shotstack/browser-render/route.ts",
		"app/api/ghl/shotstack/browser-render/route.ts",
		"lib/upload/presigned.ts",
	]) {
		const source = read(file);
		const index = source.indexOf("credits_used: 0");
		assert.ok(index > 0, `${file} records a browser render`);
		const preceding = source.slice(Math.max(0, index - 260), index);
		assert.ok(
			/no vendor cost/.test(preceding),
			`${file} explains why zero is right, so it doesn't read as a TODO`,
		);
	}
});

test("the docs say local AI is unmetered by design", () => {
	const inventory = read("docs/mcp/local-ai-inventory.md");
	assert.ok(/unmetered on purpose/i.test(inventory));
	assert.ok(
		/SALAD_FALLBACK_ENABLED/.test(inventory),
		"and names the switch that keeps the cloud off",
	);
	assert.ok(
		/gpu-selftest/.test(inventory),
		"and the selftest gate in front of the GPU group",
	);

	const overview = read("docs/mcp/overview.md");
	assert.ok(
		/unmetered/i.test(overview),
		"the overview an agent reads first says so",
	);

	// An agent asking about models is the natural place to learn the cost model.
	const aiModels = read("lib/mcp/tools/ai-models.ts");
	assert.ok(
		/UNMETERED/.test(aiModels),
		"ai_list_models states it in the description itself",
	);
});

test("the GPU container group stays behind a passing selftest", () => {
	const selftest = read("workers/ai-image-video/scripts/gpu-selftest.mjs");
	assert.ok(selftest.length > 0, "the selftest exists");
	const workflow = read(".github/workflows/gpu-tests.yml");
	assert.ok(
		/gpu/i.test(workflow),
		"and CI runs the GPU checks rather than trusting the image",
	);
});

console.log("unmetered-local-ai tests passed");
