import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_AGENT_TOOLS,
	filterAgentTools,
	isToolAllowed,
	parseAgentToolCalls,
} from "../lib/fleet/agent-allowlist";

test("unknown tools are dropped; default list is used when empty", () => {
	assert.deepEqual(filterAgentTools(null), [...DEFAULT_AGENT_TOOLS]);
	const filtered = filterAgentTools(["worker_status", "bash", "rm", "probe"]);
	assert.deepEqual(filtered, ["worker_status", "probe"]);
	assert.equal(isToolAllowed("bash", filtered), false);
	assert.equal(isToolAllowed("worker_status", filtered), true);
});

test("rent/rtmp stay off unless the row names them", () => {
	assert.equal(filterAgentTools(null).includes("worker_rtmp"), false);
	assert.ok(filterAgentTools(["worker_rtmp", "editor_generate_image"]).includes("worker_rtmp"));
	assert.ok(
		filterAgentTools(["editor_generate_image"]).includes("editor_generate_image"),
	);
});

test("parseAgentToolCalls reads OpenAI tool_calls and a JSON fallback line", () => {
	const calls = parseAgentToolCalls({
		tool_calls: [
			{
				id: "1",
				function: { name: "worker_status", arguments: '{"instanceId":"a"}' },
			},
		],
	});
	assert.equal(calls[0]?.name, "worker_status");
	assert.equal(calls[0]?.args.instanceId, "a");

	const fb = parseAgentToolCalls({
		content: 'Sure.\n{"tool":"probe","args":{"instanceId":"b"}}',
	});
	assert.equal(fb[0]?.name, "probe");
});
