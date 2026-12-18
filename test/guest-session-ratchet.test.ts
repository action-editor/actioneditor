import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * Ratchet on `isGuestSession()`. Each call is a place the editor branches on where it runs; the EditorHost refactor
 * replaces them with a host interface. Until then the count may only go down.
 *
 * test/guest-session-ratchet.json holds the calls per file. The test fails when a file's count
 * rises or a new file calls it, and also when a count falls, so the list stays exact. After
 * removing calls, run `pnpm exec tsx test/guest-session-ratchet.test.ts --update`: it rewrites the
 * list and refuses if any count rose.
 */

const ROOT = join(import.meta.dirname, "..");
const LIST = join(import.meta.dirname, "guest-session-ratchet.json");
const FOLDERS = ["app/", "components/", "lib/", "packages/", "desktop/src/", "integrations/"];
/** Where it is defined, and tests, which may call it freely. */
const SKIP = new Set(["lib/editor/session.ts"]);

const CALL = /\bisGuestSession\s*\(/g;
const RENAME = /\bisGuestSession\s+as\s+\w+/;

function sourceFiles(): string[] {
	const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...FOLDERS], {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return out
		.split("\0")
		.filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs)$/.test(f))
		.filter((f) => !/(^|\/)(node_modules|dist|\.next)\//.test(f))
		.filter((f) => !/\.(test|spec)\.[a-z]+$/.test(f) && !f.includes("/__tests__/"))
		.filter((f) => !SKIP.has(f));
}

/** Calls per file; lines that are only a comment do not count. */
function countCalls(): { counts: Record<string, number>; renamed: string[] } {
	const counts: Record<string, number> = {};
	const renamed: string[] = [];
	for (const file of sourceFiles()) {
		let text: string;
		try {
			text = readFileSync(join(ROOT, file), "utf8");
		} catch {
			continue; // listed by git but deleted in the working tree
		}
		if (!text.includes("isGuestSession")) continue;
		if (RENAME.test(text)) renamed.push(file);
		let n = 0;
		for (const line of text.split("\n")) {
			const t = line.trimStart();
			if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
			n += line.match(CALL)?.length ?? 0;
		}
		if (n > 0) counts[file] = n;
	}
	return { counts, renamed };
}

function sorted(counts: Record<string, number>): Record<string, number> {
	return Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));
}

const listed = JSON.parse(readFileSync(LIST, "utf8")) as { calls: Record<string, number> };
const { counts: now, renamed } = countCalls();

function rose(): string[] {
	return Object.keys(now)
		.filter((f) => now[f] > (listed.calls[f] ?? 0))
		.map((f) => `${f}: ${listed.calls[f] ?? 0} → ${now[f]}`);
}

if (process.argv.includes("--update")) {
	const up = rose();
	if (up.length) {
		console.error(`Not updated: these rose, and the list only goes down.\n  ${up.join("\n  ")}`);
		process.exit(1);
	}
	writeFileSync(LIST, `${JSON.stringify({ ...listed, calls: sorted(now) }, null, "\t")}\n`);
	const total = Object.values(now).reduce((a, b) => a + b, 0);
	console.log(`test/guest-session-ratchet.json: ${total} calls in ${Object.keys(now).length} files.`);
	process.exit(0);
}

test("isGuestSession() calls do not grow", () => {
	assert.deepEqual(
		rose(),
		[],
		"New isGuestSession() calls. Branch on something the caller already knows, or add a member to the " +
			"EditorHost plan, rather than raising the count.",
	);
});

test("the list matches the code (lower it after removing calls)", () => {
	const fell = Object.keys(listed.calls)
		.filter((f) => (now[f] ?? 0) < listed.calls[f])
		.map((f) => `${f}: ${listed.calls[f]} → ${now[f] ?? 0}`);
	assert.deepEqual(fell, [], "Fewer calls than listed: run `pnpm exec tsx test/guest-session-ratchet.test.ts --update`.");
});

test("isGuestSession is not renamed on import (the count would miss it)", () => {
	assert.deepEqual(renamed, [], "Import it as isGuestSession, not under another name.");
});
