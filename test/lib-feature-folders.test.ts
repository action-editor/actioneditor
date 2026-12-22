import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * lib/ holds one folder per feature (docs/ARCHITECTURE.md, "lib/ feature folders"): new code goes in
 * the folder of the feature it belongs to, and nothing sits loose in lib/ itself.
 */

const ROOT = join(import.meta.dirname, "..");

test("lib/ has no loose files", () => {
	const loose = readdirSync(join(ROOT, "lib"), { withFileTypes: true })
		.filter((entry) => entry.isFile() && !entry.name.startsWith("."))
		.map((entry) => `lib/${entry.name}`)
		.sort();
	assert.deepEqual(
		loose,
		[],
		"Move each into the folder of its feature with `node scripts/repo-organization/lib-feature-folders.mjs . <map.json>`, which rewrites the imports and records the move.",
	);
});
