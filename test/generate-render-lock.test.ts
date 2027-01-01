/**
 * A generate render must not write over the template open in the editor.
 *
 * The render loads the instance into the store the open editor saves from. It ran
 * outside the generation lock, so the autosave tick found a changed project and
 * PATCHed it to the open master: traced on production, a master's edit became
 * byte-identical to its instance 48 seconds into the render, footage shift and
 * all, through runTick > saveProjectIfChanged. The store also stayed on the
 * instance afterwards, so the next manual Save would have done the same.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withGenerationLock } from "../lib/editor/generation-queue";
import {
	getOpenTemplateLineage,
	setOpenTemplateLineage,
} from "../packages/actioneditor-editor/editor/open-template-lineage";
import { autoSaveManager } from "../packages/actioneditor-editor/services/auto-save";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";

const read = (path: string) => readFileSync(path, "utf8");

async function main() {
	// The real lock and the real autosave tick: nothing is saved while a run holds
	// the store, and the session comes back as it was.
	const master = { ...useProjectStore.getState().project, name: "master" };
	const instance = { ...master, name: "instance" };
	useProjectStore.setState({ project: master as never, editorInitialized: true } as never);
	setOpenTemplateLineage({ templateId: "master-id", kind: "master" });

	const saved: string[] = [];
	const current = () => useProjectStore.getState().project as { name: string };
	(autoSaveManager as unknown as { getProject: () => unknown }).getProject = current;
	autoSaveManager.setProjectSaver(async () => {
		saved.push(current().name);
	});
	await autoSaveManager.runTick();
	assert.deepEqual(saved, ["master"], "the tick does save a project it has not seen");

	await withGenerationLock(async () => {
		assert.equal(useProjectStore.getState().generationInProgress, true, "the run owns the store");
		useProjectStore.setState({ project: instance as never });
		setOpenTemplateLineage({ templateId: "instance-id", kind: "instance", parentTemplateId: "master-id" });
		await autoSaveManager.runTick();
	});

	assert.deepEqual(saved, ["master"], "a tick during the run saved nothing");
	assert.equal(current().name, "master", "the open project is back");
	assert.equal(getOpenTemplateLineage().templateId, "master-id", "and so is which template is open");
	assert.equal(getOpenTemplateLineage().kind, "master");
	await autoSaveManager.runTick();
	assert.deepEqual(saved, ["master"], "the restored project is not a change to save");

	await assert.rejects(
		withGenerationLock(async () => {
			useProjectStore.setState({ project: instance as never });
			throw new Error("render failed");
		}),
		/render failed/,
	);
	assert.equal(current().name, "master", "a failed render restores too");
	await autoSaveManager.runTick();
	assert.deepEqual(saved, ["master"], "and resumes autosave with nothing to save");

	// A machine's page never opens the editor: a run there starts at once, and still waits
	// for a load that is under way.
	const page = globalThis as { __isSaladWorker?: boolean };
	const started = async () => {
		const from = Date.now();
		await withGenerationLock(async () => {}, { editorInitTimeoutMs: 400 });
		return Date.now() - from;
	};
	useProjectStore.setState({ editorInitialized: false, editorInitializing: false } as never);
	assert.ok((await started()) >= 390, "a tab gives its editor time to open");
	page.__isSaladWorker = true;
	assert.ok((await started()) < 200, "a machine's page does not");
	useProjectStore.setState({ editorInitializing: true } as never);
	setTimeout(() => useProjectStore.setState({ editorInitialized: true, editorInitializing: false } as never), 250);
	assert.ok((await started()) >= 240, "a load under way is waited for there too");
	delete page.__isSaladWorker;

	// The render goes through that lock, one render at a time: reframe-clip takes
	// it during the same run and it is not re-entrant, so it cannot wrap the run.
	const run = read("packages/actioneditor-editor/editor/generate/use-generate-run.ts");
	assert.match(run, /withGenerationLock\(\s*\(\) => renderInStore\(/);
	assert.equal(run.match(/renderInStore\(/g)?.length, 1, "nothing renders outside the lock");
	assert.equal(run.match(/withGenerationLock\(/g)?.length, 1);
	assert.match(run, /await loadTemplateIntoStore\(\{ templateId, context: fullCtx \}\)/);
	const inner = run.slice(run.indexOf("const renderInStore"), run.indexOf("const renderAndUpload"));
	assert.ok(inner.includes("loadTemplateIntoStore"), "the store load is inside the locked part");
	assert.ok(inner.includes("exportWithFallback"), "and so is the export");
	assert.ok(!inner.includes("await exportAndUpload"), "the upload is not");

	// A save of the open template refuses while a run owns the store; one aimed at
	// a named template still goes.
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const save = host.slice(host.indexOf("const saveProject = useCallback"));
	assert.match(
		save.slice(0, save.indexOf('setSaveState("saving")')),
		/generationInProgress && !opts\?\.targetTemplateId[\s\S]*throw new Error/,
		"the guard sits before the save starts, outside the try that swallows errors",
	);

	console.log("generate-render-lock: ok");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
