/**
 * A hidden realm must not write its older copy over a newer save.
 *
 * Traced on production: a realm loaded a template, the visible tab saved a newer
 * edit, and the realm's park wrote the old text back, about 10 seconds after open
 * for a tab's hidden copy of its own template and 66 seconds after the save on the
 * idle timer. Autosave never repaired it, because the visible tab's save hash still
 * matched, so the edit was gone on the next reload.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backgroundRealmTabs } from "../lib/editor/tab-groups";
import {
	isValidTemplateVersion,
	TemplateChangedError,
	templateVersionIsStale,
} from "../lib/template/version";
import {
	keepDroppedEdits,
	parkSave,
	recoveryCopyName,
} from "../packages/actioneditor-editor/services/editor-session-idle";
import {
	heldTemplateVersion,
	noteSessionMatchesTemplate,
	noteTemplateVersion,
	sessionHasEdits,
	setActiveJobSession,
} from "../packages/actioneditor-editor/services/editor-session-realm";
import { registerEditorTab } from "../packages/actioneditor-editor/services/editor-tabs";
import { useEditorTabsStore } from "../packages/actioneditor-editor/stores/editor-tabs-store";

const tab = (sessionId: string, templateId: string | null, status = "live") => ({
	sessionId,
	templateId,
	status,
});

async function main() {
	// Which tabs get a realm.
	const tabs = [tab("a", "tpl-a"), tab("b", "tpl-b"), tab("c", "tpl-c", "hibernated")];
	const base: {
		activeKnown: boolean;
		activeSessionId: string | null;
		visibleTemplateId: string | null;
		maxLiveSessions: number;
	} = {
		activeKnown: true,
		activeSessionId: "a",
		visibleTemplateId: "tpl-a",
		maxLiveSessions: 4,
	};
	const ids = (opts: Partial<typeof base>) =>
		backgroundRealmTabs(tabs, { ...base, ...opts }).map((t) => t.sessionId);
	assert.deepEqual(ids({}), ["b"], "a background tab gets a realm, the active one does not");
	assert.deepEqual(
		ids({ activeKnown: false, activeSessionId: null }),
		[],
		"nothing mounts before the page knows which tab it shows",
	);
	assert.deepEqual(
		ids({ activeSessionId: null, visibleTemplateId: "tpl-b" }),
		["a"],
		"the template on screen gets no second copy, whatever the active marker says",
	);
	assert.deepEqual(ids({ maxLiveSessions: 1 }), [], "no spare slots, no realms");

	// A parked frame leaves the slot, and the next job for its session brings a new one.
	const background = () =>
		backgroundRealmTabs(useEditorTabsStore.getState().tabs, {
			activeKnown: true,
			activeSessionId: "a",
			visibleTemplateId: "tpl-a",
			maxLiveSessions: 4,
		}).map((t) => t.sessionId);
	const storeTab = (sessionId: string, templateId: string) => ({
		sessionId,
		templateId,
		name: sessionId,
		surface: "iframe" as const,
		status: "live" as const,
		realmOnline: true,
		lastEditAt: "2026-11-03T00:00:00.000Z",
	});
	useEditorTabsStore.getState().setTabs([storeTab("a", "tpl-a"), storeTab("b", "tpl-b")]);
	assert.deepEqual(background(), ["b"]);
	useEditorTabsStore.getState().noteSessionParked("b");
	assert.deepEqual(background(), [], "the list read live when the realm parked; it is not wanted now");
	assert.equal(useEditorTabsStore.getState().tabs.find((t) => t.sessionId === "b")?.status, "hibernated");
	useEditorTabsStore.getState().noteSessionParked("closed-elsewhere");
	useEditorTabsStore.getState().setTabs([storeTab("a", "tpl-a"), storeTab("b", "tpl-b")]);
	assert.deepEqual(background(), ["b"], "a job marks the row live, and a refresh mounts a new realm");
	const closed = { ...storeTab("c", "tpl-c"), status: "closed" as const };
	useEditorTabsStore.getState().setTabs([closed]);
	useEditorTabsStore.getState().noteSessionParked("c");
	assert.equal(useEditorTabsStore.getState().tabs[0]?.status, "closed", "a closed tab stays closed");
	useEditorTabsStore.getState().setTabs([]);
	const frames = readFileSync("packages/actioneditor-editor/editor/EditorSessionFrames.tsx", "utf8");
	const onParked = frames.match(/subscribeSessionParked\(\(sessionId\) => \{([\s\S]*?)\}\),/)?.[1] ?? "";
	assert.match(onParked, /noteSessionParked\(sessionId\)/);
	assert.match(onParked, /setMounted/);
	assert.doesNotMatch(onParked, /\breturn\b/, "nothing may keep a parked frame mounted");

	// A tab is active before it is listed, so no render sees it listed and inactive.
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				session: {
					id: "s1",
					templateId: "tpl-1",
					title: "One",
					surface: "tab",
					status: "live",
					realmOnline: true,
					lastEditAt: "2026-11-03T00:00:00.000Z",
				},
			}),
		)) as typeof fetch;
	const seen: Array<string | null> = [];
	const stop = useEditorTabsStore.subscribe((s) => {
		if (s.tabs.some((t) => t.sessionId === "s1")) seen.push(s.activeSessionId);
	});
	assert.equal(
		await registerEditorTab({ templateId: "tpl-1", activate: true }),
		"s1",
	);
	stop();
	globalThis.fetch = realFetch;
	assert.ok(seen.length > 0, "the tab was added");
	assert.ok(
		seen.every((id) => id === "s1"),
		`the tab was listed while inactive: ${seen.join(",")}`,
	);

	// What counts as an edit.
	noteSessionMatchesTemplate();
	const run = (tool: string) => {
		setActiveJobSession({ tool, sessionId: "s" });
		setActiveJobSession(null);
	};
	run("editor_state");
	assert.equal(sessionHasEdits(), false, "reading is not an edit");
	run("editor_save_template");
	assert.equal(sessionHasEdits(), false, "saving is not an edit");
	run("editor_set_text");
	assert.equal(sessionHasEdits(), true, "an edit tool is an edit");
	noteSessionMatchesTemplate();
	assert.equal(sessionHasEdits(), false, "a load or save clears it");
	// A wake inside the job loads the template, and the edit lands after that.
	setActiveJobSession({ tool: "editor_set_text", sessionId: "s" });
	noteSessionMatchesTemplate();
	setActiveJobSession(null);
	assert.equal(sessionHasEdits(), true, "an edit after a wake inside its job still counts");
	noteSessionMatchesTemplate();
	run("some_tool_nobody_listed");
	assert.equal(sessionHasEdits(), true, "an unknown tool costs a save, never the edit");
	noteSessionMatchesTemplate();

	// The version belongs to one template.
	noteTemplateVersion("tpl-1", "2026-11-03T05:14:29.000Z");
	assert.equal(heldTemplateVersion("tpl-1"), "2026-11-03T05:14:29.000Z");
	assert.equal(heldTemplateVersion("tpl-2"), null, "another template's version is no guard");
	noteTemplateVersion("tpl-1", undefined);
	assert.equal(heldTemplateVersion("tpl-1"), null);

	// The park.
	let saves = 0;
	const saved = async () => {
		saves += 1;
	};
	assert.equal(await parkSave({ edited: false, save: saved }), "skipped");
	assert.equal(saves, 0, "a realm with no edits writes nothing");
	assert.equal(await parkSave({ edited: true, save: saved }), "saved");
	assert.equal(saves, 1);
	assert.equal(
		await parkSave({
			edited: true,
			save: async () => {
				throw new TemplateChangedError("tpl-1");
			},
		}),
		"dropped",
		"a template that moved on keeps its newer save",
	);
	await assert.rejects(
		parkSave({
			edited: true,
			save: async () => {
				throw new Error("network");
			},
		}),
		/network/,
		"any other failure keeps the realm up to retry",
	);

	// "Dropped": the realm's own edits are kept as a copy before it parks.
	assert.equal(recoveryCopyName("Launch ad"), "Launch ad (unsaved edits)");
	assert.equal(recoveryCopyName("  "), "Untitled (unsaved edits)");
	const steps: string[] = [];
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(
			await keepDroppedEdits({
				templateId: "tpl-1",
				saveCopy: async () => {
					steps.push("copy");
					return "tpl-copy";
				},
				restore: () => steps.push("restore"),
			}),
			"tpl-copy",
		);
		assert.deepEqual(steps, ["copy", "restore"], "the session goes back to its own template after the copy");
		steps.length = 0;
		await assert.rejects(
			keepDroppedEdits({
				templateId: "tpl-1",
				saveCopy: async () => {
					steps.push("copy");
					throw new Error("Failed to save template: 500");
				},
				restore: () => steps.push("restore"),
			}),
			/500/,
			"a copy that could not be saved stops the park: hibernating would throw the edits away",
		);
		assert.deepEqual(steps, ["copy", "restore"]);
	} finally {
		console.warn = warn;
	}
	const idle = readFileSync("packages/actioneditor-editor/services/editor-session-idle.ts", "utf8");
	const park = idle.slice(idle.indexOf("export async function parkHeldSession"));
	const dropped = park.indexOf('outcome === "dropped"');
	assert.ok(
		dropped > 0 &&
			park.indexOf("keepDroppedEdits(", dropped) > dropped &&
			park.indexOf("keepDroppedEdits(", dropped) < park.indexOf("await hibernate(", dropped),
		"the copy is saved before the session hibernates",
	);
	assert.match(idle, /name: recoveryCopyName\(title\),\s*asNew: true,/, "the copy is a new row, filed in Unfiled");
	assert.match(idle, /\{ name, pipelineId, asNew: true \}/, "a never-saved session's draft is a new row by intent");

	// The version check.
	assert.equal(
		templateVersionIsStale("2026-11-03T05:14:39.112+00:00", "2026-11-03T05:14:29.000Z"),
		true,
	);
	assert.equal(
		templateVersionIsStale("2026-11-03T05:14:39.112+00:00", "2026-11-03T05:14:39.112Z"),
		false,
		"one instant in two spellings is the same version",
	);
	assert.equal(templateVersionIsStale(null, "2026-11-03T05:14:39.112Z"), false);
	assert.equal(isValidTemplateVersion("2026-11-03T05:14:39.112+00:00"), true);
	assert.equal(isValidTemplateVersion("yesterday-ish"), false);
	assert.equal(isValidTemplateVersion(42), false);

	console.log("editor-session-park-overwrite: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
