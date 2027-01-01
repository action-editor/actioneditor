/**
 * Videos made on a computer, posted through an account: To review as files in
 * the desktop library (both origins and the AWS machine see them), the AWS
 * machine sending one to its account's review queue, and the queue row
 * queue_add_video makes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanDiskPost, DiskLibrary } from "../lib/desktop/node/library";
import { deviceQueueRow, isHostedVideoUrl } from "../lib/mcp/tools/queue-add-video";
import { PIPELINE_BUNDLE_FORMAT, PIPELINE_BUNDLE_VERSION, readPipelineManifest } from "../lib/pipeline/bundle/format";
import { footageGapsFromSocialMeta } from "../lib/render/gate";
import { createConnections } from "../workers/gpu-panel/connections.mjs";
import { sendRouteFor } from "../packages/actioneditor-editor/services/send-post-to-account";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "posts-"));
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a post's details are cleaned; a post without a usable id is refused", () => {
	assert.equal(cleanDiskPost({ id: "../x" }, 1), null);
	assert.equal(cleanDiskPost(null, 1), null);
	const p = cleanDiskPost(
		{ id: "lpost_abc123", pipelineId: "lpipe_1", title: "Hi", hashtags: ["#a", 3, "#b"], status: "nope", durationSec: -1, width: 1080, ratioId: "9:16" },
		5,
	);
	assert.deepEqual(p, {
		id: "lpost_abc123",
		pipelineId: "lpipe_1",
		title: "Hi",
		description: "",
		hashtags: ["#a", "#b"],
		status: "review",
		createdAt: 5,
		updatedAt: 5,
		ratioId: "9:16",
		width: 1080,
	});
});

test("To review is files: the MP4 is named after the title and follows it; removing moves it aside", () => {
	const root = tmp();
	const lib = new DiskLibrary(root);
	assert.deepEqual(lib.listPosts(), []);
	assert.equal(lib.postVideoPartialPath("lpost_nothere"), null);
	assert.ok(lib.writePost({ id: "lpost_000001", pipelineId: "lpipe_1", title: "Remote: Team/Habits", createdAt: 10 }, 10));
	const partial = lib.postVideoPartialPath("lpost_000001");
	assert.ok(partial);
	fs.writeFileSync(partial as string, "mp4-bytes");
	const done = lib.finishPostVideo("lpost_000001", 11);
	assert.equal(done?.file, "Remote Team Habits (000001).mp4");
	assert.equal(fs.readFileSync(path.join(root, "To review", "Remote Team Habits (000001).mp4"), "utf8"), "mp4-bytes");

	// A new title renames the file; the creation time and the file stay.
	const renamed = lib.writePost({ id: "lpost_000001", pipelineId: "lpipe_1", title: "Habits", hashtags: ["#x"], sentToQueueId: "q1" }, 20);
	assert.equal(renamed?.file, "Habits (000001).mp4");
	assert.equal(renamed?.createdAt, 10);
	assert.ok(fs.existsSync(path.join(root, "To review", "Habits (000001).mp4")));
	assert.equal(lib.postVideo("lpost_000001")?.size, 9);
	// An edit that does not name sentToQueueId keeps it.
	assert.equal(lib.writePost({ id: "lpost_000001", pipelineId: "lpipe_1", title: "Habits" }, 21)?.sentToQueueId, "q1");

	lib.writePost({ id: "lpost_000002", pipelineId: "lpipe_2", title: "Second", createdAt: 30 }, 30);
	assert.deepEqual(lib.listPosts().map((p) => p.id), ["lpost_000002", "lpost_000001"]);
	// A video deleted outside the app is listed without one.
	fs.rmSync(path.join(root, "To review", "Habits (000001).mp4"));
	assert.equal(lib.listPosts().find((p) => p.id === "lpost_000001")?.file, undefined);

	assert.equal(lib.removePost("lpost_000002", 40), true);
	assert.deepEqual(lib.listPosts().map((p) => p.id), ["lpost_000001"]);
	assert.ok(fs.readdirSync(path.join(root, ".removed", "To review")).some((n) => n.endsWith("lpost_000002.json")));
	assert.equal(lib.removePost("lpost_000002"), false);
});

test("a video sent by its row's name keeps it on the board, and out of the post", () => {
	const row = deviceQueueRow({ userId: "u1", pipelineId: "p1", videoUrl: "https://cdn/x.mp4", title: "row 1", description: "Corner coffee wins.", hashtags: [] });
	assert.equal(row.clip_title, "row 1");
	assert.equal((row.social_meta as { platforms: Array<{ title: string }> }).platforms[0].title, "");
});

test("a video sent to the account keeps its note about missing footage", () => {
	const gaps = [{ fromSec: 3, toSec: 6 }];
	const row = (footageGaps: unknown) => deviceQueueRow({ userId: "u", pipelineId: "p", videoUrl: "https://cdn/x.mp4", title: "T", description: "", hashtags: [], footageGaps });
	assert.deepEqual(footageGapsFromSocialMeta(row(gaps).social_meta), gaps);
	assert.deepEqual(footageGapsFromSocialMeta(row([{ fromSec: 6, toSec: 3 }, null, "x"]).social_meta), []);
	// Both ways there carry it: the signed-in page and the AWS machine, and a pipeline's zip.
	assert.match(read("packages/actioneditor-editor/services/send-post-to-account.ts"), /footageGaps: post\.footageGaps/);
	assert.match(read("workers/aws/editor/server.ts"), /footageGaps: Array\.isArray\(copy\.footageGaps\)/);
	const zip = { format: PIPELINE_BUNDLE_FORMAT, version: PIPELINE_BUNDLE_VERSION, name: "P", generationSettings: {}, files: [], templates: [], posts: [{ dir: "posts/0/", title: "T", createdAt: 1, footageGaps: gaps }] };
	assert.deepEqual(readPipelineManifest(JSON.stringify(zip)).posts[0].footageGaps, gaps);
});

test("queue_add_video makes a review row whose copy every network falls back to", () => {
	const row = deviceQueueRow({
		userId: "u1",
		pipelineId: "p1",
		videoUrl: "https://cdn/x.mp4",
		title: "T",
		description: "D",
		hashtags: ["#One", "two", "one"],
		durationSec: 15,
		ratioId: "9:16",
	});
	assert.equal(row.status, "reviewing");
	assert.equal(row.pipeline_id, "p1");
	assert.equal(row.trimmed_video_url, "https://cdn/x.mp4");
	assert.equal(row.end_sec, 15);
	const meta = row.social_meta as { platforms: Array<{ platform: string; title: string; description: string; tags: string[] }>; source: string };
	assert.equal(meta.source, "device");
	assert.equal(meta.platforms.length, 1);
	assert.equal(meta.platforms[0].title, "T");
	assert.equal(meta.platforms[0].description, "D");
	assert.equal(meta.platforms[0].tags.length, 2);
	assert.equal("render_check" in (row.social_meta as object), false);
	assert.equal(isHostedVideoUrl("https://cdn/x.mp4"), true);
	assert.equal(isHostedVideoUrl("http://cdn/x.mp4"), false);
	assert.equal(isHostedVideoUrl("https://127.0.0.1:9/x.mp4"), false);
	assert.equal(isHostedVideoUrl("blob:https://x/1"), false);
});

test("who can send: the AWS machine's account, else a signed-in session; a guest cannot", () => {
	assert.equal(sendRouteFor({ guest: true, machineCanSend: true }), "machine");
	assert.equal(sendRouteFor({ guest: false, machineCanSend: false }), "session");
	assert.equal(sendRouteFor({ guest: true, machineCanSend: false }), null);
});

test("the AWS machine sends a video to its account's review queue with the permanent copy's address", async () => {
	const tools: Array<{ name: string; arguments: Record<string, unknown> }> = [];
	const fetchImpl = async (url: string, init: RequestInit = {}) => {
		if (url.endsWith("/api/oauth/register")) return Response.json({ client_id: "cl_1" }, { status: 201 });
		if (url.endsWith("/api/oauth/token")) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
		if (url.endsWith("/api/mcp")) {
			const { params } = JSON.parse(String(init.body));
			tools.push(params);
			const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } });
			if (params.name === "source_upload_url") return reply({ uploadUrl: "https://store/put", fileUrl: "https://store/staging.mp4", projectId: "p1" });
			if (params.name === "source_add_from_url") return reply({ item: { id: "m1", url: "https://cdn/permanent.mp4" }, hosted: true });
			if (params.name === "queue_add_video") return reply({ item: { id: "q9", status: "reviewing" }, pipelineId: "pl1", pipelineName: "From my computer" });
		}
		if (url === "https://store/put") return new Response("", { status: 200 });
		throw new Error(`unexpected ${url}`);
	};
	const c = createConnections(tmp(), { fetchImpl: fetchImpl as typeof fetch, origin: "https://www.actioneditor.com" });
	const file = path.join(tmp(), "v.mp4");
	fs.writeFileSync(file, "video");
	await assert.rejects(
		c.sendToReview({ filePath: file, name: "v.mp4", type: "video/mp4", title: "T", description: "D", hashtags: [] }),
		/Sign in with Action Editor/,
	);
	const to = new URL(await c.actionEditorStart("https://1.2.3.4/__ae/connect/actioneditor/callback"));
	await c.actionEditorFinish(new URLSearchParams({ state: to.searchParams.get("state") || "", code: "c" }));
	const sent = await c.sendToReview({ filePath: file, name: "v.mp4", type: "video/mp4", title: "T", description: "D", hashtags: ["#a"], durationSec: 15, ratioId: "9:16", footageGaps: [{ fromSec: 3, toSec: 6 }] });
	assert.equal(sent.queueItemId, "q9");
	assert.equal(sent.pipelineName, "From my computer");
	const queued = tools.find((t) => t.name === "queue_add_video");
	assert.deepEqual(queued?.arguments, {
		videoUrl: "https://cdn/permanent.mp4",
		title: "T",
		description: "D",
		hashtags: ["#a"],
		durationSec: 15,
		ratioId: "9:16",
		footageGaps: [{ fromSec: 3, toSec: 6 }],
	});
});

test("the bridges carry the To review calls: desktop preload, AWS allow-list and script", () => {
	const preload = read("desktop/src/preload.ts");
	for (const ch of ["posts-list", "post-write", "post-video-upload-url", "post-remove"]) {
		assert.match(preload, new RegExp(`desktop:library-${ch}`));
		assert.match(read("desktop/src/library.ts"), new RegExp(`on\\(\\s*"${ch}"`));
		assert.match(read("workers/aws/editor/bridge.ts"), new RegExp(`"library-${ch}"`));
	}
	assert.match(read("workers/aws/editor/bridge.ts"), /sendToReview: async/);
	assert.match(read("workers/aws/editor/server.ts"), /p === "\/__ae\/review"/);
});

test("queue_add_post makes image and text-only review rows that post as what they are", async () => {
	const { queuePostRow } = await import("../lib/mcp/tools/queue-add-video");
	const { postKindOf } = await import("../lib/posting/post-kind");
	const { resolvePost } = await import("../lib/posting/resolve-post");
	const text = queuePostRow({ userId: "u", pipelineId: "p", kind: "text", mediaUrl: "https://ignored.example.com/a.png", caption: "Launch day\nmore", hashtags: ["#news"] });
	assert.equal(text.status, "reviewing");
	assert.equal(text.source_video_url, "");
	assert.equal(postKindOf(text as never), "text");
	const textPost = resolvePost(text as never, "x", {});
	assert.equal(textPost.media.length, 0);
	assert.equal(textPost.caption, "Launch day\nmore\n\n#news");
	const image = queuePostRow({ userId: "u", pipelineId: "p", kind: "image", mediaUrl: "https://cdn.example.com/upload/abc" });
	assert.equal(image.trimmed_video_url, undefined, "an image is not a rendered video, so no QC runs on it");
	assert.equal(resolvePost(image as never, "instagram", {}).media[0]?.kind, "image");
	const video = queuePostRow({ userId: "u", pipelineId: "p", kind: "video", mediaUrl: "https://cdn.example.com/a.mp4", title: "T" });
	assert.equal(video.trimmed_video_url, "https://cdn.example.com/a.mp4");
	assert.equal(video.clip_title, "T");
});
