import assert from "node:assert/strict";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	buildCoverageMatrix,
	FAT_TOOL_OP_FALLBACK,
} from "../lib/mcp/coverage-matrix";
import { MCP_LIVE_BLOCKED_TOOL_SET } from "../lib/mcp/live-blocklist";

const matrix = buildCoverageMatrix();
const byTool = new Map<string, typeof matrix.rows>();
for (const row of matrix.rows) {
	const list = byTool.get(row.tool) ?? [];
	list.push(row);
	byTool.set(row.tool, list);
}

{
	assert.equal(matrix.toolCount, ALL_TOOLS.length);
	for (const tool of ALL_TOOLS) {
		assert.ok(byTool.has(tool.name), `${tool.name} has no coverage row`);
	}
}

{
	for (const name of FAT_TOOL_OP_FALLBACK) {
		const rows = byTool.get(name) ?? [];
		assert.ok(rows.length > 1, `${name} must expand to one row per op`);
		assert.ok(
			rows.every((r) => r.op),
			`${name} expanded rows must carry an op`,
		);
	}
}

{
	for (const row of matrix.rows) {
		if (!MCP_LIVE_BLOCKED_TOOL_SET.has(row.tool)) continue;
		assert.equal(
			row.postingRisk,
			"blocked",
			`${row.tool} must be postingRisk blocked`,
		);
		assert.equal(row.priority, "blocked");
	}
}

{
	const editorMissing = matrix.rows.filter(
		(r) => r.tool.startsWith("editor_") && !r.inToolReference,
	);
	assert.deepEqual(
		editorMissing.map((r) => r.tool),
		[],
		"every editor_* tool must appear in docs/mcp/tool-reference.md",
	);
}

{
	assert.deepEqual(
		matrix.orphanTests,
		[],
		`every test/*.test.ts must be listed in package.json test:unit (orphans: ${matrix.orphanTests.join(", ")})`,
	);
}

console.log(
	`feature-coverage-matrix: ${matrix.rowCount} rows, ${matrix.toolCount} tools`,
);
