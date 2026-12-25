import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	isBlenderObjectTool,
	isSidecarTool,
	requiredMachineFeature,
} from "../lib/fleet/features";
import { generatedCopiesToFilesafe, generatedPersistSpec } from "../lib/mcp/persist-generated";
import { isAllowedWorkerRuntimePath } from "../lib/fleet/worker-runtime-pack";
import {
	isOwnerStoredHttpsUrl,
	isPrivateImportHost,
	parseObjectBakeKind,
	parseObjectMeshOps,
	storedObjectUrls,
} from "../lib/object/blender";
import { outputFileUrl, outputToken } from "../lib/storage/output-destination";
import { isSafeImportUrl } from "../workers/ai-image-video/src/object-bake.mjs";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("unknown bake kind and mesh op are refused", () => {
	assert.equal(parseObjectBakeKind(undefined), "import");
	assert.equal(parseObjectBakeKind("import"), "import");
	assert.throws(() => parseObjectBakeKind("box"), /Unknown bake kind/);
	assert.throws(() => parseObjectBakeKind("cylinder"), /Unknown bake kind/);
	assert.deepEqual(parseObjectMeshOps(undefined, ["recenter", "unitScale"]), [
		"recenter",
		"unitScale",
	]);
	assert.deepEqual(parseObjectMeshOps(["flipY", "decimate"], ["reexport"]), [
		"flipY",
		"decimate",
	]);
	assert.throws(() => parseObjectMeshOps(["bevel"], ["reexport"]), /Unknown mesh op/);
	assert.throws(() => parseObjectMeshOps("recenter", ["reexport"]), /array/);
});

test("import URL allowlist is https + owner-stored, not private hosts", () => {
	const userId = "user-1";
	const known = [
		"https://abc.supabase.co/storage/v1/object/public/post-media/user-1/obj.glb",
	];
	assert.equal(isPrivateImportHost("127.0.0.1"), true);
	assert.equal(isPrivateImportHost("169.254.169.254"), true);
	assert.equal(isPrivateImportHost("10.0.0.1"), true);
	assert.equal(isPrivateImportHost("abc.supabase.co"), false);
	assert.equal(isOwnerStoredHttpsUrl(known[0]!, userId, known), true);
	assert.equal(
		isOwnerStoredHttpsUrl("file:///tmp/x.glb", userId, known),
		false,
	);
	assert.equal(
		isOwnerStoredHttpsUrl("http://abc.supabase.co/storage/v1/object/public/post-media/user-1/x.glb", userId, known),
		false,
	);
	assert.equal(
		isOwnerStoredHttpsUrl("https://evil.com/user-1/stolen.glb", userId, known),
		false,
	);
	assert.equal(
		isOwnerStoredHttpsUrl("https://127.0.0.1/user-1/x.glb", userId, known),
		false,
	);
	const prev = process.env.PUBLIC_SUPABASE_URL;
	process.env.PUBLIC_SUPABASE_URL = "https://abc.supabase.co";
	try {
		assert.equal(
			isOwnerStoredHttpsUrl(
				"https://abc.supabase.co/storage/v1/object/public/post-media/user-1/other.glb",
				userId,
				[],
			),
			true,
		);
		assert.equal(
			isOwnerStoredHttpsUrl(
				"https://abc.supabase.co/storage/v1/object/public/post-media/other-user/x.glb",
				userId,
				[],
			),
			false,
		);
	} finally {
		if (prev === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prev;
	}
	// A model in the person's own folder is theirs wherever the folder is; nobody else's is.
	const before = { app: process.env.PUBLIC_APP_URL, secret: process.env.GHL_SHARED_SECRET };
	process.env.PUBLIC_APP_URL = "https://app.test";
	process.env.GHL_SHARED_SECRET = "object-blender-test-secret";
	try {
		const mine = outputFileUrl(outputToken("user-1", "conn-1", "google_drive", { fileId: "f1" }));
		assert.equal(isOwnerStoredHttpsUrl(mine, "user-1", []), true);
		assert.equal(isOwnerStoredHttpsUrl(mine, "user-2", []), false, "the owner is signed into the address");
		assert.equal(isOwnerStoredHttpsUrl(`${mine}x`, "user-1", []), false, "a changed address names nobody");
		assert.equal(isOwnerStoredHttpsUrl(mine.replace("app.test", "evil.test"), "user-1", []), false);
	} finally {
		for (const [name, value] of [["PUBLIC_APP_URL", before.app], ["GHL_SHARED_SECRET", before.secret]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
	assert.deepEqual(
		storedObjectUrls({
			model_url: "https://cdn/a.glb",
			photos: [{ url: "https://cdn/p.jpg" }],
		}),
		["https://cdn/a.glb", "https://cdn/p.jpg"],
	);
	assert.equal(isSafeImportUrl("https://cdn.example/a.glb"), true);
	assert.equal(isSafeImportUrl("file:///tmp/a.glb"), false);
	assert.equal(isSafeImportUrl("https://169.254.169.254/a.glb"), false);
});

test("blender object tools are sidecar, not TRELLIS Comfy, and skip HighLevel", () => {
	assert.equal(isBlenderObjectTool("object_bake_blender"), true);
	assert.equal(isBlenderObjectTool("object_edit_mesh"), true);
	assert.equal(isBlenderObjectTool("object_generate_mesh"), false);
	assert.equal(isSidecarTool("object_bake_blender"), true);
	assert.equal(isSidecarTool("object_edit_mesh"), true);
	assert.equal(isSidecarTool("object_generate_mesh"), false);
	assert.equal(
		requiredMachineFeature("object_bake_blender", []),
		"comfy_set_cuboid",
	);
	assert.equal(
		requiredMachineFeature("object_edit_mesh", []),
		"comfy_set_cuboid",
	);
	assert.equal(generatedCopiesToFilesafe("object_bake_blender"), false);
	assert.equal(generatedCopiesToFilesafe("object_edit_mesh"), false);
	assert.equal(generatedPersistSpec("object_bake_blender")?.ext, "glb");
	assert.equal(generatedPersistSpec("object_edit_mesh")?.mediaType, null);
});

test("sidecar routing, persist attach, pack allowlist, isolation guards", () => {
	const features = read("lib/fleet/features.ts");
	assert.match(features, /object_bake_blender: "comfy_set_cuboid"/);
	assert.match(features, /object_edit_mesh: "comfy_set_cuboid"/);
	assert.match(features, /isBlenderObjectTool/);

	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /opts\.tool === "object_bake_blender"/);
	assert.match(relay, /opts\.tool === "set_generate_room"/);
	assert.match(relay, /enqueueForWorker\(supabase, opts, "sidecar"\)/);

	const fallback = read("lib/mcp/fallback-policy.ts");
	assert.match(fallback, /object_bake_blender/);
	assert.match(fallback, /object_edit_mesh/);

	const persist = read("lib/mcp/persist-generated.ts");
	assert.match(persist, /isBlenderObjectTool/);
	assert.match(persist, /attachGeneratedMeshFromJob/);

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /object_bake_blender/);
	assert.match(controller, /object_edit_mesh/);
	assert.match(controller, /bakeObjectGlb/);
	assert.match(controller, /if \(job\.tool === "set_generate_room"\)/);
	assert.match(controller, /bakeSetCuboid/);

	const blender = read("lib/object/blender.ts");
	assert.match(blender, /OBJECT_TRELLIS_IN_FLIGHT/);
	assert.match(blender, /editor_generate_product_mesh/);
	assert.match(blender, /assertObjectAccess/);
	assert.match(blender, /"owner"/);

	const spawn = read("workers/ai-image-video/src/blender-spawn.mjs");
	assert.match(spawn, /--factory-startup/);
	assert.match(spawn, /BLENDER_USER_CONFIG/);
	assert.match(spawn, /BLENDER_USER_SCRIPTS/);
	assert.match(spawn, /SIGKILL/);
	assert.match(spawn, /--python-exit-code/);

	const cuboid = read("workers/ai-image-video/src/set-cuboid.mjs");
	assert.match(cuboid, /runBlenderPython/);
	assert.match(cuboid, /rmSync/);

	const bakeJs = read("workers/ai-image-video/src/object-bake.mjs");
	assert.match(bakeJs, /rmSync/);
	assert.match(bakeJs, /isSafeImportUrl/);
	assert.match(bakeJs, /EMBEDDED_OBJECT_BAKE_PY/);

	const bakePy = read("workers/ai-image-video/scripts/object-bake.py");
	assert.match(bakePy, /read_factory_settings/);
	assert.match(bakePy, /import_scene.gltf/);
	assert.doesNotMatch(bakePy, /eval\(/);

	assert.equal(isAllowedWorkerRuntimePath("scripts/set-cuboid.py"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/object-bake.py"), true);
	assert.equal(isAllowedWorkerRuntimePath("src/object-bake.mjs"), true);
	assert.equal(isAllowedWorkerRuntimePath("src/blender-spawn.mjs"), true);

	const avatars = read("lib/mcp/tools/avatars.ts");
	assert.match(avatars, /name: "object_bake_blender"/);
	assert.match(avatars, /name: "object_edit_mesh"/);

	const labels = read("lib/mcp/job-labels.ts");
	assert.match(labels, /object_bake_blender/);
	assert.match(labels, /object_edit_mesh/);
});
