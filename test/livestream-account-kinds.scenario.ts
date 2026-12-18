/**
 * One account playlist with every shape of item, and what playlists.ts
 * answers for it. test/livestream-account-kinds.test.ts compares the answers
 * with test/livestream-account-kinds.expected.json, which this file printed
 * from the code before the per-kind branches moved into ACCOUNT_ITEM_KINDS:
 *   pnpm exec tsx test/livestream-account-kinds.scenario.ts > test/livestream-account-kinds.expected.json
 * Run that again only when an answer is meant to change.
 */

import { pathToFileURL } from "node:url";
import {
	assertIncomingItems,
	convertPlaylistItem,
	forkPlaylistGroup,
	getPlaylistForUser,
	listPlaylistItems,
	loadGroupRows,
	resolvePlaySlots,
	syncPayload,
} from "../lib/livestream/playlists";
import { fakeTables } from "./helpers/fake-tables";

const USER = "u1";

const PIPELINE = {
	id: "pipe1",
	user_id: USER,
	generation_settings: {
		sourceKit: { selectedFiles: { f1: { url: "https://cdn.example.com/kit/f1.mp4" } } },
		bulkGenerate: {
			groups: [
				{
					id: "g1",
					name: "Quotes",
					kind: "video",
					templatesByRatio: { "9:16": "tpl-916", "16:9": "tpl-169", "1:1": " " },
					mergeData: {
						rows: [
							{ id: "r1", values: { HEADLINE: "First" } },
							{ id: "r2", ignored: true, values: { HEADLINE: "Skipped" } },
							{ id: "r3", values: { TITLE: "Third" } },
							{ values: { CLIP_TITLE: "Fourth" } },
							{ id: "r5", values: {} },
						],
					},
				},
				{ id: "g2", name: "Square only", templatesByRatio: { "1:1": "tpl-11" } },
				{ id: "gf", name: "A folder", kind: "folder" },
			],
		},
	},
};

const OTHER_PIPELINE = { id: "pipe-other", user_id: "someone-else", generation_settings: { bulkGenerate: { groups: [{ id: "gx", name: "Theirs" }] } } };

const SETTINGS = {
	canvasRatio: "16:9",
	loop: false,
	items: [
		{ id: "s-url", kind: "source", name: "Intro.mp4", url: "https://cdn.example.com/intro.mp4" },
		{ id: "s-img", kind: "source", name: "Card.png", url: "https://cdn.example.com/card.png" },
		{ id: "s-img-held", kind: "source", name: "Held", url: "https://cdn.example.com/held.jpg", mediaKind: "image", durationSec: 3 },
		{ id: "s-audio", kind: "source", name: "Bed.mp3", url: "https://cdn.example.com/bed.mp3" },
		{ id: "s-file", kind: "source", name: "Kit file", pipelineId: "pipe1", fileId: "f1" },
		{ id: "s-file-gone", kind: "source", name: "Gone", pipelineId: "pipe1", fileId: "nope" },
		{ id: "s-empty", kind: "source", name: "Empty" },
		{ id: "g-rows", kind: "template_group", name: "Quotes item", pipelineId: "pipe1", groupId: "g1" },
		{ id: "g-square", kind: "template_group", pipelineId: "pipe1", groupId: "g2" },
		{ id: "g-gone", kind: "template_group", name: "Gone group", pipelineId: "pipe1", groupId: "missing" },
		{ id: "g-local", kind: "template_group", name: "Local copy", pipelineId: "pipe1", groupId: "g1", localGroupId: "lg1" },
		{ id: "g-local-empty", kind: "template_group", name: "Local, no template", pipelineId: "pipe1", groupId: "g1", localGroupId: "lg2" },
	],
	endItem: { id: "end", kind: "template_group", name: "Outro", pipelineId: "pipe1", groupId: "g1", localGroupId: "lg1" },
	groups: {
		lg1: {
			id: "lg1",
			name: "Quotes (livestream)",
			templatesByRatio: { "16:9": "tpl-local-169" },
			mergeData: { rows: [{ id: "l1", values: { HEADLINE: "Local one" } }, { id: "l2", ignored: true }, { values: {} }] },
		},
		lg2: { id: "lg2", name: "Bare", templatesByRatio: {} },
	},
};

const QUEUE = [
	{ id: "q1", user_id: USER, pipeline_id: "pipe1", created_at: "2026-01-03T00:00:00.000Z", trimmed_video_url: "https://cdn.example.com/baked-row0.mp4", source_video_url: null, social_meta: { group_id: "g1", reframe_ratio: "16:9", row_index: 0 } },
	{ id: "q2", user_id: USER, pipeline_id: "pipe1", created_at: "2026-01-02T00:00:00.000Z", trimmed_video_url: "", source_video_url: "https://cdn.example.com/baked-row2.mp4", social_meta: { group_id: "g1", reframe_ratio: "16:9", row_index: 2 } },
	{ id: "q3", user_id: USER, pipeline_id: "pipe1", created_at: "2026-01-01T00:00:00.000Z", trimmed_video_url: "https://cdn.example.com/portrait.mp4", source_video_url: null, social_meta: { group_id: "g1", reframe_ratio: "9:16", row_index: 1 } },
];

const INCOMING = [
	{ kind: "source", id: "in-1", name: "Clip.mp4", url: "https://cdn.example.com/clip.mp4" },
	{ kind: "source", id: "in-2", name: "Photo", url: "https://cdn.example.com/photo.webp" },
	{ kind: "source", id: "in-3", name: "Photo held", url: "https://cdn.example.com/p.png", durationSec: 12 },
	{ kind: "source", id: "in-4", pipelineId: "pipe1", fileId: "f1", mediaKind: "audio" },
	{ kind: "template_group", id: "in-5", pipelineId: " pipe1 ", groupId: " g1 " },
	{ kind: "template_group", id: "in-6", name: "Named", pipelineId: "pipe1", groupId: "g2", localGroupId: "lg1" },
];

const REFUSED_INCOMING: unknown[] = [
	null,
	"text",
	{ kind: "camera" },
	{ kind: "toString" },
	{ kind: "source", name: "Nothing" },
	{ kind: "source", url: "http://cdn.example.com/plain.mp4" },
	{ kind: "template_group", pipelineId: "pipe1" },
	{ kind: "template_group", pipelineId: "pipe1", groupId: "missing" },
	{ kind: "template_group", pipelineId: "pipe1", groupId: "gf" },
	{ kind: "template_group", pipelineId: "pipe-other", groupId: "gx" },
	{ kind: "template_group", pipelineId: "nowhere", groupId: "g1" },
];

function world() {
	const db = fakeTables({
		livestream_playlists: [
			{
				id: "pl1",
				user_id: USER,
				name: "Stream",
				loop: false,
				settings: structuredClone(SETTINGS),
				now_playing_item_id: null,
				now_playing_slot_index: 0,
				playhead_sec: 0,
				skip_epoch: 0,
			},
		],
		pipeline_configs: [structuredClone(PIPELINE), structuredClone(OTHER_PIPELINE)],
		pipeline_queue: structuredClone(QUEUE),
	});
	// biome-ignore lint/suspicious/noExplicitAny: a fake tool context
	const ctx = { supabase: db.client, userId: USER } as any;
	return { db, ctx };
}

async function said(run: () => Promise<unknown>): Promise<unknown> {
	try {
		return { ok: await run() };
	} catch (e) {
		const err = e as { message?: string; status?: number };
		return { error: err.message ?? String(e), status: err.status ?? null };
	}
}

/** Everything playlists.ts answers for the playlist above, as plain JSON. */
export async function answers(): Promise<Record<string, unknown>> {
	const { ctx, db } = world();
	const pl = await getPlaylistForUser(ctx, "pl1");
	const loaded = await loadGroupRows(ctx, pl.parsed);
	const out: Record<string, unknown> = {
		incoming: await assertIncomingItems(ctx, INCOMING),
		refused: await Promise.all(REFUSED_INCOMING.map((raw) => said(() => assertIncomingItems(ctx, [raw])))),
		groupRows: { rows: loaded.rows, missing: [...loaded.missing].sort() },
		list: await listPlaylistItems(ctx, "pl1"),
		listWithPreview: await listPlaylistItems(ctx, "pl1", { previewItemId: "g-rows" }),
		slots: await resolvePlaySlots(ctx, pl),
		sync: await syncPayload(ctx, "pl1"),
		convert: {
			missingItem: await said(() => convertPlaylistItem(ctx, "pl1", "nope")),
			localAlready: await said(() => convertPlaylistItem(ctx, "pl1", "g-local")),
			localNoTemplate: await said(() => convertPlaylistItem(ctx, "pl1", "g-local-empty")),
			sourceNoUrl: await said(() => convertPlaylistItem(ctx, "pl1", "s-empty")),
			sourceFileGone: await said(() => convertPlaylistItem(ctx, "pl1", "s-file-gone")),
			audio: await said(() => convertPlaylistItem(ctx, "pl1", "s-audio")),
		},
		fork: {
			source: await said(() => forkPlaylistGroup(ctx, "pl1", "s-url")),
			missingItem: await said(() => forkPlaylistGroup(ctx, "pl1", "nope")),
			groupGone: await said(() => forkPlaylistGroup(ctx, "pl1", "g-gone")),
		},
	};
	// None of the calls above writes: the stored settings are as they were.
	out.storedUnchanged = JSON.stringify((db.tables.livestream_playlists[0] as { settings: unknown }).settings) === JSON.stringify(SETTINGS);
	return JSON.parse(JSON.stringify(out));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	answers().then((a) => process.stdout.write(`${JSON.stringify(a, null, "\t")}\n`));
}
