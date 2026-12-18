import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * Ratchet: the editor knows an external host (a
 * WordPress site, later Framer or Shopify) only as `getExternalHost()` from packages/editor-host.
 * No editor or core file imports a host app's integration or the hosts integration's internals.
 * A host's own page installs it (integrations/wordpress/components/external-host.ts).
 *
 * The only files outside integrations/ that may name a host app's integration are the thin page
 * and route re-exports listed in ALLOWED.
 */

const ROOT = join(import.meta.dirname, "..");
const FOLDERS = ["app/", "components/", "lib/", "packages/", "src/", "desktop/src/"];
const HOST_APPS = ["wordpress"];

/** Files that only re-export a host page (the lazy editor page, the /host/check route). */
const ALLOWED = new Set([
	"src/browser-only.tsx",
	"src/routes/host/check.tsx",
]);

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
		.filter((f) => !/\.(test|spec)\.[a-z]+$/.test(f));
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

function importsOf(file: string): string[] {
	let code: string;
	try {
		code = readFileSync(join(ROOT, file), "utf8");
	} catch {
		return [];
	}
	return [...code.matchAll(IMPORT)].map((m) => m[1]);
}

test("editor and core code reach an external host only through packages/editor-host", () => {
	const offenders: string[] = [];
	for (const file of sourceFiles()) {
		if (ALLOWED.has(file)) continue;
		for (const spec of importsOf(file)) {
			const hostApp = HOST_APPS.some((id) => spec === `@/integrations/${id}` || spec.startsWith(`@/integrations/${id}/`));
			// The hosts integration's server index is for API routes; its browser.ts is for host apps.
			const hostsInternal = spec.startsWith("@/integrations/hosts/") && !file.startsWith("app/api/");
			if (hostApp || hostsInternal) offenders.push(`${file}: ${spec}`);
		}
	}
	assert.deepEqual(offenders, [], "use getExternalHost() from @/packages/editor-host instead");
});

test("the allowed re-exports still exist, so the list cannot go stale", () => {
	const files = new Set(sourceFiles());
	for (const file of ALLOWED) assert.ok(files.has(file), `${file} is listed in ALLOWED but no longer exists`);
});
