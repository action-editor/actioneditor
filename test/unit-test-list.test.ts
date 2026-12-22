import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * `pnpm test:unit` is a chain of steps written out by hand in package.json. A test file left out
 * of it never runs, a file named in it twice runs twice, and a file that was renamed or deleted
 * stops the chain at its step. This keeps the chain and the test folder in step: every
 * test/*.test.ts is named exactly once, and every test/ file the chain names exists.
 */

const ROOT = join(import.meta.dirname, "..");
const chain = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts["test:unit"];
const named = [...chain.matchAll(/(?<![\w./-])test\/[\w./-]+\.test\.ts/g)].map((m) => m[0]);
const onDisk = readdirSync(join(ROOT, "test"))
	.filter((name) => name.endsWith(".test.ts"))
	.map((name) => `test/${name}`);

test("every test file is in the test:unit chain", () => {
	const listed = new Set(named);
	assert.deepEqual(
		onDisk.filter((file) => !listed.has(file)).sort(),
		[],
		'Not in package.json "test:unit", so they never run: add a "tsx --test test/<name>.test.ts" step for each.',
	);
});

test("the test:unit chain names each test file once", () => {
	const counts = new Map<string, number>();
	for (const file of named) counts.set(file, (counts.get(file) ?? 0) + 1);
	assert.deepEqual(
		[...counts].filter(([, n]) => n > 1).map(([file]) => file).sort(),
		[],
		'Named more than once in package.json "test:unit", so they run again each time: keep one step.',
	);
});

test("every test file the test:unit chain names exists", () => {
	const present = new Set(onDisk);
	assert.deepEqual(
		named.filter((file) => !present.has(file)).sort(),
		[],
		'Named in package.json "test:unit" but not in test/ (renamed or deleted?): the chain stops at that step.',
	);
});
