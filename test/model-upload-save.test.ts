/**
 * An account's 3D model file from this computer is uploaded as footage and
 * pictures are, and a save of the template waits for that upload and writes
 * the file's address on the object (`modelSrc`), so it reopens with its model.
 *
 * Every way a person brings in a model (the library's Import, a drop on the
 * timeline, Sources' This computer) hands it to persistImportedMedia, which
 * uploads it through the target a picture gets (/api/editor/shared-ghl-upload-
 * target: My Files, or a folder of the person's own for a type HighLevel does
 * not take), recorded in the ledger that counts storage. What was missing is the
 * save's side. Its check of the files only in this browser
 * (local-media-persist.ts mediaOnlyInThisBrowser, from its start in 212d1c357,
 * 2026-11-19) skipped models and read only the timeline's clips, never a 3D
 * object. So a save made while the model was uploading did not wait for it,
 * and an upload that failed was neither retried nor named: the object was
 * saved with no address and reopened with no model. And its row in the account
 * library was labelled a video, by the MIME type; the library holds video,
 * sound and pictures only, so a model now gets no row there.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";


installMemoryIndexedDb();

/** The core engines, through require as the store loads them: node's ESM loader cannot take the bundle. */
const coreModule = await import("@actioneditor/core");
const core = () => coreModule;

// biome-ignore lint/suspicious/noExplicitAny: request bodies and saved buckets are read deep in the checks.
type Json = Record<string, any>;

const TARGET_URL = "/api/editor/shared-ghl-upload-target";
const LEDGER_URL = "/api/editor/record-direct-upload";
const LIBRARY_URL = "/api/library/media";
// Our own relay: the browser is never given HighLevel's address or a token.
const GHL_UPLOAD = "/api/ghl/media/upload";
const SIGNED_PUT = "https://own-folder.test/put/user-1/";
const PUBLIC_URL = "https://own-folder.test/files/user-1/";

const MODEL = "model-item-0001";
const RETRIED = "model-item-0002";
const GUEST_MODEL = "model-item-0003";
const PICTURE = "picture-item-0001";
const ROW = { scene: "track-s-1", object: "track-o-1" } as const;
const MODEL_BYTES = "glTF-test-model-bytes";

const SCENE = {
	id: "scene-0001",
	trackId: ROW.scene,
	startTime: 0,
	duration: 4,
	name: "3D Scene 1",
	viewport: { position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
	camera: { position: { x: 0, y: 1.6, z: 4 }, pointOfInterest: { x: 0, y: 1.2, z: 0 }, fov: 45, near: 0.1, far: 1000 },
	background: "transparent",
	lights: { ambient: 0.6, directional: { color: "#ffffff", intensity: 1.2, position: { x: 3, y: 6, z: 4 } } },
	keyframes: [],
};
const OBJECT = {
	id: "obj-0001",
	trackId: ROW.object,
	sceneId: SCENE.id,
	startTime: 0,
	duration: 4,
	name: "car",
	source: { kind: "glb", mediaId: MODEL },
	transform: {
		position: { x: 0, y: 0, z: 0 },
		anchor: { x: 0, y: 0, z: 0 },
		scale: { x: 1, y: 1, z: 1 },
		rotation: { x: 0, y: 0, z: 0 },
		opacity: 1,
	},
	keyframes: [],
};

const META = { duration: 0, width: 0, height: 0, frameRate: 0, codec: "glb", sampleRate: 0, channels: 0, fileSize: MODEL_BYTES.length };
const modelFile = () => new File([MODEL_BYTES], "car.glb", { type: "model/gltf-binary" });
const pictureFile = () => new File([new Uint8Array(64)], "poster.png", { type: "image/png" });

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
	url: string;
	method: string;
	/** A JSON body, parsed; null for bytes. */
	body: Json | null;
}

/**
 * The network as the upload sees it. The target answers as the route does for
 * the file it is asked about (lib/my-files/fallback.ts signedMyFilesUpload for
 * a type HighLevel does not take, a HighLevel target for a picture). `gate`
 * holds the model's bytes in flight until it is opened; `failTargets` makes
 * the target and the proxy refuse.
 */
function network() {
	const calls: Call[] = [];
	let open: () => void = () => {};
	const state = {
		failTargets: false,
		gate: new Promise<void>((resolve) => {
			open = resolve;
		}),
	};
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const raw = init?.body;
		const body = typeof raw === "string" ? (JSON.parse(raw) as Json) : null;
		calls.push({ url, method, body });
		if (url.includes(TARGET_URL) || url.includes("/api/editor/upload-to-shared-ghl")) {
			if (state.failTargets) return json({ error: "HighLevel is down" }, 500);
			const name = String(body?.filename ?? "");
			if (/\.(glb|gltf|vrm)$/i.test(name)) {
				// HighLevel refuses the type: a folder of the person's own keeps it.
				return json({
					storage: "put",
					upload_url: `${SIGNED_PUT}${name}?token=t`,
					upload_method: "PUT",
					upload_headers: {},
					file_url: `${PUBLIC_URL}${name}`,
					store: "own",
					upload_ref: `ref-${name}`,
				});
			}
			return json({ upload_url: `${GHL_UPLOAD}?ticket=t`, folder_id: "f-1", location_id: "loc-1" });
		}
		if (url.startsWith(SIGNED_PUT)) {
			await state.gate;
			return new Response(null, { status: 200 });
		}
		if (url.startsWith(GHL_UPLOAD)) return json({ fileId: "ghl-file-1", url: "https://assets.test/poster.png" });
		if (url.includes(LEDGER_URL)) return json({ ok: true });
		if (url.includes(LIBRARY_URL)) return method === "POST" ? json({ item: { id: "row-1" } }, 201) : json({ items: [] });
		return new Response("unexpected route", { status: 500 });
	}) as typeof fetch;
	return {
		calls,
		state,
		openGate: () => open(),
		restore: () => {
			globalThis.fetch = original;
		},
		posts: (part: string) => calls.filter((c) => c.method === "POST" && c.url.includes(part)),
	};
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** An account's editor: the host publishes the account library's URL. */
function asAccountEditor(): void {
	const g = globalThis as unknown as Record<string, unknown>;
	g.window = {
		__mediaEditorCloudSources: {
			projectMediaUrl: LIBRARY_URL,
			ghlLocationsUrl: null,
			sharedGhlUploadUrl: null,
		},
	};
}

/** The object on the model file with this id. */
const objectOn = (modelId: string) => ({ ...OBJECT, source: { kind: "glb", mediaId: modelId } });

/**
 * A project with a 3D object on a model file imported from this computer, and
 * a picture. Each test's model has its own id, as each import does: an upload
 * is remembered by its media id.
 */
async function openWithModel(modelId = MODEL): Promise<void> {
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const project = shotstackToOpenReel({ timeline: { tracks: [] } } as never, { projectId: `p-${Date.now()}` }) as unknown as Json;
	const row = (id: string, type: string, name: string) => ({ id, type, name, clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false });
	project.timeline.tracks = [row(ROW.scene, "scene3d", "3D Scene 1"), row(ROW.object, "object3d", "3D Object 1")];
	const item = (id: string, name: string, type: string, blob: Blob) => ({
		id,
		name,
		type,
		fileHandle: null,
		blob,
		metadata: { ...META, fileSize: blob.size },
		thumbnailUrl: null,
		waveformData: null,
	});
	project.mediaLibrary.items = [item(modelId, "car.glb", "model", modelFile()), item(PICTURE, "poster.png", "image", pictureFile())];
	Object.assign(project, { sceneClips: [SCENE], object3dClips: [objectOn(modelId)] });
	useProjectStore.getState().loadProject(project as never);
	assert.equal(core().sceneEngine.getAllObjectClips().length, 1);
}

/** What the editor's save writes for the object: the blob from the live scene engine. */
async function savedObject(): Promise<Json | undefined> {
	const { buildExtensionsFromEngines } = await import("../lib/editor/ext-sync");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const built = buildExtensionsFromEngines({
		sceneEngine: core().sceneEngine as never,
		project: useProjectStore.getState().project as never,
	}) as Json;
	return built.object3dClips?.[0];
}

test("the save's check lists a 3D object's model file that is only in this browser", async () => {
	const { mediaOnlyInThisBrowser } = await import("../packages/actioneditor-editor/services/local-media-persist");
	const model = { id: MODEL, name: "car.glb", type: "model", blob: modelFile(), metadata: META };
	const project = (originalUrl?: string) =>
		({ id: "p", timeline: { tracks: [] }, mediaLibrary: { items: [{ ...model, ...(originalUrl ? { originalUrl } : {}) }] } }) as never;
	assert.deepEqual(
		mediaOnlyInThisBrowser(project(), [OBJECT]),
		[{ mediaId: MODEL, name: "car.glb", clipIds: [OBJECT.id], reason: "made-here" }],
		"the object's model has no address a reopen can fetch",
	);
	assert.deepEqual(mediaOnlyInThisBrowser(project(`${PUBLIC_URL}car.glb`), [OBJECT]), [], "uploaded, it is kept");
	assert.deepEqual(
		mediaOnlyInThisBrowser(project(), [{ ...OBJECT, source: { kind: "glb", mediaId: MODEL, url: "https://cdn.test/car.glb" } }]),
		[],
		"an object with its own address does not need the file",
	);
	assert.deepEqual(mediaOnlyInThisBrowser(project(), [{ ...OBJECT, source: { kind: "primitive", shape: "cube" } }]), []);
	assert.deepEqual(mediaOnlyInThisBrowser(project(), []), [], "nor does a model no object uses");
});

test("an account's model is uploaded as a picture is, and the save waits for it and writes its address", async () => {
	const persist = await import("../packages/actioneditor-editor/services/local-media-persist");
	const net = network();
	asAccountEditor();
	try {
		await quietly(async () => {
			await openWithModel();
			// The save's own modules loaded now, so writing the blob below takes no
			// time of its own and only a wait lets the upload finish first.
			await savedObject();
			const upload = persist.persistImportedMedia(MODEL, modelFile());
			// The save, asked for while the bytes are still on their way: its
			// settle, then the blob it writes.
			const settled = persist.settleLocalMediaForSave({ wait: true, retry: false, warnEveryTime: true, waitMs: 10_000 });
			setTimeout(net.openGate, 300);
			const left = await settled;
			const saved = await savedObject();
			const url = `${PUBLIC_URL}car.glb`;
			assert.equal(saved?.modelSrc, url, "the save waited for the upload and wrote the model's address on the object");
			assert.deepEqual(left, [], "with nothing left only in this browser");
			assert.equal(await upload, url);

			// Where it went: the target a picture gets, which put it in a folder of
			// the person's own (HighLevel does not take the type), counted in the ledger.
			const [target] = net.posts(TARGET_URL);
			assert.deepEqual(target?.body, { filename: "car.glb", contentType: "model/gltf-binary", sizeBytes: MODEL_BYTES.length });
			assert.equal(net.calls.filter((c) => c.method === "PUT" && c.url.startsWith(SIGNED_PUT)).length, 1, "one upload");
			await tick();
			const [ledger] = net.posts(LEDGER_URL);
			assert.equal(ledger?.body?.upload_ref, "ref-car.glb", "the ledger has it, so it counts toward storage");
			assert.equal(ledger?.body?.sizeBytes, MODEL_BYTES.length);
			assert.deepEqual(net.posts(LIBRARY_URL), [], "no account library row: it lists video, sound and pictures");

			// A picture from this computer: the same target and ledger, and its library row.
			const before = net.calls.length;
			assert.equal(await persist.persistImportedMedia(PICTURE, pictureFile()), "https://assets.test/poster.png");
			await tick();
			const after = net.calls.slice(before);
			assert.equal(after.filter((c) => c.method === "POST" && c.url.includes(TARGET_URL)).length, 1);
			assert.equal(after.filter((c) => c.method === "POST" && c.url.includes(LEDGER_URL)).length, 1);
			const rows = after.filter((c) => c.method === "POST" && c.url.includes(LIBRARY_URL));
			assert.equal(rows.length, 1);
			assert.equal((rows[0].body as Json).media_type, "image");
		});
	} finally {
		net.restore();
	}
});

test("a model whose upload failed is named at the save and sent again", async () => {
	const persist = await import("../packages/actioneditor-editor/services/local-media-persist");
	const net = network();
	net.openGate();
	asAccountEditor();
	try {
		await quietly(async () => {
			await openWithModel(RETRIED);
			net.state.failTargets = true;
			assert.equal(await persist.persistImportedMedia(RETRIED, modelFile()), null, "the first upload fails");
			const named = await persist.settleLocalMediaForSave({ wait: true, retry: false, warnEveryTime: true, waitMs: 2000 });
			assert.deepEqual(
				named.map((m) => [m.mediaId, m.reason, m.clipIds]),
				[[RETRIED, "failed", [OBJECT.id]]],
				"an autosave names it",
			);
			assert.equal((await savedObject())?.modelSrc, undefined);

			net.state.failTargets = false;
			const left = await persist.settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true, waitMs: 10_000 });
			assert.deepEqual(left, [], "a save a person asked for sends it again");
			assert.equal((await savedObject())?.modelSrc, `${PUBLIC_URL}car.glb`);
		});
	} finally {
		net.restore();
	}
});

test("a guest's model stays in this browser and nothing is sent", async () => {
	const session = await import("../lib/editor/session");
	const persist = await import("../packages/actioneditor-editor/services/local-media-persist");
	const net = network();
	net.openGate();
	asAccountEditor();
	session.setEditorSessionMode("guest");
	try {
		await quietly(async () => {
			await openWithModel(GUEST_MODEL);
			assert.equal(await persist.persistImportedMedia(GUEST_MODEL, modelFile()), null);
			assert.deepEqual(await persist.settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: true }), []);
			assert.deepEqual(net.calls, [], "a guest uploads nothing");
		});
	} finally {
		session.setEditorSessionMode("account");
		net.restore();
	}
});
