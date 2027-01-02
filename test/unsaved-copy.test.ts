/**
 * A change must not be lost because the page closed before it was saved.
 *
 * The editor saved once a minute, so a reload within that minute lost whatever
 * was changed since: a picture put back by an undo 44 seconds before, a guest's
 * title 8 seconds before (2027-01-01, on the live site). Now it saves a few
 * seconds after each change and when the page is left, and what no save has is
 * kept in the browser and offered when the project is opened again.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, mock, test } from "node:test";
import type { Project } from "@actioneditor/core";
import { atMostEvery } from "../lib/editor/at-most-every";
import { countSave, savesEnded, takeSaveTurn } from "../lib/template/save-turn";
import { contentFingerprint, editFingerprint } from "../lib/template/sync";
import { type AutoSaveConfig, autoSaveManager } from "../packages/actioneditor-editor/services/auto-save";
import {
	decideOnUnsavedCopy,
	deleteUnsavedCopy,
	forgetUnsavedCopies,
	openUnsavedCopy,
	unsavedCopiesOf,
	unsavedCopyBlobIds,
	unsavedCopyOnThisDevice,
} from "../packages/actioneditor-editor/services/unsaved-copy";
import { withEditHistoryJson } from "../packages/actioneditor-editor/stores/history-persistence";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { useSettingsStore } from "../packages/actioneditor-editor/stores/settings-store";

const read = (path: string) => readFileSync(path, "utf8");

// ── A browser's database and locks, as far as the copies use them ───────

const rows = new Map<string, Record<string, unknown>>();
const held = new Map<string, () => void>();

function installBrowser(): void {
	const request = <T>(run: () => T) => {
		const req: { result?: T; onsuccess?: () => void; onerror?: () => void } = {};
		queueMicrotask(() => {
			req.result = run();
			req.onsuccess?.();
		});
		return req;
	};
	const store = {
		// A browser clones what it is given at once: a later change to it is not in the row.
		put: (row: Record<string, unknown>) => {
			const copy = structuredClone(row);
			return request(() => void rows.set(String(copy.id), copy));
		},
		getAll: () => request(() => [...rows.values()].map((row) => structuredClone(row))),
		delete: (id: string) => request(() => void rows.delete(id)),
	};
	Object.defineProperty(globalThis, "indexedDB", {
		configurable: true,
		value: {
			open: () => {
				const db = {
					objectStoreNames: { contains: () => false },
					createObjectStore: () => store,
					transaction: () => ({ objectStore: () => store, commit() {} }),
					close() {},
				};
				const req = request(() => db) as Record<string, unknown>;
				return req;
			},
		},
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			locks: {
				request: async (name: string, _opts: unknown, run: (lock: { name: string }) => unknown) => {
					let free = () => {};
					const gone = new Promise<void>((resolve) => {
						free = resolve;
					});
					held.set(name, free);
					await Promise.race([run({ name }), gone]);
					held.delete(name);
				},
				query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
			},
		},
	});
}
installBrowser();

/** The page of these openings is gone: a browser lets go of its locks. */
async function closePage(): Promise<void> {
	for (const free of held.values()) free();
	await settled();
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

const edit = (text: string, src?: string) => ({
	timeline: { tracks: [{ clips: [{ asset: { type: "title", text, ...(src ? { src } : {}) }, start: 0, length: 4 }] }] },
	output: { format: "mp4" },
	merge: [],
});
const base = (made: unknown, version = "v1") => ({ version, print: editFingerprint(made), history: null });

async function opened(id: string, userId: string | null = null) {
	const opening = openUnsavedCopy({ id, userId });
	await settled();
	assert.equal(opening.ready(), true);
	return opening;
}

beforeEach(async () => {
	await closePage();
	rows.clear();
});

// ── The copies ──────────────────────────────────────────────────────────

test("a copy whose page is gone is found at the next opening, and not while that page is open", async () => {
	const first = await opened("tpl-1", "user-1");
	assert.equal(first.write({ name: "Ad", edit: edit("Sale"), hash: "h1", base: base(edit("Old")) }), true);
	await settled();
	const second = await opened("tpl-1", "user-1");
	const find = () => unsavedCopiesOf("tpl-1", { userId: "user-1", besides: second.opening });
	assert.deepEqual(await find(), [], "the other tab is still at it");

	first.close();
	await settled();
	const [copy] = await find();
	assert.deepEqual(JSON.parse(copy.edit), edit("Sale"));
	assert.equal(copy.name, "Ad");
	assert.equal(copy.base?.version, "v1");

	assert.deepEqual(await unsavedCopiesOf("tpl-1", { userId: "user-2" }), [], "another account on this computer is not shown it");
	assert.deepEqual(await unsavedCopiesOf("tpl-1"), [], "nor somebody who is signed out");
	assert.deepEqual(await unsavedCopiesOf("tpl-2", { userId: "user-1" }), []);

	await deleteUnsavedCopy(copy.id);
	assert.deepEqual(await find(), []);
});

test("an opening keeps one copy, its newest; a save that has it all takes it away", async () => {
	const opening = await opened("tpl-1", "user-1");
	opening.write({ name: "Ad", edit: edit("One"), hash: "h1", base: null });
	opening.write({ name: "Ad", edit: edit("Two"), hash: "h2", base: null });
	await settled();
	assert.equal(rows.size, 1);
	assert.equal(opening.hash(), "h2");
	opening.done();
	await settled();
	assert.equal(rows.size, 0);
	assert.equal(opening.hash(), null);
	opening.close();
	assert.equal(opening.write({ name: "Ad", edit: edit("Three"), hash: "h3", base: null }), false, "not after the project is closed here");
});

test("several left behind are offered one after the other, the newest first, and none after thirty days", async () => {
	for (const [text, days] of [["old", 31], ["first", 2], ["second", 1]] as const) {
		const opening = await opened("local_a");
		opening.write({ name: "Mine", edit: edit(text), hash: text, base: null });
		await settled();
		const row = [...rows.values()].find((r) => r.hash === text);
		assert.ok(row);
		row.savedAt = Date.now() - days * 24 * 60 * 60_000;
		opening.close();
	}
	await settled();
	assert.deepEqual((await unsavedCopiesOf("local_a")).map((c) => c.hash), ["second", "first"]);
	await settled();
	assert.equal(rows.size, 2, "the one past thirty days is deleted");
	assert.equal((await unsavedCopyOnThisDevice())?.hash, "second");
	await forgetUnsavedCopies("local_a");
	assert.equal(rows.size, 0);
});

test("the files a copy names are not swept away", async () => {
	const opening = await opened("local_a");
	opening.write({ name: "Mine", edit: edit("Clip", "local://media-7"), hash: "h", base: null });
	await settled();
	assert.deepEqual(opening.blobs(), ["media-7"]);
	assert.deepEqual([...((await unsavedCopyBlobIds()) ?? [])], ["media-7"]);
	// The sweep asks for them (stores/project-store/helpers.ts), and leaves everything when they cannot be read.
	const sweep = read("packages/actioneditor-editor/stores/project-store/helpers.ts");
	assert.match(sweep, /unsavedCopyBlobIds\(\)/);
});

test("offered only when the saved project lacks it: what was saved in the meantime decides", () => {
	const old = edit("Old");
	const mine = edit("Mine");
	const content = contentFingerprint(mine);
	const now = (made: unknown, at?: number) => ({ print: editFingerprint(made), content: contentFingerprint(made), at });
	const copy = { savedAt: 1000, hash: "h", base: base(old), sent: null };

	assert.equal(decideOnUnsavedCopy(copy, content, now(old)), "offer", "the account's template is as it was opened");
	assert.equal(decideOnUnsavedCopy(copy, content, now(edit("Theirs"))), "moved-on", "saved again elsewhere");
	assert.equal(decideOnUnsavedCopy(copy, content, now(mine)), "saved");
	// The route keeps the undo steps of other sessions in the row: still the same save.
	assert.equal(decideOnUnsavedCopy(copy, content, now(withEditHistoryJson(mine, '{"steps":[1]}'))), "saved");
	// It cannot be read now: what the page opened stands for it.
	assert.equal(decideOnUnsavedCopy(copy, content, { print: editFingerprint(old), content: "" }), "offer");

	// A save that was on its way when the page went, and arrived. It has the change, or the one before it.
	const sent = { content: contentFingerprint(edit("Sent")), hash: "h" };
	assert.equal(decideOnUnsavedCopy({ ...copy, sent }, content, now(edit("Sent"))), "saved");
	assert.equal(decideOnUnsavedCopy({ ...copy, sent: { ...sent, hash: "before" } }, content, now(edit("Sent"))), "offer");
	assert.equal(decideOnUnsavedCopy({ ...copy, sent: { ...sent, hash: "" } }, content, now(edit("Sent"))), "offer", "a file was left out of it");

	// A project of this device has no versions: the clock tells.
	const local = { ...copy, base: null };
	assert.equal(decideOnUnsavedCopy(local, content, null), "offer", "never saved at all");
	assert.equal(decideOnUnsavedCopy(local, content, now(old, 900)), "offer");
	assert.equal(decideOnUnsavedCopy(local, content, now(edit("Later"), 1100)), "moved-on");
});

// ── When the editor saves, and when it copies ───────────────────────────

const project = (name: string) =>
	({
		id: "p-unsaved",
		name,
		modifiedAt: 1,
		timeline: { tracks: [], subtitles: [] },
		mediaLibrary: { items: [] },
		settings: {},
	}) as unknown as Project;

interface Bench {
	/** What the saver was asked for, by the name the project had. */
	saves: string[];
	/** What the keeper was told: `copy <name>` or `saved <name>`. */
	kept: string[];
	change(name: string): void;
	/** Let `ms` pass. */
	pass(ms: number): Promise<void>;
	/** Make the saves fail, or not. */
	fail(on: boolean): void;
	/** Let each save take this long from now on. */
	slow(ms: number): void;
}

/** The manager is one object for all tests: each of them starts an hour after the last. */
let clock = 1_000_000;

/** The real auto-save manager over a project that is only a name, with time in the test's hands. */
async function withEditor(config: Partial<AutoSaveConfig>, run: (bench: Bench) => Promise<void>): Promise<void> {
	clock += 3_600_000;
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: clock });
	// The crash-recovery snapshots have no database here, and say so.
	const { warn, error } = console;
	console.warn = console.error = () => {};
	let open = project("opened");
	let failing = false;
	let wait = 0;
	const saves: string[] = [];
	const kept: string[] = [];
	// Microtasks and setImmediate go on by themselves: only the clock stands still.
	const pass = async (ms: number) => {
		for (let left = ms; left > 0; left -= 500) {
			mock.timers.tick(Math.min(500, left));
			await settled();
		}
	};
	autoSaveManager.setProjectSaver(async () => {
		saves.push(open.name);
		if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
		if (failing) throw new Error("no connection");
	});
	autoSaveManager.setCopyKeeper({
		write: () => {
			kept.push(`copy ${open.name}`);
			return true;
		},
		saved: () => void kept.push(`saved ${open.name}`),
		loaded: () => undefined,
	});
	autoSaveManager.setProjectSaveGap(0);
	autoSaveManager.configure({ enabled: true, interval: 60_000, debounceTime: 2_000, saveAfterChange: 4_000, ...config });
	autoSaveManager.start(() => open);
	autoSaveManager.markProjectLoaded();
	try {
		await run({
			saves,
			kept,
			pass,
			change(name) {
				open = project(name);
				autoSaveManager.markDirty();
			},
			fail(on) {
				failing = on;
			},
			slow(ms) {
				wait = ms;
			},
		});
	} finally {
		autoSaveManager.configure({ enabled: false, saveAfterChange: null });
		autoSaveManager.stop();
		autoSaveManager.setProjectSaver(null);
		autoSaveManager.setCopyKeeper(null);
		Object.assign(console, { warn, error });
		mock.timers.reset();
	}
}

test("a change is copied after two seconds and saved after four, once", async () => {
	await withEditor({}, async ({ saves, kept, change, pass }) => {
		await pass(30_000);
		assert.deepEqual([saves, kept], [[], []], "opening a project is not a change");
		change("one");
		await pass(1_500);
		change("two");
		await pass(2_000);
		assert.deepEqual(kept, ["copy two"], "the changes of one moment are one copy");
		assert.deepEqual(saves, []);
		await pass(2_000);
		assert.deepEqual(saves, ["two"]);
		assert.deepEqual(kept, ["copy two", "saved two"]);
		await pass(120_000);
		assert.deepEqual(saves, ["two"], "nothing more to save");
	});
});

test("what was changed is saved before something covers the project, and that is not waited for without end", async () => {
	await withEditor({}, async ({ saves, change, pass, slow }) => {
		autoSaveManager.setProjectSaveGap(10_000);
		await autoSaveManager.saveFirst(3_000);
		assert.deepEqual(saves, [], "nothing was changed");
		change("one");
		await autoSaveManager.saveFirst(3_000);
		assert.deepEqual(saves, ["one"]);

		let ended = 0;
		const first = () => void autoSaveManager.saveFirst(3_000).then(() => ended++);
		// One is under way, and has not what was changed since.
		slow(1_000);
		change("two");
		first();
		await pass(500);
		change("three");
		first();
		assert.deepEqual([saves, ended], [["one", "two"], 0]);
		await pass(1_500);
		assert.deepEqual([saves, ended], [["one", "two", "three"], 2]);

		slow(10_000);
		change("four");
		first();
		await pass(2_500);
		assert.deepEqual([saves.at(-1), ended], ["four", 2]);
		await pass(500);
		assert.equal(ended, 3);
		await pass(7_000);
	});
});

test("a save that had to wait can tell whether the project was loaded anew, under the same id too", async () => {
	await withEditor({}, async ({ change }) => {
		const { loads } = autoSaveManager;
		change("one");
		autoSaveManager.markProjectSaved();
		assert.equal(autoSaveManager.loads, loads);
		autoSaveManager.markProjectLoaded();
		autoSaveManager.markProjectOpened();
		assert.equal(autoSaveManager.loads, loads + 2);
	});
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const save = host.slice(host.indexOf("const saveProject = useCallback"), host.indexOf("const handleSave = useCallback"));
	const [before, after] = save.split("endTurn = await takeSaveTurn();");
	assert.match(before, /const loadsThen = autoSaveManager\.loads;\s+.*\s+const isAnother = \(\) => openProject\(\) !== startedWith \|\| autoSaveManager\.loads !== loadsThen;/);
	assert.match(after, /^[\s\S]{0,400}if \(isAnother\(\)\) \{[\s\S]*buildProjectEdit\(/, "asked once it is its turn, before the project is read");
});

test("an account's template is not sent more often than the gap says, and a page that is left does not wait for it", async () => {
	await withEditor({}, async ({ saves, change, pass }) => {
		autoSaveManager.setProjectSaveGap(10_000);
		change("one");
		await pass(4_000);
		assert.deepEqual(saves, ["one"]);
		change("two");
		await pass(9_500);
		assert.deepEqual(saves, ["one"], "not ten seconds since the last one");
		await pass(500);
		assert.deepEqual(saves, ["one", "two"]);
		change("three");
		autoSaveManager.saveOnLeaving();
		await settled();
		assert.deepEqual(saves, ["one", "two", "three"]);
	});
});

test("a page that closes leaves a copy in the same step, before anything is waited for", async () => {
	await withEditor({}, async ({ kept, change }) => {
		change("last words");
		autoSaveManager.saveOnLeaving();
		assert.deepEqual(kept, ["copy last words"]);
	});
});

test("a save that fails is not tried again with every change, only at the interval; the copy stays", async () => {
	await withEditor({}, async ({ saves, kept, change, pass, fail }) => {
		fail(true);
		change("one");
		await pass(4_500);
		assert.deepEqual(saves, ["one"]);
		change("two");
		await pass(10_000);
		assert.deepEqual(saves, ["one"]);
		assert.deepEqual(kept, ["copy one", "copy two"]);
		await pass(46_000);
		assert.deepEqual(saves, ["one", "two"], "the interval does");
		fail(false);
		await pass(60_000);
		assert.deepEqual(saves, ["one", "two", "two"]);
		change("three");
		await pass(4_500);
		assert.equal(saves.at(-1), "three", "and once it works again, each change is saved as before");
	});
});

test("a change made before auto-save runs, or while it is off, is copied and saved once it does", async () => {
	await withEditor({}, async ({ saves, kept, change, pass }) => {
		// The editor starts it as it is mounted, which an agent can be ahead of.
		autoSaveManager.stop();
		change("early");
		autoSaveManager.stop();
		const open = project("early");
		autoSaveManager.start(() => open);
		await pass(5_000);
		assert.deepEqual([saves, kept], [["early"], ["copy early", "saved early"]]);

		// Started again with nothing changed since: nothing to do.
		autoSaveManager.start(() => open);
		await pass(30_000);
		assert.deepEqual(saves, ["early"]);
	});
	await withEditor({ enabled: false }, async ({ saves, change, pass }) => {
		change("while it is off");
		await pass(5_000);
		assert.deepEqual(saves, []);
		autoSaveManager.configure({ enabled: true });
		await pass(5_000);
		assert.deepEqual(saves, ["while it is off"]);
	});
});

test("a change taken back takes its copy with it, and a longer interval is kept to", async () => {
	await withEditor({ saveAfterChange: null, interval: 300_000 }, async ({ saves, kept, change, pass }) => {
		change("one");
		await pass(20_000);
		assert.deepEqual(saves, [], "Settings → General says every five minutes");
		assert.deepEqual(kept, ["copy one"], "the copy does not wait for that");
		change("opened");
		await pass(2_000);
		assert.deepEqual(kept, ["copy one", "saved opened"]);
		change("two");
		await pass(300_000);
		assert.deepEqual(saves, ["two"]);
	});
});

test("with auto-save off nothing is saved or copied, but a copy brought back is taken over until a save has it", async () => {
	await withEditor({ enabled: false }, async ({ saves, kept, change, pass }) => {
		change("one");
		await pass(70_000);
		autoSaveManager.saveOnLeaving();
		assert.deepEqual([saves, kept], [[], []]);
		autoSaveManager.keepCopyNow({ evenOff: true });
		assert.deepEqual(kept, ["copy one"]);
		autoSaveManager.markProjectSaved();
		assert.deepEqual(kept, ["copy one", "saved one"]);
	});
});

test("something that is not an edit needs no copy and no save", async () => {
	await withEditor({}, async ({ saves, kept, change, pass }) => {
		autoSaveManager.carryProjectSaved(() => change("a file has its address"));
		await pass(70_000);
		assert.deepEqual(saves, []);
		assert.deepEqual(kept, ["saved a file has its address"], "no copy of it");
	});
	// An address that expires was moved to one that lasts: to be saved, and nobody's change.
	await withEditor({}, async ({ saves, kept, change, pass }) => {
		autoSaveManager.carryProjectSaved(() => change("a file has an address that lasts"), { toSave: true });
		autoSaveManager.saveOnLeaving();
		assert.deepEqual(kept, [], "no copy of it");
		await pass(6_000);
		assert.deepEqual(saves, ["a file has an address that lasts"]);
	});
	// Narration was made as the template opened: the interval saves it, and nobody is offered it as a change of theirs.
	await withEditor({}, async ({ saves, kept, change, pass }) => {
		// As in a page that has just opened: nothing counts as saved yet.
		(autoSaveManager as unknown as { lastProjectSaveHash: string }).lastProjectSaveHash = "";
		change("opened, with new narration");
		autoSaveManager.markProjectOpened();
		await pass(6_000);
		assert.deepEqual([saves, kept], [[], []]);
		await pass(60_000);
		assert.deepEqual(saves, ["opened, with new narration"]);
	});
});

test("a change made while a save is on its way is saved after it, and copied meanwhile", async () => {
	await withEditor({}, async ({ kept, change, pass }) => {
		const saves: string[] = [];
		let arrive = () => {};
		let name = "";
		autoSaveManager.setProjectSaver(async () => {
			saves.push(name);
			const hash = autoSaveManager.projectHash();
			await new Promise<void>((resolve) => {
				arrive = resolve;
			});
			autoSaveManager.markProjectSaved(hash);
		});
		name = "one";
		change(name);
		await pass(4_000);
		name = "two";
		change(name);
		await pass(4_500);
		assert.deepEqual(saves, ["one"], "one at a time");
		arrive();
		await settled();
		assert.equal(kept.at(-1), "copy two", "what the save did not have stays copied");
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		await pass(4_500);
		assert.deepEqual(saves, ["one", "two"]);
		arrive();
		await settled();
		assert.equal(kept.at(-1), "saved two");
	});
});

test("a project with nowhere to be saved stays unsaved and copied, and is saved once it has somewhere", async () => {
	await withEditor({}, async ({ kept, change, pass }) => {
		const failures: string[] = [];
		const heard = (event: unknown) => {
			const { message } = event as { message: string };
			if (/could not save the project/.test(message)) failures.push(message);
		};
		autoSaveManager.on("error", heard);
		// Somebody else's template is open, or the editor is just moving on to another one.
		let asked = 0;
		autoSaveManager.setProjectSaver(async () => {
			asked += 1;
			return false;
		});
		change("one");
		await pass(6_000);
		assert.equal(asked, 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		assert.equal(await autoSaveManager.saveProjectNow(), false);
		assert.deepEqual([failures, kept], [[], ["copy one"]]);

		// It has a template of its own now: that is not for the next minute to find out.
		const saves: string[] = [];
		autoSaveManager.setProjectSaver(async () => void saves.push("one"));
		await pass(4_000);
		assert.deepEqual(saves, ["one"]);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		assert.equal(kept.at(-1), "saved one");
		autoSaveManager.off("error", heard);
	});
});

test("a generation run borrows the editor's store: what was changed just before it has its copy first", async () => {
	const { acquireGenerationSlot } = await import("../lib/editor/generation-queue");
	await withEditor({}, async ({ kept, change }) => {
		change("just now");
		const release = await acquireGenerationSlot();
		assert.deepEqual([useProjectStore.getState().generationInProgress, kept], [true, ["copy just now"]]);
		release();
		while (useProjectStore.getState().generationInProgress) await settled();
	});
});

test("a template opened again is a new opening: the keeper hears of it in the same step", async () => {
	await withEditor({}, async ({ kept, change }) => {
		change("one");
		autoSaveManager.keepCopyNow();
		autoSaveManager.setCopyKeeper({
			write: () => true,
			saved: () => undefined,
			loaded: () => void kept.push(`loaded, saved as it is: ${!autoSaveManager.hasUnsavedProjectChanges()}`),
		});
		autoSaveManager.markProjectLoaded();
		assert.deepEqual(kept, ["copy one", "loaded, saved as it is: true"]);
	});
});

// ── What the saves share ────────────────────────────────────────────────

test("two saves of a template in the same moment go one after the other", async () => {
	const order: string[] = [];
	const save = async (name: string, takes: number) => {
		const end = await takeSaveTurn();
		order.push(`${name} starts`);
		await new Promise((resolve) => setTimeout(resolve, takes));
		order.push(`${name} ends`);
		end();
		end();
	};
	await Promise.all([save("auto-save", 20), save("the person's", 1), save("an export's", 1)]);
	assert.deepEqual(order, [
		"auto-save starts",
		"auto-save ends",
		"the person's starts",
		"the person's ends",
		"an export's starts",
		"an export's ends",
	]);
});

test("a template is read again once the saves begun here have ended, and a save that hangs does not keep it closed", async () => {
	await savesEnded();
	let arrive = () => {};
	const save = countSave(
		new Promise<void>((resolve) => {
			arrive = resolve;
		}),
	);
	await assert.rejects(countSave(Promise.reject(new Error("no connection"))), /no connection/);
	const order: string[] = [];
	const reading = savesEnded().then(() => order.push("read"));
	await settled();
	assert.equal(order.length, 0);
	order.push("saved");
	arrive();
	await Promise.all([save, reading]);
	assert.deepEqual(order, ["saved", "read"]);

	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const hanging = countSave(
			new Promise<void>((resolve) => {
				arrive = resolve;
			}),
		);
		const waited = savesEnded().then(() => order.push("read all the same"));
		mock.timers.tick(14_000);
		await settled();
		assert.equal(order.length, 2);
		mock.timers.tick(1_000);
		await waited;
		assert.equal(order.at(-1), "read all the same");
		arrive();
		await hanging;
	} finally {
		mock.timers.reset();
	}
});

test("what need not follow every save goes out once a minute, with the newest of it, or at once when a person asks", async () => {
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	try {
		const pace = atMostEvery(60_000);
		const sent: string[] = [];
		const ask = (what: string, now = false) => pace.ask(() => void sent.push(what), { now });
		await ask("first");
		await ask("second");
		await ask("third");
		assert.deepEqual(sent, ["first"]);
		mock.timers.tick(59_000);
		assert.deepEqual(sent, ["first"]);
		mock.timers.tick(1_000);
		assert.deepEqual(sent, ["first", "third"]);
		await ask("fourth");
		await ask("the person's", true);
		assert.deepEqual(sent, ["first", "third", "the person's"]);
		mock.timers.tick(60_000);
		assert.deepEqual(sent, ["first", "third", "the person's"], "what waited went with it");
		await ask("fifth");
		await ask("sixth");
		await pace.flush();
		assert.deepEqual(sent.slice(3), ["fifth", "sixth"]);
	} finally {
		mock.timers.reset();
	}
});

test("the Auto-save switch counts before the editor has started to save, and starts nothing itself", async () => {
	const timer = mock.method(globalThis, "setInterval");
	let open = project("opened");
	let saves = 0;
	autoSaveManager.attachProject(() => open);
	autoSaveManager.setProjectSaver(async () => void saves++);
	// An AI app can be ahead of the editor: it changes something, and shows a row of the table.
	const coverAChange = async () => {
		open = project("opened");
		autoSaveManager.markProjectLoaded();
		open = project("changed");
		await autoSaveManager.saveFirst(1_000);
		return saves;
	};
	try {
		useSettingsStore.getState().setAutoSave(false);
		assert.equal(await coverAChange(), 0);
		useSettingsStore.getState().setAutoSave(true);
		assert.equal(await coverAChange(), 1);
		assert.equal(timer.mock.callCount(), 0);
	} finally {
		timer.mock.restore();
		autoSaveManager.setProjectSaver(null);
	}
});
