import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { flattenChatMessages, pickQwen9ChromeBox } from "../lib/fleet/qwen9-chat";
import type { MachineView } from "../lib/fleet/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "llm",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: 1.5,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: { llm_qwen38: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		livestreamMode: "off",
		...partial,
	};
}

test("flattenChatMessages is pass-through for a single user turn", () => {
	assert.deepEqual(
		flattenChatMessages([{ role: "user", content: "Click the login button" }]),
		{ systemPrompt: undefined, prompt: "Click the login button" },
	);
	const withSys = flattenChatMessages([
		{ role: "system", content: 'Reply JSON { "action", "index" }' },
		{ role: "user", content: "do it" },
	]);
	assert.equal(withSys.systemPrompt, 'Reply JSON { "action", "index" }');
	assert.equal(withSys.prompt, "do it");
	const convo = flattenChatMessages([
		{ role: "user", content: "hi" },
		{ role: "assistant", content: "hello" },
		{ role: "user", content: "again" },
	]);
	assert.match(convo.prompt, /User: hi/);
	assert.match(convo.prompt, /Assistant: hello/);
	assert.match(convo.prompt, /User: again/);
});

test("pickQwen9ChromeBox uses the in-Chrome 9B, not llama", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "editor",
		gpuMode: "idle",
		imageTag: "browser-editor",
		features: { llm_qwen9b: "pass" },
	});
	const dedicated = machine({
		instanceId: "mine",
		gpuMode: "chrome",
		imageTag: "browser-editor",
		features: { llm_qwen9b: "pass" },
		dedicatedUserId: "u1",
	});
	assert.equal(
		pickQwen9ChromeBox({ machines: [editor, dedicated], occupancy: [], now, userId: "u1" })?.instanceId,
		"mine",
	);
	assert.equal(pickQwen9ChromeBox({ machines: [dedicated], occupancy: [], now, userId: "other" }), null);
	assert.equal(
		pickQwen9ChromeBox({
			machines: [machine({ gpuMode: "llm", features: { llm_qwen38: "pass" } })],
			occupancy: [],
			now,
			userId: "u1",
		}),
		null,
	);
	assert.equal(
		pickQwen9ChromeBox({
			machines: [machine({ gpuMode: "idle", imageTag: "browser-editor-light", features: { llm_qwen9b: "pass" } })],
			occupancy: [],
			now,
			userId: "u1",
		}),
		null,
	);
	assert.equal(
		pickQwen9ChromeBox({
			machines: [editor],
			occupancy: [
				{
					userId: "busy",
					instanceId: "editor",
					occupying: true,
					assignedAt: now,
					lastServedAt: now,
					jobsServedThisTurn: 1,
					jobClass: "chrome_interactive",
				},
			],
			now,
			userId: "u1",
		}),
		null,
	);
	assert.equal(pickQwen9ChromeBox({ machines: [editor], occupancy: [], now, userId: "u1" })?.instanceId, "editor");
});

test("completeQwen9Chat occupies the 9B box, completes, and releases", () => {
	const run = read("lib/fleet/qwen9-chat-run.ts");
	assert.match(run, /completeChromeQwen9/);
	assert.match(run, /pickQwen9ChromeBox/);
	assert.match(run, /chrome_interactive/);
	assert.match(run, /op: "release"/);
	assert.match(run, /timeoutMs: 110_000/);
	assert.doesNotMatch(run, /["']\/control\/llm\/agent/);
	assert.doesNotMatch(run, /completeMachineLlm/);
	assert.doesNotMatch(run, /console\.\w+\([^)]*flat\.prompt/);
	assert.match(read("lib/fleet/ops.ts"), /\/control\/llm\/complete[\s\S]*return out\.body/);
});
