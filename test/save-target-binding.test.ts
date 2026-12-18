/**
 * A save writes the project to the template it was loaded from, never to the
 * previous tab's. On 2026-11-06 the :90 tab was switched to the :60 in place; the
 * :60 was in the store while the host still targeted the :90 (the load hydrates
 * media before the host learned the new id), and the autosave tick in that gap
 * wrote the :60's edit over the :90's row.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveMcpSaveTarget } from "../lib/template/sync";
import {
	assertSaveTarget,
	bindProjectToTemplate,
	boundTemplateFor,
	resetProjectTemplateBindings,
	SaveTargetMismatchError,
	saveTargetMismatch,
} from "../packages/actioneditor-editor/services/project-template-binding";

const T90 = "766c007a-0000-0000-0000-000000000090";
const T60 = "aacc15c3-0000-0000-0000-000000000060";

/** The store and the host's save target, as the tab switch leaves them. */
function editor() {
	let storeProjectId = "";
	let hostTarget = "";
	const writes: Array<{ target: string; projectId: string }> = [];
	return {
		writes,
		/** Initial load or loadTemplateIntoStore: the project id is the template id. */
		load(templateId: string) {
			bindProjectToTemplate(templateId, templateId);
			storeProjectId = templateId;
		},
		applyMeta(templateId: string) {
			hostTarget = templateId;
		},
		/** handleSave's default path: no explicit target. */
		save() {
			assertSaveTarget(storeProjectId, hostTarget, "test");
			writes.push({ target: hostTarget, projectId: storeProjectId });
		},
	};
}

function quietly<T>(fn: () => T): T {
	const warn = console.warn;
	console.warn = () => {};
	try {
		return fn();
	} finally {
		console.warn = warn;
	}
}

test("an autosave between the store swap and the host's new id is refused", () => {
	resetProjectTemplateBindings();
	const e = editor();
	e.load(T90);
	e.applyMeta(T90);
	e.save();
	// Tab click: the :60 is in the store, the host still targets the :90.
	e.load(T60);
	assert.throws(() => quietly(() => e.save()), (err: unknown) => {
		assert.ok(err instanceof SaveTargetMismatchError);
		assert.equal(err.targetTemplateId, T90);
		assert.deepEqual(err.boundTemplateIds, [T60]);
		return true;
	});
	// Host catches up; the next tick saves the :60 where it belongs.
	e.applyMeta(T60);
	e.save();
	assert.deepEqual(e.writes, [
		{ target: T90, projectId: T90 },
		{ target: T60, projectId: T60 },
	]);
});

test("the refusal warns with both ids", () => {
	resetProjectTemplateBindings();
	bindProjectToTemplate(T60, T60);
	const warned: string[] = [];
	const warn = console.warn;
	console.warn = (msg: string) => warned.push(String(msg));
	try {
		assert.throws(() => assertSaveTarget(T60, T90, "OpenReelEditorHost"));
	} finally {
		console.warn = warn;
	}
	assert.equal(warned.length, 1);
	assert.match(warned[0], /OpenReelEditorHost/);
	assert.ok(warned[0].includes(T60) && warned[0].includes(T90));
});

test("a row the project was saved to stays writable", () => {
	resetProjectTemplateBindings();
	bindProjectToTemplate(T90, T90);
	// Save as / an agent's save onto a new row binds that row too.
	bindProjectToTemplate(T90, "copy-row");
	assert.equal(saveTargetMismatch(T90, "copy-row"), null);
	assert.equal(saveTargetMismatch(T90, T90), null);
	assert.deepEqual(saveTargetMismatch(T90, T60), [T90, "copy-row"]);
});

test("an agent's save without a templateId goes to the row the project was last loaded from or saved to", () => {
	resetProjectTemplateBindings();
	assert.equal(boundTemplateFor("blank-canvas"), null, "never loaded or saved: a new row");
	assert.equal(resolveMcpSaveTarget({ boundTemplateId: boundTemplateFor("blank-canvas") }).templateId, undefined);
	bindProjectToTemplate(T90, T90); // editor_open
	assert.equal(boundTemplateFor(T90), T90);
	assert.deepEqual(resolveMcpSaveTarget({ boundTemplateId: boundTemplateFor(T90) }), {
		templateId: T90,
		inferred: true,
	});
	bindProjectToTemplate(T90, "copy-row"); // a save asNew moved it to a copy
	assert.equal(boundTemplateFor(T90), "copy-row", "the latest row wins");
	assert.equal(
		resolveMcpSaveTarget({ asNew: true, boundTemplateId: boundTemplateFor(T90) }).templateId,
		undefined,
		"asNew still makes a row",
	);
	resetProjectTemplateBindings();
	assert.equal(boundTemplateFor(T90), null);
});

test("a project never loaded from a template is not checked", () => {
	resetProjectTemplateBindings();
	assert.equal(saveTargetMismatch("blank-canvas", T90), null);
	assert.doesNotThrow(() => assertSaveTarget("blank-canvas", T90, "test"));
	assert.equal(saveTargetMismatch("", T90), null);
	assert.equal(saveTargetMismatch(T90, ""), null);
});
