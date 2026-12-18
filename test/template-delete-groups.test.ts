/**
 * Deleting a template clears it from its groups, and deletes a group only when
 * nothing is left in it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { removeDeletedTemplateFromPipelines } from "../lib/bulk-generate/template-delete-groups";
import { addIdeaTemplateGroups } from "../lib/bulk-generate/idea-template-groups";
import {
	applyTemplateDeleted,
	bulkGenerateToSave,
	deleteGroup,
	forgetDeletedGroupIds,
	mergeBulkGeneratePatch,
	removeTemplateFromGroups,
	upsertGroup,
} from "../lib/bulk-generate/template-groups";
import type { BulkGenerateConfig, TemplateGroup } from "../lib/bulk-generate/types";

const video = (
	id: string,
	templatesByRatio: Record<string, string>,
	extra: Partial<TemplateGroup> = {},
) => ({ id, name: id, kind: "video", templatesByRatio, ...extra }) as TemplateGroup;

const config = (groups: TemplateGroup[], selectedGroupId?: string) =>
	({ groups, selectedGroupId: selectedGroupId ?? groups[0]!.id }) as BulkGenerateConfig;

const ids = (c: BulkGenerateConfig) => (c.groups ?? []).map((g) => g.id);

test("the only template in a group takes the group with it", () => {
	const r = removeTemplateFromGroups(
		config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })], "b"),
		"t2",
	);
	assert.deepEqual(ids(r.config), ["a"]);
	assert.deepEqual(r.removedGroups, [{ id: "b", name: "b" }]);
	assert.equal(r.config.selectedGroupId, "a");
	assert.equal(r.config.templatesByRatio?.["9:16"], "t1");
	assert.ok(r.config.deletedGroupIds?.includes("b"));
});

test("another size keeps the group, and the last one out removes it", () => {
	const start = config([
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "t2", "1:1": "t3" }),
	]);
	const first = removeTemplateFromGroups(start, "t2");
	assert.deepEqual(ids(first.config), ["a", "b"]);
	assert.deepEqual(first.removedGroups, []);
	assert.equal(first.changed, true);
	const kept = first.config.groups?.find((g) => g.id === "b");
	assert.deepEqual(kept?.templatesByRatio, { "9:16": "", "1:1": "t3" });
	const second = removeTemplateFromGroups(first.config, "t3");
	assert.deepEqual(ids(second.config), ["a"]);
});

test("a row fork keeps the group, and is cleared when it is the one deleted", () => {
	const start = config([
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "t2" }, {
			mergeData: {
				rows: [{ id: "r1", values: {}, templatesByRatio: { "9:16": "fork" } }],
			},
		}),
	]);
	const master = removeTemplateFromGroups(start, "t2");
	assert.deepEqual(ids(master.config), ["a", "b"]);
	const fork = removeTemplateFromGroups(master.config, "fork");
	assert.deepEqual(ids(fork.config), ["a"]);

	const forkFirst = removeTemplateFromGroups(start, "fork");
	assert.deepEqual(ids(forkFirst.config), ["a", "b"]);
	const row = forkFirst.config.groups?.find((g) => g.id === "b")?.mergeData?.rows[0];
	assert.equal(row?.templatesByRatio, undefined);
	assert.equal(
		forkFirst.config.groups?.find((g) => g.id === "b")?.mergeImports?.[0]?.data
			.rows[0]?.templatesByRatio,
		undefined,
	);
});

test("a template filed under the group keeps it, whatever the slots say", () => {
	const start = config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })]);
	const r = removeTemplateFromGroups(start, "t2", { occupiedGroupIds: ["b"] });
	assert.deepEqual(ids(r.config), ["a", "b"]);
	assert.equal(r.config.groups?.[1]?.templatesByRatio["9:16"], "");
	assert.deepEqual(r.removedGroups, []);
});

test("the last template filed under an emptied group removes it", () => {
	const start = config([video("a", { "9:16": "t1" }), video("b", { "9:16": "" })]);
	const r = removeTemplateFromGroups(start, "instance", { lineageGroupId: "b" });
	assert.deepEqual(ids(r.config), ["a"]);
	const still = removeTemplateFromGroups(start, "instance", {
		lineageGroupId: "b",
		occupiedGroupIds: ["b"],
	});
	assert.equal(still.changed, false);
	assert.deepEqual(ids(still.config), ["a", "b"]);
});

test("a group that never held the template stays, however empty", () => {
	const start = config([
		video("a", { "9:16": "t1" }),
		video("new", { "9:16": "" }),
		video("b", { "9:16": "t2" }),
	]);
	const r = removeTemplateFromGroups(start, "t2");
	assert.deepEqual(ids(r.config), ["a", "new"]);
	const none = removeTemplateFromGroups(start, "elsewhere");
	assert.equal(none.changed, false);
	assert.deepEqual(ids(none.config), ["a", "new", "b"]);
});

test("every group sharing the template is handled on its own", () => {
	const r = removeTemplateFromGroups(
		config([
			video("a", { "9:16": "t1" }),
			video("b", { "9:16": "shared" }),
			video("c", { "9:16": "shared", "1:1": "t3" }),
		]),
		"shared",
	);
	assert.deepEqual(ids(r.config), ["a", "c"]);
	assert.deepEqual(r.config.groups?.[1]?.templatesByRatio, { "9:16": "", "1:1": "t3" });
});

test("a pipeline's last video group stays, emptied", () => {
	const r = removeTemplateFromGroups(config([video("a", { "9:16": "t1" })]), "t1");
	assert.deepEqual(ids(r.config), ["a"]);
	assert.equal(r.keptLastGroupId, "a");
	assert.equal(r.changed, true);
	assert.equal(r.config.groups?.[0]?.templatesByRatio["9:16"], "");
	assert.equal(r.config.templatesByRatio?.["9:16"], "");
});

test("a folder's other lessons stay put when one leaves", () => {
	const folder = { id: "f", name: "f", kind: "folder", templatesByRatio: {} } as TemplateGroup;
	const r = removeTemplateFromGroups(
		config([
			folder,
			video("l1", { "9:16": "t1" }, { parentId: "f" }),
			video("l2", { "9:16": "t2" }, { parentId: "f" }),
		]),
		"t2",
	);
	assert.deepEqual(ids(r.config), ["f", "l1"]);
	assert.equal(r.config.groups?.find((g) => g.id === "l1")?.parentId, "f");
});

test("an open tab's next save does not bring back a group the server removed", () => {
	const read = config([video("a", { "9:16": "t1" }), video("b", { "9:16": "gone" })], "b");
	const server = removeTemplateFromGroups(read, "gone").config;
	assert.deepEqual(ids(server), ["a"]);

	const local = applyTemplateDeleted(read, "gone", ["b"]);
	assert.deepEqual(ids(local), ["a"]);
	const saved = mergeBulkGeneratePatch(server, bulkGenerateToSave(local, read));
	assert.deepEqual(ids(saved), ["a"]);
	assert.equal(saved.selectedGroupId, "a");
	assert.ok(saved.deletedGroupIds?.includes("b"));
});

test("an open tab keeps a group the server kept, with the slot and fork cleared", () => {
	const read = config([
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone", "1:1": "t3" }, {
			mergeData: {
				rows: [{ id: "r1", values: {}, templatesByRatio: { "9:16": "gone" } }],
			},
		}),
	]);
	const local = applyTemplateDeleted(read, "gone", []);
	assert.deepEqual(ids(local), ["a", "b"]);
	const b = local.groups?.[1];
	assert.deepEqual(b?.templatesByRatio, { "9:16": "", "1:1": "t3" });
	assert.equal(b?.mergeData?.rows[0]?.templatesByRatio, undefined);
});

test("a stale tab's save does not undo a delete, and its selection falls back", () => {
	const read = config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })], "b");
	const stored = deleteGroup(read, "b");
	for (const patch of [
		bulkGenerateToSave(read, read),
		{ ...bulkGenerateToSave(read, read), deletedGroupIds: [] },
	]) {
		const saved = mergeBulkGeneratePatch(stored, patch);
		assert.deepEqual(ids(saved), ["a"]);
		assert.equal(saved.selectedGroupId, "a");
		assert.ok(saved.deletedGroupIds?.includes("b"));
	}
});

test("a stale tab's edits to live groups still land while its deleted group stays gone", () => {
	const read = config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })], "a");
	const stored = deleteGroup(read, "b");
	const edited = config([video("a", { "9:16": "t9" }), video("b", { "9:16": "t2" })], "a");
	const saved = mergeBulkGeneratePatch(stored, bulkGenerateToSave(edited, read));
	assert.deepEqual(ids(saved), ["a"]);
	assert.equal(saved.groups?.[0]?.templatesByRatio["9:16"], "t9");
});

test("a tab that read the delete and brought the group back does restore it", () => {
	const fresh = deleteGroup(
		config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })]),
		"b",
	);
	const local = forgetDeletedGroupIds(
		upsertGroup(fresh, video("b", { "9:16": "t3" })),
		["b"],
	);
	const patch = bulkGenerateToSave(local, fresh);
	assert.deepEqual(patch.restoredGroupIds, ["b"]);
	const saved = mergeBulkGeneratePatch(fresh, patch);
	assert.deepEqual(ids(saved), ["a", "b"]);
	assert.ok(!saved.deletedGroupIds?.includes("b"));
	assert.equal(saved.restoredGroupIds, undefined);
});

test("a tab still holding the id as deleted is not restoring it", () => {
	const stored = deleteGroup(
		config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })]),
		"b",
	);
	const local = { ...upsertGroup(stored, video("b", { "9:16": "t2" })), deletedGroupIds: ["b"] };
	const patch = bulkGenerateToSave(local, stored);
	assert.equal(patch.restoredGroupIds, undefined);
	assert.deepEqual(ids(mergeBulkGeneratePatch(stored, patch)), ["a"]);
});

test("re-running clip ideas in a tab survives the merge", () => {
	const ideas = [
		{ fileId: "f1", provider: "HighLevel", startSec: 1, endSec: 8, title: "Hook" },
	] as unknown as Parameters<typeof addIdeaTemplateGroups>[1];
	const withIdea = addIdeaTemplateGroups(config([video("a", { "9:16": "t1" })]), ideas);
	const ideaId = withIdea.groups?.find((g) => g.id.startsWith("idea_"))?.id;
	assert.ok(ideaId);
	const stored = deleteGroup(withIdea, ideaId);
	const saved = mergeBulkGeneratePatch(
		stored,
		bulkGenerateToSave(addIdeaTemplateGroups(stored, ideas), stored),
	);
	assert.ok(ids(saved).includes(ideaId));
	assert.ok(!saved.deletedGroupIds?.includes(ideaId));
});

test("a group still in the row stays live though its id is on the deleted list", () => {
	const stored = {
		...config([video("a", { "9:16": "t1" }), video("b", { "9:16": "t2" })]),
		deletedGroupIds: ["b"],
	};
	const saved = mergeBulkGeneratePatch(stored, bulkGenerateToSave(stored, stored));
	assert.deepEqual(ids(saved), ["a", "b"]);
	assert.ok(!saved.deletedGroupIds?.includes("b"));
});

test("a dead slot beside the deleted template does not hold the group", () => {
	const start = config([
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone", "1:1": "dead" }),
		video("c", { "9:16": "t3", "1:1": "dead" }),
	]);
	const r = removeTemplateFromGroups(start, "gone", { deadTemplateIds: ["dead"] });
	assert.deepEqual(ids(r.config), ["a", "c"]);
	assert.equal(
		r.config.groups?.find((g) => g.id === "c")?.templatesByRatio["1:1"],
		"dead",
	);
});

/* ---- the database step, over a fake client ---- */

type Row = Record<string, unknown>;

function fakeSupabase(state: {
	pipelines: Row[];
	templates?: Row[];
	failTemplates?: boolean;
	/** Ids that still exist; a template id look-up answers from this. */
	liveIds?: string[];
	failLive?: boolean;
	/** Runs before the first guarded write, as a save from another tab would. */
	beforeWrite?: () => void;
}) {
	const writes: string[] = [];
	const client = {
		from(table: string) {
			const filters: Array<[string, unknown]> = [];
			let patch: Row | null = null;
			let wantedIds: string[] | null = null;
			const q = {
				select: () => q,
				in(_col: string, ids: string[]) {
					wantedIds = ids;
					return q;
				},
				or: () => q,
				not: () => q,
				eq(col: string, val: unknown) {
					filters.push([col, val]);
					return q;
				},
				update(p: Row) {
					patch = p;
					return q;
				},
				async maybeSingle() {
					return {
						data:
							state.pipelines.find((r) =>
								filters.every(([c, v]) => r[c] === v),
							) ?? null,
						error: null,
					};
				},
				then(resolve: (v: { data: Row[] | null; error: Error | null }) => void) {
					if (table === "pipeline_shares") return resolve({ data: [], error: null });
					if (table === "shotstack_templates" && wantedIds) {
						if (state.failLive) return resolve({ data: null, error: new Error("boom") });
						const live = state.liveIds ?? wantedIds;
						return resolve({
							data: wantedIds.filter((id) => live.includes(id)).map((id) => ({ id })),
							error: null,
						});
					}
					if (table === "shotstack_templates") {
						return resolve(
							state.failTemplates
								? { data: null, error: new Error("boom") }
								: { data: state.templates ?? [], error: null },
						);
					}
					if (patch) {
						state.beforeWrite?.();
						state.beforeWrite = undefined;
						const hit = state.pipelines.filter((r) =>
							filters.every(([c, v]) => r[c] === v),
						);
						for (const r of hit) {
							Object.assign(r, patch);
							writes.push(String(r.id));
						}
						return resolve({ data: hit, error: null });
					}
					return resolve({ data: state.pipelines, error: null });
				},
			};
			return q;
		},
	};
	return { client: client as unknown as SupabaseClient, writes };
}

const pipelineRow = (id: string, groups: TemplateGroup[]): Row & { updated_at: string; generation_settings: Row } => ({
	id,
	user_id: "u1",
	updated_at: "2026-11-03T00:00:00+00:00",
	generation_settings: { keepMe: 1, bulkGenerate: config(groups) },
});

const groupIds = (row: Row) =>
	(
		(row.generation_settings as { bulkGenerate: BulkGenerateConfig }).bulkGenerate
			.groups ?? []
	).map((g) => g.id);

test("only pipelines holding the template are written, and other settings survive", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone" }),
	]);
	const other = pipelineRow("p2", [video("x", { "9:16": "t9" })]);
	const { client, writes } = fakeSupabase({ pipelines: [holder, other] });
	const removed = await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" });
	assert.deepEqual(removed, [{ pipelineId: "p1", groupId: "b", name: "b" }]);
	assert.deepEqual(writes, ["p1"]);
	assert.deepEqual(groupIds(holder), ["a"]);
	assert.equal((holder.generation_settings as Row).keepMe, 1);
});

test("a live template filed under the group keeps it", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone" }),
	]);
	const { client } = fakeSupabase({
		pipelines: [holder],
		templates: [{ template_group_id: "b" }],
	});
	const removed = await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" });
	assert.deepEqual(removed, []);
	assert.deepEqual(groupIds(holder), ["a", "b"]);
});

test("a failed look at what is filed under the group removes nothing and does not throw", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone" }),
	]);
	const { client, writes } = fakeSupabase({ pipelines: [holder], failTemplates: true });
	const error = console.error;
	console.error = () => {};
	try {
		assert.deepEqual(
			await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" }),
			[],
		);
	} finally {
		console.error = error;
	}
	assert.deepEqual(writes, []);
	assert.deepEqual(groupIds(holder), ["a", "b"]);
});

test("a save landing mid-way is re-read, so it keeps what it added", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone" }),
	]);
	const { client } = fakeSupabase({
		pipelines: [holder],
		beforeWrite: () => {
			holder.updated_at = "2026-11-03T00:00:01+00:00";
			holder.generation_settings = {
				bulkGenerate: config([
					video("a", { "9:16": "t1" }),
					video("b", { "9:16": "gone", "1:1": "arrived" }),
				]),
			};
		},
	});
	const removed = await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" });
	assert.deepEqual(removed, []);
	assert.deepEqual(groupIds(holder), ["a", "b"]);
	const kept = (holder.generation_settings as { bulkGenerate: BulkGenerateConfig })
		.bulkGenerate.groups?.[1];
	assert.deepEqual(kept?.templatesByRatio, { "9:16": "", "1:1": "arrived" });
});

const DEAD = "11111111-1111-4111-8111-111111111111";
const LIVE = "22222222-2222-4222-8222-222222222222";

test("a slot pointing at a deleted template is cleared and the group goes", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone", "1:1": DEAD }),
	]);
	const { client } = fakeSupabase({ pipelines: [holder], liveIds: [] });
	const removed = await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" });
	assert.deepEqual(removed.map((g) => g.groupId), ["b"]);
	assert.deepEqual(groupIds(holder), ["a"]);
});

test("a live template beside it keeps the group", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone", "1:1": LIVE }),
	]);
	const { client } = fakeSupabase({ pipelines: [holder], liveIds: [LIVE] });
	assert.deepEqual(
		await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" }),
		[],
	);
	assert.deepEqual(groupIds(holder), ["a", "b"]);
});

test("a failed look at which ids exist counts them live and removes nothing", async () => {
	const holder = pipelineRow("p1", [
		video("a", { "9:16": "t1" }),
		video("b", { "9:16": "gone", "1:1": DEAD }),
	]);
	const { client } = fakeSupabase({ pipelines: [holder], failLive: true });
	assert.deepEqual(
		await removeDeletedTemplateFromPipelines(client, "u1", { id: "gone" }),
		[],
	);
	assert.deepEqual(groupIds(holder), ["a", "b"]);
});
