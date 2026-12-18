/**
 * Rebuild the MCP feature coverage matrix.
 *   pnpm exec tsx scripts/feature-coverage-matrix.ts
 * Writes .tmp-mcp-audit/coverage-matrix.json (scratch) — CI uses the test, not this file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCoverageMatrix } from "../lib/mcp/coverage-matrix";

const root = process.cwd();
const matrix = buildCoverageMatrix();
const dir = join(root, ".tmp-mcp-audit");
mkdirSync(dir, { recursive: true });
const out = join(dir, "coverage-matrix.json");
writeFileSync(out, `${JSON.stringify(matrix, null, 2)}\n`);

const untested = matrix.rows.filter((r) => r.priority === "untested").length;
console.log(
	`wrote ${out} (${matrix.rowCount} rows, ${matrix.toolCount} tools, ${untested} untested, ${matrix.orphanTests.length} orphan tests)`,
);
if (matrix.orphanTests.length) {
	console.log(`orphan tests: ${matrix.orphanTests.join(", ")}`);
}
