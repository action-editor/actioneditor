import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { askConfirm, nobodyToAnswer } from "../lib/editor/web-confirm";

/**
 * The editor asks "are you sure?" in the page (lib/editor/web-confirm.ts). The
 * browser's own confirm, alert and prompt are blocked in a Claude artifact,
 * where `confirm` answers no at once: every Delete there did nothing.
 */

const ROOT = path.join(import.meta.dirname, "..");
const NATIVE = /(?:window|globalThis)\.(?:confirm|alert|prompt)\(|(?<![\w.$]|await )(?:confirm|alert)\(\s*(?:t|ts|["'`])/;

function sources(dir: string): string[] {
	return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
		const at = path.join(dir, e.name);
		if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(at);
		return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [at] : [];
	});
}

test("the pattern finds the browser's own dialogs", () => {
	for (const code of ['if (!window.confirm("x")) return;', 'if (!confirm(t("confirmDelete"))) return;', "alert(\n\t`no`", "window.prompt(label)"]) {
		assert.match(code, NATIVE);
	}
	for (const code of ["await askConfirm(t('x'))", "await confirm(permission, { tool })", 'await confirm("account.files.read")', "deps.confirm(text)"]) assert.doesNotMatch(code, NATIVE);
});

test("the editor opens none of the browser's own dialogs", () => {
	const files = [
		...sources("packages/actioneditor-editor"),
		...sources("packages/actioneditor-ui"),
		...sources("components/guest-editor"),
		"components/posting-connections.tsx",
		"components/storage-connections.tsx",
	];
	assert.ok(files.length > 300);
	assert.deepEqual(
		files.filter((f) => NATIVE.test(readFileSync(path.join(ROOT, f), "utf8"))),
		[],
		"Use askConfirm (lib/editor/web-confirm.ts) or a toast: a Claude artifact blocks the browser's own dialogs.",
	);
});

test("where nobody can see the page the answer is no, at once", async () => {
	assert.equal(nobodyToAnswer(undefined), true);
	assert.equal(nobodyToAnswer({}), false);
	assert.equal(nobodyToAnswer({ __editorRealmRole: "primary" }), false);
	assert.equal(nobodyToAnswer({ __editorRealmRole: "session" }), true);
	assert.equal(nobodyToAnswer({ __isSaladWorker: true }), true);
	assert.equal(nobodyToAnswer({ __askRemotePerson: true }), true);
	assert.equal(await askConfirm("Delete it?", "delete"), false);
});
