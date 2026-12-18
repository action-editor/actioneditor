import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRules, target, violations } from "../scripts/import-boundaries.mjs";

/**
 * Import rules between the repo's top-level parts (scripts/import-boundaries.json,
 * docs/ARCHITECTURE.md). A rule's `existing` list is a ratchet: it may only shrink.
 */

type Rule = { name: string; why: string; from: string[]; forbid: string[]; existing?: string[] };
const { rules } = loadRules() as { rules: Rule[] };
const now = violations(rules) as Record<string, Record<string, string[]>>;

for (const rule of rules) {
	test(`import rule: ${rule.name}`, () => {
		const existing = new Set(rule.existing ?? []);
		const broken = Object.keys(now[rule.name]);
		const added = broken.filter((f) => !existing.has(f));
		assert.deepEqual(
			added.map((f) => `${f} imports ${now[rule.name][f].join(", ")}`),
			[],
			`${rule.why} Move the shared code instead of adding an exception.`,
		);
		const fixed = [...existing].filter((f) => !broken.includes(f));
		assert.deepEqual(fixed, [], `No longer broken: delete these from "${rule.name}".existing in scripts/import-boundaries.json`);
	});
}

test("import targets resolve the repo's aliases and relative paths", () => {
	assert.equal(target("lib/a/b.ts", "@/app/x/page"), "app/x/page");
	assert.equal(target("lib/a/b.ts", "../../app/x"), "app/x");
	assert.equal(target("packages/actioneditor-ui/src/a.tsx", "@actioneditor/core"), "packages/actioneditor-core/src");
	assert.equal(target("lib/a/b.ts", "react"), null);
});
