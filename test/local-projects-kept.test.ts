/**
 * A project saved in this browser is kept, or the save says that it was not
 * (packages/actioneditor-editor/services/local-projects.ts). A browser whose
 * disk is full, or that refuses its database, was told "saved" until 2027-01.
 * And what the WordPress site has of such a project is told by when the draft
 * it was sent was saved, not by when the site answered
 * (integrations/wordpress/host/project-sync.ts).
 */

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { failWrites, installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";

const storage = new Map<string, string>();
const localStorage = {
	getItem: (key: string) => storage.get(key) ?? null,
	setItem: (key: string, value: string) => void storage.set(key, String(value)),
	removeItem: (key: string) => void storage.delete(key),
};
Object.assign(globalThis, { localStorage, window: Object.assign(new EventTarget(), { localStorage }) });
installMemoryIndexedDb();

const PROJECTS = "openreel-local-projects/templates";
const local = () => import("../packages/actioneditor-editor/services/local-projects");
const edit = (text: string) => ({ timeline: { tracks: [{ clips: [{ asset: { type: "text", text }, start: 0, length: 4 }] }] }, output: {} });
const textOf = (row: { edit: Record<string, unknown> } | null) =>
	(row?.edit as ReturnType<typeof edit> | undefined)?.timeline.tracks[0].clips[0].asset.text;
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
	failWrites.clear();
	storage.clear();
});

test("a save this browser refuses throws, and the list goes on naming the one it has", async () => {
	const { listLocalTemplates, readLocalTemplate, writeLocalTemplate } = await local();
	await writeLocalTemplate({ id: "local_full", name: "Beach", edit: edit("One") });
	const [before] = await listLocalTemplates();

	failWrites.add(PROJECTS);
	await later();
	await assert.rejects(
		writeLocalTemplate({ id: "local_full", name: "Beach at night", edit: edit("Two") }),
		/^Error: This browser could not keep the project: The write was refused$/,
	);
	await assert.rejects(writeLocalTemplate({ id: "local_new", name: "Another", edit: edit("New") }), /could not keep/);
	failWrites.clear();

	assert.equal(textOf(await readLocalTemplate("local_full")), "One");
	assert.deepEqual(await listLocalTemplates(), [before], "its time too, and no row for the one that was never kept");
});

test("another name is only another name: an edit saved in the meantime stays, and is as old as it was", async () => {
	const { listLocalTemplates, readLocalTemplate, renameLocalTemplate, writeLocalTemplate } = await local();
	await writeLocalTemplate({ id: "local_named", name: "Draft", edit: edit("One") });
	await later();
	await Promise.all([
		writeLocalTemplate({ id: "local_named", name: "Draft", edit: edit("Two") }),
		renameLocalTemplate("local_named", "Draft (copy)"),
	]);
	const row = await readLocalTemplate("local_named");
	assert.deepEqual([row?.name, textOf(row)], ["Draft (copy)", "Two"]);

	const at = row?.updatedAt;
	await later();
	await renameLocalTemplate("local_named", "Final");
	assert.equal((await readLocalTemplate("local_named"))?.updatedAt, at);
	assert.deepEqual((await listLocalTemplates()).filter((t) => t.id === "local_named").map((t) => [t.name, t.updatedAt]), [["Final", at]]);
	await renameLocalTemplate("local_gone", "Nobody");
	assert.equal(await readLocalTemplate("local_gone"), null, "a rename makes no project");
});

// ── The same projects on a WordPress site ───────────────────────────────

/** A site with one project on it, which answers when `answer` is called. */
async function wordpress() {
	const { createWpProjectSync } = await import("../integrations/wordpress/host/project-sync");
	const sent: Array<{ name?: string; text?: string; ifModified?: number }> = [];
	const waiting: Array<() => void> = [];
	let modified = 1_000;
	let hold = false;
	const project = (name: string, id: number) => ({ id, name, modified, access: "owner", owner: { id: 1, name: "admin" } });
	const answered = async <T>(made: () => T): Promise<T> => {
		if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
		modified += 1_000;
		return made();
	};
	const client = {
		project: async (id: number) => ({ ...project("Ad", id), edit: edit("On the site") }),
		createProject: (body: { name: string; edit: Record<string, unknown> }) => {
			sent.push({ name: body.name, text: textOf(body) });
			return answered(() => project(body.name, 77));
		},
		updateProject: (id: number, body: { name?: string; edit: Record<string, unknown>; ifModified: number }) => {
			sent.push({ text: textOf(body), ifModified: body.ifModified });
			return answered(() => project(body.name ?? "Ad", id));
		},
	};
	const sync = createWpProjectSync({
		client: client as never,
		session: { site: "My site", user: { id: 1, name: "admin" } } as never,
		rest: "https://site.example/wp-json/action-editor/v1",
	});
	return {
		sync,
		sent,
		hold: () => {
			hold = true;
		},
		answer: () => {
			hold = false;
			for (const go of waiting.splice(0)) go();
		},
	};
}

/** Opens the site's project here, as the page does. */
async function openedFromSite(site: Awaited<ReturnType<typeof wordpress>>): Promise<string> {
	const plan = await site.sync.planOpenSite(9);
	assert.equal(plan.kind, "open");
	const { localId } = (plan as Extract<typeof plan, { kind: "open" }>).opened;
	site.sync.setCurrent(localId);
	return localId;
}

test("a change saved here while the site takes the save before it is not on the site: the next opening keeps it", async () => {
	await quietly(async () => {
		const { readLocalTemplate, writeLocalTemplate } = await local();
		const site = await wordpress();
		const localId = await openedFromSite(site);
		assert.equal(site.sync.bindingFor(localId)?.syncedAt, (await readLocalTemplate(localId))?.updatedAt, "in step as it was opened");

		await later();
		const first = await writeLocalTemplate({ id: localId, name: "Ad", edit: edit("First change") });
		site.hold();
		const onItsWay = site.sync.afterLocalSave({ localId, name: "Ad", edit: first.edit, savedAt: first.updatedAt });
		while (site.sent.length === 0) await later();
		await later();
		const second = await writeLocalTemplate({ id: localId, name: "Ad", edit: edit("Second change") });
		await later();
		site.answer();
		await onItsWay;

		assert.deepEqual(site.sent, [{ text: "First change", ifModified: 1_000 }]);
		assert.equal(site.sync.bindingFor(localId)?.syncedAt, first.updatedAt);
		assert.ok(second.updatedAt > first.updatedAt);
		// The page closes here. Opened again, the draft of this computer is the newer one.
		const draft = { draftUpdatedAt: second.updatedAt, binding: site.sync.bindingFor(localId) };
		const { chooseOpenVersion } = await import("../integrations/wordpress/host/project-refs");
		assert.equal(chooseOpenVersion({ ...draft, siteModified: site.sync.bindingFor(localId)?.syncedModified ?? 0 }), "draft");
	});
});

test("a copy on the site has what was sent; what was saved here meanwhile stays, under the copy's name", async () => {
	await quietly(async () => {
		const { readLocalTemplate, writeLocalTemplate } = await local();
		const site = await wordpress();
		const localId = await openedFromSite(site);
		await later();
		const first = await writeLocalTemplate({ id: localId, name: "Ad", edit: edit("First change") });
		site.hold();
		const copying = site.sync.saveCopy();
		while (site.sent.length === 0) await later();
		await later();
		const second = await writeLocalTemplate({ id: localId, name: "Ad", edit: edit("Second change") });
		site.answer();
		await copying;

		assert.deepEqual(site.sent, [{ name: "Ad (copy)", text: "First change" }]);
		const row = await readLocalTemplate(localId);
		assert.deepEqual([row?.name, textOf(row), row?.updatedAt], ["Ad (copy)", "Second change", second.updatedAt]);
		const binding = site.sync.bindingFor(localId);
		assert.deepEqual([binding?.projectId, binding?.name, binding?.syncedAt], [77, "Ad (copy)", first.updatedAt]);
	});
});

test("the site gets a project once a minute, and what waits of one goes out before the next one's", async () => {
	await quietly(async () => {
		const { writeLocalTemplate } = await local();
		const site = await wordpress();
		const first = await openedFromSite(site);
		const second = (await site.sync.planOpenSite(10)) as Extract<Awaited<ReturnType<typeof site.sync.planOpenSite>>, { kind: "open" }>;
		const save = async (localId: string, text: string) => {
			const row = await writeLocalTemplate({ id: localId, name: "Ad", edit: edit(text) });
			return site.sync.afterLocalSave({ localId, name: "Ad", edit: row.edit, savedAt: row.updatedAt, auto: true });
		};
		const sent = async (texts: string[]) => {
			for (let i = 0; i < 200 && site.sent.length < texts.length; i++) await later();
			assert.deepEqual(site.sent.map(({ text }) => text), texts);
		};
		await save(first, "One");
		await sent(["One"]);
		await save(first, "One, changed");
		await save(first, "One, changed again");
		await later();
		await sent(["One"]);
		// Another project is open now, and saved: the first one's turn is not taken by it.
		await save(second.opened.localId, "Two");
		await sent(["One", "One, changed again"]);
		await site.sync.afterLocalSave({ localId: second.opened.localId, name: "Ad", edit: edit("Two, saved by hand"), savedAt: Date.now() });
		await sent(["One", "One, changed again", "Two, saved by hand"]);
	});
});

test("what the person's AI app opens is the one a reload opens, and the one the bar is about", async () => {
	const { wordpressExternalHost } = await import("../integrations/wordpress/components/external-host");
	const current: string[] = [];
	const session = new Map<string, string>();
	Object.assign(window, { sessionStorage: { setItem: (key: string, value: string) => void session.set(key, value) } });
	const host = wordpressExternalHost({
		site: "My site",
		sync: { setCurrent: (id: string) => void current.push(id) } as never,
		launch: { rest: "https://site.example/wp-json/action-editor/v1", token: "a".repeat(64), attachment: 0, site: "My site" } as never,
	});
	host.projects?.opened?.("local_opened");
	assert.deepEqual(current, ["local_opened"]);
	assert.deepEqual([...session.values()].map((v) => JSON.parse(v).templateId), ["local_opened"], "remembered for a reload");
});
