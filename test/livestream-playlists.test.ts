/**
 * Playlist helpers: URL pick, membership reorder, user_id scope.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaColumn, schemaColumns, schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import {
	sameMembership,
	videoUrlForQueueItem,
} from "../lib/livestream/playlists";

test("trimmed_video_url wins over source_video_url", () => {
	assert.equal(
		videoUrlForQueueItem({
			trimmed_video_url: "https://x/t.mp4",
			source_video_url: "https://x/s.mp4",
		}),
		"https://x/t.mp4",
	);
	assert.equal(
		videoUrlForQueueItem({ trimmed_video_url: "", source_video_url: "https://x/s.mp4" }),
		"https://x/s.mp4",
	);
	assert.equal(videoUrlForQueueItem({}), null);
});

test("reorder membership must match exactly (multiset)", () => {
	assert.equal(sameMembership(["a", "b"], ["b", "a"]), true);
	assert.equal(sameMembership(["a", "a", "b"], ["a", "b", "a"]), true);
	assert.equal(sameMembership(["a", "b"], ["a"]), false);
	assert.equal(sameMembership(["a", "b"], ["a", "c"]), false);
});

test("the playlist tables deny direct client access, and no stream key is stored", () => {
	for (const table of [
		"livestream_playlists",
		"livestream_playlist_items",
		"livestream_user_state",
	]) {
		const sql = schemaTableStatements(table);
		assert.ok(schemaHasRls(table), `row level security on ${table}`);
		assert.match(
			sql,
			new RegExp(`CREATE POLICY "${table}_deny_all" ON "public"\\."${table}" TO "anon", "authenticated" USING \\(false\\) WITH CHECK \\(false\\);`),
		);
		assert.doesNotMatch(sql, /rtmp/i);
	}
	assert.ok(schemaColumns("worker_instances").includes("livestream_mode"));
	assert.doesNotMatch(schemaTableStatements("worker_instances"), /rtmp/i);
	assert.match(
		schemaTableStatements("livestream_playlist_items"),
		/FOREIGN KEY \("queue_item_id"\) REFERENCES "public"\."pipeline_queue"\("id"\)/,
	);
});

test("the playlist row carries its settings and playhead", () => {
	assert.match(schemaColumn("livestream_playlists", "settings"), /^"settings" "jsonb" /);
	const columns = schemaColumns("livestream_playlists");
	assert.ok(columns.includes("now_playing_item_id"));
	assert.ok(columns.includes("skip_epoch"));
});

test("user playlist MCP tools do not pushSync or take queueItemIds", () => {
	const src = readFileSync("lib/mcp/tools/livestream.ts", "utf8");
	const addStart = src.indexOf('name: "livestream_playlist_add"');
	const addEnd = src.indexOf('name: "livestream_obs_link"');
	const addBlock = src.slice(addStart, addEnd);
	assert.match(addBlock, /kind:source/);
	assert.match(addBlock, /account_upload_link/);
	assert.doesNotMatch(addBlock, /queueItemIds/);
	assert.doesNotMatch(addBlock, /pushSync/);
	const removeBlock = src.slice(
		src.indexOf('name: "livestream_playlist_remove"'),
		src.indexOf('name: "livestream_playlist_reorder"'),
	);
	assert.doesNotMatch(removeBlock, /pushSync/);
	const reorderBlock = src.slice(
		src.indexOf('name: "livestream_playlist_reorder"'),
		src.indexOf('name: "livestream_obs_link"'),
	);
	assert.doesNotMatch(reorderBlock, /pushSync/);
	assert.match(src, /name: "livestream_obs_link"/);
	const api = readFileSync("app/api/livestream-playlists/route.ts", "utf8");
	assert.match(api, /op === "convert"/);
	assert.match(api, /convertPlaylistItem/);
	assert.match(api, /op === "restart"/);
	assert.match(api, /enabled:/);
	assert.match(api, /resolvePlaySlots/);
	assert.match(api, /get\("items"\) === "1"/);
	assert.match(api, /livestreamPollMs/);
	const drawer = readFileSync(
		"packages/actioneditor-editor/editor/LivestreamDetailDrawer.tsx",
		"utf8",
	);
	assert.match(drawer, /livestreamPollMs/);
	assert.match(drawer, /items=1/);
	assert.doesNotMatch(drawer, /streamOn \? 2000 : 10_000/);
});

test("OBS player idles when the livestream is off", () => {
	const player = readFileSync("app/(embeds)/live/obs/player/obs-playlist-player.tsx", "utf8");
	assert.match(player, /IDLE_POLL_MS/);
	assert.match(player, /t\("off"\)/);
	const copy = JSON.parse(readFileSync("lib/i18n/messages/en/publicPages.json", "utf8"));
	assert.equal(copy.obsPlayer.off, "Livestream is off");
	assert.match(player, /idleImageUrl/);
	assert.match(player, /sessionEpoch/);
	assert.match(player, /slotIndexAfterEnded/);
	assert.match(player, /videoBRef/);
	assert.match(player, /templateCache/);
	const state = readFileSync("app/api/live/obs/state/route.ts", "utf8");
	assert.match(state, /syncLivestreamClock/);
	assert.match(state, /livestreamPollMs/);
	assert.match(state, /if \(pl.parsed.enabled\)/);
	assert.match(state, /body.slots = await resolvePlaySlots/);
});

test("skill documents OBS default and local-file upload-link path", () => {
	const skill = readFileSync("docs/mcp/livestream.md", "utf8");
	assert.match(skill, /livestream_obs_link/);
	assert.match(skill, /account_upload_link/);
	assert.match(skill, /pipelineId.*fileId/);
	assert.doesNotMatch(skill, /queueItemId/);
	assert.match(skill, /every non-`ignored` merge row/);
});
