import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	COCO_80_LABELS,
	cocoLabelForObjectName,
	filterCocoLabels,
	isCocoLabel,
} from "../lib/source/vision/coco-labels";
import {
	appearanceCrop,
	FACE_DIM,
	faceRowAllowed,
	cosineSimilarity,
	l2Normalize,
	meanVector,
	unionFindClusters,
} from "../lib/source/vision/math";
import {
	sanitizeAppearanceRows,
	sanitizeFaceRows,
	selectRowsForFiles,
} from "../lib/source/vision/persist";
import { isAudioOnlyFile } from "../lib/source/vision/files";
import { sortByVisionCluster } from "../lib/source/vision/sort";
import {
	clusterKey,
	entityFileId,
	entityIdFromFileId,
	isEntityVisionProvider,
	resolveEntityIndexFiles,
} from "../lib/source/vision/entity-refs";
import {
	squareFaceCrop,
	yolosObjectsFromLogits,
} from "../workers/ai-image-video/src/vision-index.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("YOLOS keeps a negative logit when softmax says person", () => {
	const numClasses = 92;
	const data = new Float32Array(numClasses * 2);
	data.fill(-20);
	// Query 0: person at a negative logit. Sigmoid(-4.35) is about 0.013.
	data[1] = -4.35;
	data[91] = -12;
	// Query 1: the no-object class wins.
	data[numClasses + 91] = 4;
	data[numClasses + 1] = -4;
	const boxes = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.1, 0.1, 0.1, 0.1]);
	const hits = yolosObjectsFromLogits(
		{ data, dims: [1, 2, numClasses] },
		{ data: boxes },
		1000,
		500,
	);
	assert.equal(hits.length, 1);
	assert.equal(hits[0].label, "person");
	assert.ok(hits[0].score > 0.9);
	assert.equal(hits[0].box.x, 250);
	assert.equal(hits[0].box.y, 125);
	assert.equal(hits[0].box.width, 500);
	assert.equal(hits[0].box.height, 250);

	const bus = new Float32Array(numClasses);
	bus.fill(-20);
	bus[6] = -2;
	bus[91] = -12;
	const busHits = yolosObjectsFromLogits(
		{ data: bus, dims: [1, 1, numClasses] },
		{ data: new Float32Array([0.5, 0.5, 0.5, 0.5]) },
		100,
		100,
	);
	assert.equal(busHits[0].label, "bus");

	const phone = new Float32Array(numClasses);
	phone.fill(-20);
	phone[77] = 0;
	const phoneHits = yolosObjectsFromLogits(
		{ data: phone, dims: [1, 1, numClasses] },
		{ data: new Float32Array([0.5, 0.5, 0.2, 0.2]) },
		100,
		100,
	);
	assert.equal(phoneHits[0].label, "cell phone");

	// About 0.83 against "no object": the hand-as-phone hits on a bus frame.
	const weakPhone = new Float32Array(numClasses);
	weakPhone.fill(-20);
	weakPhone[77] = 0;
	weakPhone[91] = -1.6;
	const weak = { data: weakPhone, dims: [1, 1, numClasses] };
	const weakBox = { data: new Float32Array([0.5, 0.5, 0.2, 0.2]) };
	assert.equal(yolosObjectsFromLogits(weak, weakBox, 100, 100).length, 0);
	assert.equal(yolosObjectsFromLogits(weak, weakBox, 100, 100, 0.5).length, 1);

	const background = new Float32Array(numClasses);
	background.fill(-20);
	background[0] = 5;
	assert.equal(
		yolosObjectsFromLogits(
			{ data: background, dims: [1, 1, numClasses] },
			{ data: new Float32Array([0.5, 0.5, 0.2, 0.2]) },
			100,
			100,
		).length,
		0,
	);
});

test("a face crop is square and stays inside the frame", () => {
	const face = { x: 912, y: 408, width: 96, height: 144 };
	const crop = squareFaceCrop(face, 1920, 1080);
	assert.equal(crop.width, crop.height);
	assert.ok(crop.x <= face.x && crop.x + crop.width >= face.x + face.width);
	const edge = squareFaceCrop({ x: 1900, y: 1060, width: 40, height: 40 }, 1920, 1080);
	assert.ok(edge.x + edge.width <= 1920 && edge.y + edge.height <= 1080);
});

test("rematch reads every embedding row, not PostgREST's first 1000", async () => {
	const rows = Array.from({ length: 2725 }, (_, i) => ({
		provider: "HighLevel",
		provider_file_id: i < 2500 ? "other" : "mine",
		t_sec: i,
	}));
	const calls: Array<{ ids: string[]; from: number; to: number }> = [];
	const fake = {
		from() {
			const q: { ids: string[] } = { ids: [] };
			const chain = {
				select: () => chain,
				in: (_col: string, ids: string[]) => {
					q.ids = ids;
					return chain;
				},
				order: () => chain,
				range: async (from: number, to: number) => {
					calls.push({ ids: q.ids, from, to });
					const hits = rows.filter((r) => q.ids.includes(r.provider_file_id));
					return { data: hits.slice(from, Math.min(to + 1, from + 1000)), error: null };
				},
			};
			return chain;
		},
	};
	const mine = await selectRowsForFiles(
		fake as never,
		"source_face_embeddings",
		"*",
		["mine"],
	);
	assert.equal(mine.length, 225, "only the requested file, all of its rows");
	const both = await selectRowsForFiles(
		fake as never,
		"source_face_embeddings",
		"*",
		["other", "mine", "mine"],
	);
	assert.equal(both.length, 2725, "pages past the 1000-row cap");
	assert.ok(calls.some((c) => c.from === 2000));
});

test("COCO allowlist is 80 classes and rejects custom products", () => {
	assert.equal(COCO_80_LABELS.length, 80);
	assert.ok(isCocoLabel("person"));
	assert.ok(isCocoLabel("Car"));
	assert.equal(cocoLabelForObjectName("wine_glass"), "wine glass");
	assert.equal(cocoLabelForObjectName("Acme bottle"), null);
	assert.deepEqual(filterCocoLabels(["Person", "logo", "car", "car"]), [
		"person",
		"car",
	]);
});

test("face path requires a face crop, not a full-frame 112 shortcut", () => {
	const emb = new Array(FACE_DIM).fill(0.01);
	assert.equal(
		faceRowAllowed({
			box: { x: 0, y: 0, width: 640, height: 360 },
			embedding: emb,
			frameWidth: 640,
			frameHeight: 360,
		}),
		false,
	);
	assert.equal(
		faceRowAllowed({
			box: { x: 80, y: 40, width: 120, height: 140 },
			embedding: emb,
			frameWidth: 640,
			frameHeight: 360,
		}),
		true,
	);
	assert.equal(
		sanitizeFaceRows([
			{
				tSec: 0,
				box: { x: 0, y: 0, width: 640, height: 360 },
				embedding: emb,
				frameWidth: 640,
				frameHeight: 360,
			},
		]).length,
		0,
	);
});

test("appearance still writes when det finds nothing", () => {
	const box = appearanceCrop({
		personBox: null,
		blobBox: null,
		frameWidth: 1920,
		frameHeight: 1080,
	});
	assert.deepEqual(box, { x: 0, y: 0, width: 1920, height: 1080 });
	const person = appearanceCrop({
		personBox: { x: 10, y: 10, width: 200, height: 400 },
		frameWidth: 1920,
		frameHeight: 1080,
	});
	assert.equal(person.width, 200);
	const emb = new Array(384).fill(0.02);
	assert.equal(
		sanitizeAppearanceRows([{ tSec: 0, box, embedding: emb }]).length,
		1,
	);
	assert.equal(sanitizeAppearanceRows([]).length, 0);
});

test("cluster sort keeps leftovers last and similar files together", () => {
	const items = [
		{ provider: "HighLevel", fileId: "c", name: "c.mp4" },
		{ provider: "HighLevel", fileId: "a", name: "a.mp4" },
		{ provider: "HighLevel", fileId: "b", name: "b.mp4" },
	];
	const sorted = sortByVisionCluster(
		items,
		(i) => i,
		[
			{ provider: "HighLevel", fileId: "b", status: "done", segmentStatus: "none", labels: [], clusterId: "p:1" },
			{ provider: "HighLevel", fileId: "a", status: "done", segmentStatus: "none", labels: [], clusterId: "p:1" },
			{ provider: "HighLevel", fileId: "c", status: "none", segmentStatus: "none", labels: [], clusterId: null },
		],
	);
	assert.deepEqual(
		sorted.map((i) => i.fileId),
		["a", "b", "c"],
	);
});

test("audio-only files are skipped", () => {
	assert.equal(
		isAudioOnlyFile({ provider: "HighLevel", fileId: "1", contentType: "audio/mpeg" }),
		true,
	);
	assert.equal(
		isAudioOnlyFile({ provider: "HighLevel", fileId: "2", contentType: "video/mp4" }),
		false,
	);
});

test("cosine and union-find cluster nearby embeddings", () => {
	const a = l2Normalize([1, 0, 0]);
	const b = l2Normalize([0.99, 0.01, 0]);
	const c = l2Normalize([0, 1, 0]);
	assert.ok(cosineSimilarity(a, b) > 0.9);
	const ids = unionFindClusters([a, b, c], 0.9);
	assert.equal(ids[0], ids[1]);
	assert.notEqual(ids[0], ids[2]);
	assert.equal(meanVector([a, a]).length, 3);
});

test("sidecar wiring names source_index_vision next to compare", () => {
	const features = read("lib/fleet/features.ts");
	assert.match(features, /source_index_vision/);
	assert.match(features, /vision-index": "vision_index"/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /source_index_vision/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /\/control\/vision-index/);
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /dinov2-small/);
	assert.match(plan, /yolos-tiny/);
	assert.match(plan, /Ultralytics/);
	const tools = read("lib/mcp/tools/source-vision.ts");
	assert.match(tools, /source_find_character/);
	assert.match(tools, /source_list_objects/);
	assert.match(tools, /source_list_characters/);
	assert.match(tools, /source_files_for_avatar/);
	assert.match(tools, /source_files_for_object/);
	const jobs = read("app/api/worker/jobs/route.ts");
	assert.match(jobs, /persistVisionIndexResult/);
	assert.match(jobs, /persistVisionIndexChunk/);
	assert.match(jobs, /finishChunkedVisionIndex/);
	const index = read("workers/ai-image-video/src/vision-index.mjs");
	assert.match(index, /CHUNK_STILLS = 24/);
	assert.match(index, /replace: !replaced/);
	const enqueue = read("lib/source/vision/enqueue.ts");
	assert.match(enqueue, /isContainerFallbackEnabled/);
	const sel = read("lib/mcp/tools/sources.ts");
	assert.doesNotMatch(sel, /enqueueSourceVisionIndex/, "selecting a file starts no index");
	const overlay = read("packages/actioneditor-editor/editor/SourceObjectOverlay.tsx");
	assert.match(overlay, /createObjectDetector/);
	const sync = read("scripts/sync-extension-assets.mjs");
	assert.match(sync, /efficientdet_lite0/);
	const persist = read("lib/source/vision/persist.ts");
	assert.match(persist, /avatar_id:/);
	assert.match(persist, /source_object_file_matches/);
	assert.match(persist, /isEntityVisionProvider/);
	const queries = read("lib/source/vision/queries.ts");
	assert.match(queries, /userIndexedSourceKeys/);
	assert.match(queries, /isEntityVisionProvider\(provider\)/);
	const avatarsApi = read("app/api/avatars/[avatarId]/route.ts");
	// A save drops stale photo rows and starts no vision work; the button does.
	assert.match(avatarsApi, /syncEntityVisionOnSave/);
	assert.doesNotMatch(avatarsApi, /enqueueEntityVisionLink/);
	// Nor does a save tag looks: that is the dialog's button too.
	for (const p of ["app/api/avatars/route.ts", "app/api/avatars/[avatarId]/route.ts"]) {
		assert.match(read(p), /if \(autoMediaAnalysisOn\(\)\) void enqueueAvatarLooksInspect\(/);
	}
	assert.equal((read("lib/mcp/tools/avatars.ts").match(/if \(autoMediaAnalysisOn\(\)\) void import\("@\/lib\/avatar\/looks"\)/g) ?? []).length, 2);
	const objectsApi = read("app/api/objects/[objectId]/route.ts");
	assert.match(objectsApi, /syncEntityVisionOnSave/);
	assert.doesNotMatch(objectsApi, /enqueueEntityVisionLink/);
	const entityApi = read("app/api/source-vision/entity/route.ts");
	assert.match(entityApi, /enqueueEntityVisionLink\(/);
	assert.match(entityApi, /assertAvatarAccess\(supabase, avatarId, userId, "owner"\)/);
	assert.match(entityApi, /assertObjectAccess\(supabase, objectId, userId, "owner"\)/);
	for (const dialog of ["AvatarEditorDialog", "ObjectEditorDialog"]) {
		assert.match(read(`packages/actioneditor-editor/editor/${dialog}.tsx`), /<EntityVisionIndexButton/);
	}
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /searchHits/);
	assert.match(tab, /browseItems/);
});

test("entity file ids encode the avatar/object uuid", () => {
	const id = entityFileId("av-1", "https://cdn.test/a.jpg");
	assert.equal(entityIdFromFileId(id), "av-1");
	assert.equal(id, entityFileId("av-1", "https://cdn.test/a.jpg"), "the same media keeps its id");
	assert.notEqual(id, entityFileId("av-1", "https://cdn.test/b.jpg"));
	assert.equal(entityIdFromFileId("av-1::2"), "av-1");
	assert.equal(isEntityVisionProvider("avatar"), true);
	assert.equal(isEntityVisionProvider("HighLevel"), false);
	assert.equal(clusterKey("avatar", "av-1::0", 0), "avatar:av-1::0:0");
	assert.notEqual(
		clusterKey("avatar", "av-1::0", 0),
		clusterKey("avatar", "av-2::0", 0),
	);
});

test("Appears-in lists stay on the viewer's indexed sources", () => {
	const queries = read("lib/source/vision/queries.ts");
	assert.match(queries, /userIndexedSourceKeys/);
	assert.match(queries, /if \(!mine.has/);
	assert.match(queries, /isEntityVisionProvider\(provider\)\) continue/);
	assert.match(queries, /\.in\("provider_file_id", fileIds\)/);
	assert.match(queries, /\.in\("from_file_id", fileIds\)/);
	assert.match(queries, /\.in\("to_file_id", fileIds\)/);
	const hook = read("packages/actioneditor-editor/editor/use-source-vision.ts");
	assert.match(hook, /visionProgress\(visionPasses\(s\)\)\.phase !== "running"/);
});

test("a running vision row only counts while a live job holds that file", async () => {
	const { indexSettled, liveJobFileKeys } = await import(
		"../lib/source/vision/enqueue"
	);
	const live = liveJobFileKeys(
		[
			{ tool: "source_index_vision", args: { files: [{ provider: "SharedStorage", fileId: "a" }] } },
			{ tool: "source_index_segments", args: { files: [{ provider: "SharedStorage", fileId: "b" }] } },
			{ tool: "source_index_vision", args: { files: "bad" } },
		],
		"source_index_vision",
	);
	assert.deepEqual([...live], ["SharedStorage::a"]);
	assert.equal(indexSettled("done", "SharedStorage::z", live), true);
	assert.equal(indexSettled("running", "SharedStorage::a", live), true);
	assert.equal(indexSettled("running", "SharedStorage::b", live), false);
	assert.equal(indexSettled("failed", "SharedStorage::a", live), false);
	assert.equal(indexSettled(undefined, "SharedStorage::a", live), false);
});

test("a failed vision job marks its running rows failed", () => {
	// Worker errors, the stale reaper and cancel all go through one sync.
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /body\.status === "error" && row\?\.tool[\s\S]{0,200}syncDomainOnJobEnd\(/);
	const sync = read("lib/mcp/job-domain-sync.ts");
	assert.match(
		sync,
		/row\.tool === "source_index_vision"[\s\S]{0,300}markVisionError/,
	);
});

// ── Scene captions (source_index_moments) ───────────────────────────────────

type FakeCall = {
	table: string;
	op: "select" | "insert" | "upsert" | "update" | "delete" | "rpc";
	filters: Array<[string, string, unknown]>;
	payload?: unknown;
};

/**
 * A Supabase client that answers every query from `answer` and records it.
 * `log` gets "table:op" per query, beside whatever the test pushes.
 */
function fakeSupabase(answer: (call: FakeCall) => unknown, log: string[] = []) {
	const calls: FakeCall[] = [];
	const from = (table: string) => {
		const call: FakeCall = { table, op: "select", filters: [] };
		const result = () => {
			calls.push(call);
			log.push(`${table}:${call.op}`);
			const data = answer(call) ?? null;
			return { data, error: null, count: Array.isArray(data) ? data.length : null };
		};
		const builder: Record<string, unknown> = {};
		const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
			fn(...a);
			return builder;
		};
		Object.assign(builder, {
			select: chain(() => {}),
			insert: chain((payload) => Object.assign(call, { op: "insert", payload })),
			upsert: chain((payload) => Object.assign(call, { op: "upsert", payload })),
			update: chain((payload) => Object.assign(call, { op: "update", payload })),
			delete: chain(() => Object.assign(call, { op: "delete" })),
			eq: chain((column, value) => call.filters.push(["eq", String(column), value])),
			in: chain((column, value) => call.filters.push(["in", String(column), value])),
			like: chain(() => {}),
			order: chain(() => {}),
			range: chain(() => {}),
			limit: chain(() => {}),
			maybeSingle: () => Promise.resolve(result()),
			single: () => Promise.resolve(result()),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve(result()).then(resolve, reject),
		});
		return builder;
	};
	const rpc = (name: string, payload: unknown) => {
		const call: FakeCall = { table: `rpc:${name}`, op: "rpc", filters: [], payload };
		calls.push(call);
		log.push(`rpc:${name}`);
		return Promise.resolve({ data: 0, error: null });
	};
	return { client: { from, rpc } as never, calls };
}

const momentsUpdates = (calls: FakeCall[]) =>
	calls
		.filter((c) => c.table === "source_vision_index" && c.op === "update")
		.map((c) => {
			const p = c.payload as Record<string, unknown>;
			return {
				status: p.moments_status,
				model: p.moments_model,
				error: p.moments_error,
				ids: c.filters.find((f) => f[0] === "in")?.[2],
			};
		});

const visionRow = (fileId: string, moments: string) => ({
	provider: "SharedStorage",
	provider_file_id: fileId,
	status: "done",
	moments_status: moments,
	moments_model: null,
	moments_error: null,
});

test("the enqueue queues scene captions as a third job, after marking those files running", async () => {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	const log: string[] = [];
	const { client, calls } = fakeSupabase((call) => {
		if (call.table === "source_vision_index" && call.op === "select") {
			return [visionRow("a", "none"), visionRow("b", "done"), visionRow("c", "running"), visionRow("d", "running")];
		}
		if (call.table === "source_segment_index") {
			return ["a", "b", "c", "d"].map((id) => ({ provider: "SharedStorage", provider_file_id: id, status: "done", model: null }));
		}
		if (call.table === "mcp_jobs") {
			// c's moments job is alive; d's died, so its running row is stale.
			return [{ tool: "source_index_moments", args: { files: [{ provider: "SharedStorage", fileId: "c" }] } }];
		}
		return [];
	}, log);
	const dispatched: Array<Record<string, unknown>> = [];
	const file = (fileId: string) => ({ provider: "SharedStorage", fileId, url: `https://cdn.example.com/${fileId}.mp4`, name: `${fileId}.mp4`, contentType: "video/mp4" });
	const out = await enqueueSourceVisionIndex({
		supabase: client,
		userId: "u1",
		files: [file("a"), file("b"), file("c"), file("d")],
		browserOnly: true, speakers: false,
		dispatch: async (opts) => {
			log.push(`dispatch:${opts.tool}`);
			dispatched.push(opts as unknown as Record<string, unknown>);
			return { status: "running", jobId: `job-${opts.tool}` };
		},
	});
	assert.deepEqual(out, {
		available: true,
		status: "running",
		jobId: "job-source_index_moments",
		momentsJobId: "job-source_index_moments",
		indexed: 2,
	});
	assert.equal(dispatched.length, 1, "faces and sentence windows were done: only the captions are queued");
	const job = dispatched[0] as { tool: string; args: Record<string, unknown>; handoff: boolean; claimTimeoutMs: number; hardCapMs: number };
	assert.equal(job.tool, "source_index_moments");
	assert.equal(job.handoff, true);
	assert.equal(job.claimTimeoutMs, 0, "handed off at once: the other passes spent the request's wait");
	assert.equal(job.hardCapMs, 25 * 60_000);
	assert.equal(job.args.__tabOnly, true);
	assert.equal(job.args.preferContainer, true);
	assert.deepEqual(
		(job.args.files as Array<{ fileId: string }>).map((f) => f.fileId),
		["a", "d"],
		"done and live-held files are left alone",
	);
	assert.deepEqual((job.args.files as unknown[])[0], file("a"));
	assert.deepEqual(momentsUpdates(calls), [{ status: "running", model: undefined, error: null, ids: ["a", "d"] }]);
	const running = log.indexOf("source_vision_index:update");
	assert.ok(running >= 0 && running < log.indexOf("dispatch:source_index_moments"), "running is written before the job exists");
});

test("a tab-only press queues who is talking for the person's own tab", async () => {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	const answer = (call: FakeCall) => {
		if (call.table === "source_vision_index" && call.op === "select") return [visionRow("a", "done")];
		if (call.table === "source_segment_index") return [{ provider: "SharedStorage", provider_file_id: "a", status: "done", model: null }];
		return [];
	};
	const files = [{ provider: "SharedStorage", fileId: "a", url: "https://cdn.example.com/a.mp4", name: "a.mp4", contentType: "video/mp4" }];
	// The previewer's Reframe button: who is talking and nothing else.
	const { client } = fakeSupabase(answer);
	const dispatched: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const out = await enqueueSourceVisionIndex({
		supabase: client,
		userId: "u1",
		files,
		browserOnly: true,
		speakersOnly: true,
		trial: true,
		dispatch: async (opts) => {
			dispatched.push(opts as unknown as { tool: string; args: Record<string, unknown> });
			return { status: "running", jobId: `job-${opts.tool}` };
		},
	});
	assert.deepEqual(dispatched.map((d) => d.tool), ["source_index_speakers"]);
	assert.equal(out.status, "running");
	assert.equal(out.speakersJobId, "job-source_index_speakers");
	assert.equal(dispatched[0].args.__tabOnly, true, "no box is shown a tab-only account's job");
	assert.equal(dispatched[0].args.__trial, undefined, "work in the person's own tab spends no trial credit");
	// speakers: false still leaves it out.
	const off = fakeSupabase(answer);
	const none = await enqueueSourceVisionIndex({
		supabase: off.client,
		userId: "u1",
		files,
		browserOnly: true,
		captions: false,
		speakers: false,
		dispatch: async () => ({ status: "running", jobId: "x" }),
	});
	assert.equal(none.status, "skipped");
});

test("a box-bound segment pass leaves stills out; the face pass and a tab-only pass keep them", async () => {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	const { isImageFile } = await import("../lib/source/vision/files");
	assert.equal(isImageFile({ provider: "object", fileId: "o1::h", contentType: "image/jpeg" }), true);
	assert.equal(isImageFile({ provider: "x", fileId: "f", name: "FGE 600-Cherry-Front.JPG" }), true);
	assert.equal(isImageFile({ provider: "x", fileId: "f", url: "https://cdn.example.com/p.webp?sig=1" }), true);
	assert.equal(isImageFile({ provider: "x", fileId: "f", name: "poster.jpg", contentType: "video/mp4" }), false, "the type wins over the name");
	assert.equal(isImageFile({ provider: "x", fileId: "f", name: "clip.mp4" }), false);

	const video = { provider: "SharedStorage", fileId: "v", url: "https://cdn.example.com/v.mp4", name: "v.mp4", contentType: "video/mp4" };
	// A kit photo as resolveEntityIndexFiles lists it: no extension in the id, the type says what it is.
	const photo = { provider: "object", fileId: "o1::f8e9752e", url: "https://cdn.example.com/o1/front", name: "FGE 600-Cherry-Front.jpg", contentType: "image/jpeg" };
	const queued = async (browserOnly: boolean) => {
		const { client } = fakeSupabase(() => []);
		const byTool = new Map<string, string[]>();
		const env: Record<string, string> = { SALAD_FALLBACK_ENABLED: "1", WORKER_TOKEN_SECRET: "test-secret", FLEET_ENABLED: "1" };
		const before = Object.keys(env).map((k) => [k, process.env[k]] as const);
		Object.assign(process.env, env);
		try {
			await enqueueSourceVisionIndex({
				supabase: client,
				userId: "u1",
				files: [video, photo],
				browserOnly,
				captions: false,
				speakers: false,
				dispatch: async (opts) => {
					byTool.set(opts.tool, ((opts.args as { files: Array<{ fileId: string }> }).files ?? []).map((f) => f.fileId));
					return { status: "running", jobId: `job-${opts.tool}` };
				},
			});
		} finally {
			for (const [k, v] of before) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
		}
		return byTool;
	};
	const box = await queued(false);
	assert.deepEqual(box.get("source_index_vision"), ["v", "o1::f8e9752e"], "faces, objects and text read a photo");
	assert.deepEqual(box.get("source_index_segments"), ["v"], "no sentence windows for a still on a box");
	const tab = await queued(true);
	assert.deepEqual(tab.get("source_index_segments"), ["v", "o1::f8e9752e"], "a tab reads a still as one window");
});

test("captions: false queues no scene captions, and a moments job that does not start marks its files failed", async () => {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	const answer = (call: FakeCall) => {
		if (call.table === "source_vision_index" && call.op === "select") return [visionRow("a", "none")];
		if (call.table === "source_segment_index") return [{ provider: "SharedStorage", provider_file_id: "a", status: "done", model: null }];
		return [];
	};
	const files = [{ provider: "SharedStorage", fileId: "a", url: "https://cdn.example.com/a.mp4" }];
	let dispatches = 0;
	const off = fakeSupabase(answer);
	const skipped = await enqueueSourceVisionIndex({
		supabase: off.client,
		userId: "u1",
		files,
		browserOnly: true, speakers: false,
		captions: false,
		dispatch: async () => {
			dispatches += 1;
			return { status: "running", jobId: "x" };
		},
	});
	assert.deepEqual(skipped, { available: true, status: "skipped", skipped: 1 });
	assert.equal(dispatches, 0);
	assert.deepEqual(momentsUpdates(off.calls), []);

	for (const dispatch of [async () => ({ ok: false }), async () => Promise.reject(new Error("402"))]) {
		const on = fakeSupabase(answer);
		const out = await enqueueSourceVisionIndex({ supabase: on.client, userId: "u1", files, browserOnly: true, speakers: false, dispatch });
		assert.equal(out.momentsJobId, undefined);
		assert.notEqual(out.status, "running");
		assert.deepEqual(momentsUpdates(on.calls), [
			{ status: "running", model: undefined, error: null, ids: ["a"] },
			{ status: "failed", model: undefined, error: "moments index did not start", ids: ["a"] },
		]);
	}

	// Avatar and object photos get no captions.
	const entity = fakeSupabase((call) =>
		call.table === "source_vision_index" && call.op === "select"
			? [{ ...visionRow("av-1::0", "none"), provider: "avatar" }]
			: call.table === "source_segment_index"
				? [{ provider: "avatar", provider_file_id: "av-1::0", status: "done", model: null }]
				: [],
	);
	const photo = await enqueueSourceVisionIndex({
		supabase: entity.client,
		userId: "u1",
		files: [{ provider: "avatar", fileId: "av-1::0", url: "https://cdn.example.com/p.jpg" }],
		browserOnly: true, speakers: false,
		dispatch: async () => ({ status: "running", jobId: "x" }),
	});
	assert.equal(photo.status, "skipped");
});

test("timeline frames and saved moments round-trip, and the box's twin agrees", async () => {
	const ts = await import("../lib/source/vision/moments");
	const box = await import("../workers/ai-image-video/src/moments.mjs");
	const frames = [
		{ t: 2, description: " a beach ", imageUrl: "https://cdn.example.com/t2.jpg", structured: { caption: "a beach", setting: " shore ", mood: "calm", camera: "" } },
		{ t: 0.0004, description: "the start" },
		{ t: "7.5", description: "a time sent as text" },
		{ t: 9, description: "   " },
		{ t: 4, description: "a still too long to load", imageUrl: `https://cdn.example.com/${"a".repeat(2100)}.jpg` },
		{ t: 6, description: "first at 6" },
		{ t: 6, description: "second at 6", image_url: "https://cdn.example.com/t6.jpg" },
		{ t: 3, description: "a kit", structured: { caption: "a kit", people: [" Galileo ", ""], logos: ["Foldhome"], products: [], onScreenText: " Casita $60k " } },
		null,
	];
	for (const offset of [0, 12.5]) {
		const rows = ts.momentRowsFromFrames(frames, offset);
		assert.deepEqual(box.momentRowsFromFrames(frames, offset), rows, `the box makes the same rows at offset ${offset}`);
		assert.deepEqual(
			rows.map((r) => [r.tSec, r.kind, r.caption, r.stillUrl]),
			[
				[offset, "scene", "the start", null],
				[offset + 2, "scene", "a beach", "https://cdn.example.com/t2.jpg"],
				[offset + 3, "scene", "a kit", null],
				[offset + 4, "scene", "a still too long to load", null],
				[offset + 6, "scene", "second at 6", "https://cdn.example.com/t6.jpg"],
				[offset + 7.5, "scene", "a time sent as text", null],
			],
		);
		assert.equal(rows[1].setting, "shore");
		assert.equal(rows[1].camera, undefined);
		assert.equal(rows[1].structured, undefined, "nothing named, nothing kept");
		assert.deepEqual(rows[2].structured, { people: ["Galileo"], logos: ["Foldhome"], onScreenText: "Casita $60k" }, "names and text ride in structured");
		const back = ts.framesFromMoments(rows, offset);
		assert.deepEqual(box.framesFromMoments(rows, offset), back, "the box reads them back the same way");
		assert.deepEqual(back.map((f) => f.t), [0, 2, 3, 4, 6, 7.5]);
		assert.deepEqual(back[2].structured, { caption: "a kit", people: ["Galileo"], logos: ["Foldhome"], onScreenText: "Casita $60k" });
		assert.deepEqual(back[1], {
			t: 2,
			description: "a beach",
			imageUrl: "https://cdn.example.com/t2.jpg",
			structured: { caption: "a beach", setting: "shore", mood: "calm" },
		});
	}
	// A clip's frames: a moment before the clip starts is not one of its frames, and answers are not stills.
	const saved = [
		{ tSec: 10, kind: "scene" as const, caption: "before the clip" },
		{ tSec: 13, kind: "ask" as const, caption: "yes" },
		{ tSec: 14, kind: "caption" as const, caption: "a describe over stills" },
		{ tSec: 15.25, kind: "scene" as const, caption: "inside the clip", stillUrl: null },
	];
	assert.deepEqual(ts.framesFromMoments(saved, 12), [{ t: 3.25, description: "inside the clip", structured: { caption: "inside the clip" } }]);
	assert.deepEqual(box.framesFromMoments(saved, 12), ts.framesFromMoments(saved, 12));
	// A finished timeline keeps exactly the rows the runner saved as it went.
	const file = { provider: "HighLevel", fileId: "f1", tOffsetSec: 12.5 };
	const chunk = ts.momentsFromUnderstandResult({ clipTimeline: true, file }, { ok: true, frames });
	assert.deepEqual(chunk?.moments, ts.momentRowsFromFrames(frames, 12.5));
	assert.equal(chunk?.model, ts.DEFAULT_MOMENT_MODEL);
	assert.deepEqual(box.momentChunk(box.momentFile(file), frames), { provider: "HighLevel", fileId: "f1", model: box.MOMENT_MODEL, moments: chunk?.moments });
	assert.equal(box.MOMENT_MODEL, ts.DEFAULT_MOMENT_MODEL);
	assert.equal(box.momentChunk(file, [{ t: 1, description: " " }]), null);
	assert.equal(box.momentFile({ provider: "HighLevel" }), null);
	// A chunk from a request body is trimmed and capped.
	const many = Array.from({ length: ts.MAX_CHUNK_MOMENTS + 5 }, (_, i) => ({ tSec: i, caption: `c${i}` }));
	const body = ts.momentChunkFromBody({ provider: " HighLevel ", fileId: "f1", model: "qwen2.5-vl-3b", moments: many });
	assert.equal(body?.provider, "HighLevel");
	assert.equal(body?.moments.length, ts.MAX_CHUNK_MOMENTS);
	assert.equal(ts.momentChunkFromBody({ provider: "HighLevel", fileId: "f1" }), null, "a chunk names its model");
});

test("a box reads a file's moments only for a live job of its own that holds the file", async () => {
	const { workerMomentsRefusal } = await import("../lib/source/vision/moments");
	const ask = { provider: "HighLevel", fileId: "f1", instanceId: "clore-1" };
	const job = (over: Record<string, unknown> = {}) => ({
		tool: "source_index_moments",
		status: "running",
		instance_id: "clore-1",
		args: { files: [{ provider: "HighLevel", fileId: "f1" }] },
		...over,
	});
	assert.equal(workerMomentsRefusal(job(), ask), null);
	assert.equal(workerMomentsRefusal(job({ status: "pending", instance_id: null }), ask), null);
	assert.equal(workerMomentsRefusal(job({ tool: "media_understand", args: { clipTimeline: true, file: { provider: "HighLevel", fileId: "f1" } } }), ask), null);
	assert.equal(workerMomentsRefusal(null, ask)?.status, 404);
	assert.equal(workerMomentsRefusal(job({ status: "done" }), ask)?.status, 409, "a finished job reads nothing");
	assert.equal(workerMomentsRefusal(job({ tool: "source_index_vision" }), ask)?.status, 409, "the face index does not read moments");
	assert.equal(workerMomentsRefusal(job({ instance_id: "clore-2" }), ask)?.status, 409, "another box's job");
	assert.equal(workerMomentsRefusal(job(), { ...ask, fileId: "f2" })?.status, 409, "a file the job does not hold");
	assert.equal(workerMomentsRefusal(job(), { ...ask, provider: "SharedStorage" })?.status, 409);
	assert.equal(workerMomentsRefusal(job({ tool: "media_understand", args: { videoUrl: "https://cdn.example.com/a.mp4" } }), ask)?.status, 409, "an understand with no file");
	const route = read("app/api/worker/moments/route.ts");
	assert.match(route, /authenticateWorker\(req, supabase\)/);
	assert.match(route, /workerJobAccess\(who, job\) !== "ok"/);
	assert.match(route, /workerMomentsRefusal\(job,/);
	const tabRoute = read("app/api/source-vision/moments/route.ts");
	assert.match(tabRoute, /jobHoldingFile\(jobs \?\? \[\], provider, fileId, MOMENT_HOLDERS\)/);
});

test("a finished job saves what it saw: understand rows and scene lines, or each file's moments status", async () => {
	const { saveMomentsFromJob } = await import("../lib/source/vision/moments");
	const index = fakeSupabase((call) =>
		call.table === "source_vision_index" && call.op === "select"
			? ["a", "b", "c", "d"].map((id) => visionRow(id, "running"))
			: [],
	);
	const files = ["a", "b", "c", "d"].map((fileId) => ({ provider: "SharedStorage", fileId }));
	await saveMomentsFromJob(index.client, { tool: "source_index_moments", user_id: "u1", args: { files } }, {
		ok: true,
		model: "qwen2.5-vl-3b",
		files: [
			{ provider: "SharedStorage", fileId: "a", count: 12 },
			{ provider: "SharedStorage", fileId: "b", count: 0, skipped: "no room for the picture model" },
			{ provider: "SharedStorage", fileId: "c", count: 3, error: "moments not saved: 409" },
		],
	});
	assert.deepEqual(momentsUpdates(index.calls), [
		{ status: "done", model: "qwen2.5-vl-3b", error: null, ids: ["a"] },
		{ status: "skipped", model: undefined, error: "no room for the picture model", ids: ["b"] },
		{ status: "failed", model: undefined, error: "moments not saved: 409", ids: ["c"] },
		{ status: "failed", model: undefined, error: "the job did not report this file", ids: ["d"] },
	]);
	assert.deepEqual(
		index.calls.filter((c) => c.op === "rpc").map((c) => [c.table, c.payload]),
		[["rpc:fill_moment_spans", { p_provider: "SharedStorage", p_file_id: "a" }]],
		"the done file's scenes get their spans; skipped and failed files do not",
	);

	const seen = fakeSupabase((call) => (call.table === "external_media_transcripts" && call.op === "upsert" ? [{ id: "t1" }] : null));
	await saveMomentsFromJob(
		seen.client,
		{ tool: "media_understand", user_id: "u1", args: { clipTimeline: true, file: { provider: "SharedStorage", fileId: "s1", tOffsetSec: 10, name: "talk.mp4" } } },
		{ ok: true, model: "qwen2.5-vl-3b", frames: [{ t: 0, description: "a stage", structured: { caption: "a stage", mood: "bright" } }] },
	);
	const saved = seen.calls.find((c) => c.table === "source_moments" && c.op === "upsert");
	assert.deepEqual(
		(saved?.payload as Array<Record<string, unknown>>).map((r) => [r.provider_file_id, r.t_sec, r.model, r.kind, r.caption, r.mood]),
		[["s1", 10, "qwen2.5-vl-3b", "scene", "a stage", "bright"]],
	);
	const transcript = seen.calls.find((c) => c.table === "external_media_transcripts" && c.op === "upsert");
	const row = transcript?.payload as { filename: string; vision_frames: Array<{ t: number; description: string }> };
	assert.equal(row.filename, "talk.mp4");
	assert.deepEqual(row.vision_frames.map((f) => [f.t, f.description]), [[10, "a stage"]]);

	// A job on no file, or another tool, writes nothing.
	const none = fakeSupabase(() => []);
	await saveMomentsFromJob(none.client, { tool: "media_understand", user_id: "u1", args: { clipTimeline: true } }, { ok: true, frames: [{ t: 0, description: "x" }] });
	await saveMomentsFromJob(none.client, { tool: "source_index_vision", user_id: "u1", args: { files } }, { ok: true });
	assert.deepEqual(none.calls, []);
});

test("scene captions are routed like media_understand at every site", async () => {
	const { TAB_VISION_TOOLS } = await import("../lib/mcp/understand-route");
	const { EDITOR_VISION_TOOLS: CHROME_VISION_TOOLS } = await import("../lib/fleet/editor-vision-fallback");
	const { VISION_PENDING_TOOLS } = await import("../lib/fleet/pending-scan");
	const { isSidecarTool, requiredMachineFeature } = await import("../lib/fleet/features");
	const { familiesForTool } = await import("../lib/browser-ai/model-sizes");
	const { toolWorkClass } = await import("../lib/browser-ai/work-gate");
	const { toolDemand } = await import("../lib/mcp/device-capability-routing");
	const { jobStaleAfterMs, QC_STALE_AFTER_MS } = await import("../lib/mcp/job-staleness");
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	const { GPU_VISION_TOOLS } = await import("../workers/ai-image-video/src/vision-queue.mjs");
	const { bundlesForComfyJob } = await import("../workers/ai-image-video/src/comfy-bundle-status.mjs");
	const tool = "source_index_moments";
	assert.ok(TAB_VISION_TOOLS.includes(tool));
	assert.ok(CHROME_VISION_TOOLS.includes(tool));
	assert.ok((VISION_PENDING_TOOLS as readonly string[]).includes(tool));
	assert.equal(isSidecarTool(tool), true);
	assert.equal(requiredMachineFeature(tool, []), "llm_qwen38_vision");
	assert.deepEqual(familiesForTool(tool), familiesForTool("media_understand"));
	assert.equal(toolWorkClass(tool), toolWorkClass("media_understand"));
	assert.equal(toolDemand(tool), toolDemand("media_understand"));
	assert.equal(jobStaleAfterMs(tool), QC_STALE_AFTER_MS);
	assert.ok(GPU_VISION_TOOLS.has(tool));
	assert.deepEqual(bundlesForComfyJob({ tool, args: {} }), []);
	assert.deepEqual(
		trialCreditsForJob(tool, { __trial: true, files: [{ provider: "HighLevel", fileId: "f1" }] }, "j1"),
		trialCreditsForJob("source_index_vision", { __trial: true, files: [{ provider: "HighLevel", fileId: "f1" }] }, "j2"),
		"every pass over a file shares its one credit",
	);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /opts\.tool === "source_index_moments" \|\| opts\.tool === "media_understand"[^\n]*\n\t+\? await browserUnderstandRoute/);
	assert.match(relay, /opts\.tool === "media_understand" \|\|\s*opts\.tool === "source_index_moments" \|\|/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /EDITOR_VISION_TOOLS = new Set\(\[[\s\S]*?"source_index_moments",/, "the box page claims scene captions stamped for it");
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /job\.tool === "source_index_moments" \|\|\s*job\.tool === "source_index_segments"/, "the drain treats it as a sidecar");
	assert.match(controller, /j\.tool === "source_index_moments",\s*\) &&/, "it switches the GPU to the vision LLM");
	const dispatch = read("workers/ai-image-video/src/vision-dispatch.mjs");
	assert.match(dispatch, /runVisionMoments\(\{/);
	assert.match(dispatch, /momentChunk: chunk,/);
	const sync = read("lib/mcp/job-domain-sync.ts");
	assert.match(sync, /row\.tool === "source_index_moments"[\s\S]{0,200}markMomentsError/);
	const tabJobs = read("app/api/mcp/jobs/route.ts");
	assert.match(tabJobs, /job\?\.tool === "source_index_vision" \|\| job\?\.tool === "source_index_moments"/);
	assert.match(tabJobs, /saveMomentsFromJob\(/);
	const workerJobs = read("app/api/worker/jobs/route.ts");
	assert.match(workerJobs, /saveMomentsFromJob\(supabase, row,/);
	assert.match(workerJobs, /jobHoldingFile\(\[row\], moments\.provider, moments\.fileId\)/);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /source_index_moments: sourceIndexMoments,/);
});

test("an avatar's 3D character is not listed as a photo to index", async () => {
	const tables: Record<string, unknown[]> = {
		user_avatars: [
			{
				id: "av1",
				source_images: [
					{ url: "https://cdn.test/a.jpeg", name: "a.jpeg" },
					{ url: "https://cdn.test/character.glb", kind: "model", name: "3D character" },
				],
			},
		],
		avatar_clips: [],
		user_objects: [
			{
				id: "ob1",
				photos: [
					{ url: "https://cdn.test/o.jpeg", name: "o.jpeg" },
					{ url: "https://cdn.test/object.glb", kind: "model", name: "3D model" },
				],
				videos: [],
			},
		],
	};
	const supabase = {
		from: (table: string) => ({ select: () => ({ in: async () => ({ data: tables[table] ?? [] }) }) }),
	};
	const files = await resolveEntityIndexFiles({ supabase: supabase as never, avatarIds: ["av1"], objectIds: ["ob1"] });
	assert.deepEqual(
		files.map((f) => f.url),
		["https://cdn.test/a.jpeg", "https://cdn.test/o.jpeg"],
	);
});
