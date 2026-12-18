/**
 * The work list shows a job by its tool id through workProgress.jobs.<tool>
 * (lib/i18n/use-work-labels.ts), so the English there must stay the same as
 * lib/mcp/job-labels.ts, which the server and the MCP still use.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { MCP_JOB_TOOL_LABELS } from "../lib/mcp/job-labels";

const read = (locale: string) =>
	JSON.parse(readFileSync(path.join(process.cwd(), "lib/i18n/messages", locale, "workProgress.json"), "utf8")).jobs as Record<string, string>;

test("workProgress.jobs in English matches MCP_JOB_TOOL_LABELS", () => {
	assert.deepEqual(read("en"), MCP_JOB_TOOL_LABELS);
});
