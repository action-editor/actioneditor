import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn } from "./helpers/schema-sql";
import { generatedCopiesToFilesafe } from "../lib/mcp/persist-generated";
import {
	extraRequiredMachineFeatures,
	isComfyTool,
	machineSatisfiesTool,
	requiredMachineFeature,
} from "../lib/fleet/features";
import { parseClearGlass, parseWatertight } from "../lib/object/generate-mesh";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("product mesh never uses Hunyuan or Mixamo postprocess", () => {
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	const product = jobs.slice(
		jobs.indexOf("export async function runProductMeshJob"),
		jobs.indexOf("export async function runMeshJob"),
	);
	assert.match(product, /buildTrellisMesh/);
	assert.match(jobs, /name: "trellis_product"/);
	assert.match(product, /upscaleStillBytes/);
	assert.match(product, /Sharpening the source still/);
	assert.match(product, /skipSourceUpscale/);
	assert.doesNotMatch(product, /postprocessMeshGlb/);
	assert.doesNotMatch(product, /hunyuan3d/);
	assert.match(product, /clearGlass/);
	assert.match(product, /composeWorkflowName/);
	assert.match(product, /skipComposeBodyLock/);
	assert.match(product, /Preparing a solid stand-in for the glass/);
	const mesh = jobs.slice(jobs.indexOf("export async function runMeshJob"));
	assert.match(mesh, /postprocessMeshGlb/);
	assert.match(mesh, /buildTrellisMesh/);
	assert.match(mesh, /character: true/);
	assert.doesNotMatch(mesh, /hunyuan3d/);
	assert.match(mesh, /upscaleStillBytes/);
	assert.match(mesh, /watertight: true/);
	assert.match(mesh, /better silhouette/);
	assert.doesNotMatch(mesh, /character-up-/);
	assert.doesNotMatch(mesh, /image = name/);
	assert.match(mesh, /skipSourceUpscale/);
});

test("character postprocess splits fused legs before Mixamo; product mesh does not", () => {
	const post = read("workers/ai-image-video/src/mesh-postprocess.mjs");
	const fn = post.slice(post.indexOf("export async function postprocessMeshGlb"));
	assert.match(fn, /dilateGlbAtlases/);
	assert.match(fn, /paintPhotoOnHead|photo: photo/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /fillPhotoOnIsland/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /resolveFaceCrop/);
	assert.match(read("workers/ai-image-video/src/mesh-postprocess.mjs"), /detectFaceCrop/);
	assert.match(read("workers/ai-image-video/src/split-character-legs.mjs"), /faceBoxFromPhotoCrop/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /faceBoxFromPhotoCrop/);
	assert.match(fn, /faceCrop: photo/);
	assert.match(fn, /resolveFaceCrop\(photo\)/);
	assert.ok(
		fn.indexOf("detectFaceCrop") < fn.indexOf("shrinkCharacterExtras"),
		"MediaPipe face box must open the hair helmet before photo paint",
	);
	assert.ok(
		fn.indexOf("decodeStillRgba") < fn.indexOf("shrinkCharacterExtras"),
		"decode the still before hair shrink so the crop exists",
	);
	assert.match(read("workers/ai-image-video/scripts/detect-mouth.py"), /bbox-out/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /bodyIslandU0/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /frontOnly/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /leftCalfIslandU0/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /rebakeSpatialColors/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /garment/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /materialClass/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /uvSpanLimit: 0\.55/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /uvSpanLimit: 1/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /exclusiveFrontMask/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /exclusive: false/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /useFaceCrop: false/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /useBodyCrop: true/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /export function resolveBodyCrop/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /export function paintPhotoOnSide/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /opts\.leftPhoto/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /opts\.backPhoto/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /leftSideIslandU0/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /nxMax: 0\.32/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /useFigureCrop/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /nz \/ mag < nzMin/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /signedNz \?\? frontOnly/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /torsoMinZ \+ 0\.45/);
	assert.match(read("workers/ai-image-video/src/split-character-legs.mjs"), /export function inflateFrontChest/);
	assert.doesNotMatch(fn, /inflateFrontChest/);
	assert.match(fn, /holdFrontOverhang/);
	assert.ok(
		fn.indexOf("holdFrontOverhang") < fn.indexOf("ensureCharacterActions"),
		"volume bones exist before the walk spring is written",
	);
	assert.match(read("workers/ai-image-video/src/mesh-postprocess.mjs"), /leftPhoto: opts.leftPhoto/);
	assert.match(read("workers/ai-image-video/src/mesh-postprocess.mjs"), /backPhoto: opts.backPhoto/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /projectWorldToPhoto/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /reservedRects/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /headFrac: 0\.28/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /function bandX/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /headMaxFrac: 0\.945/);
	assert.match(read("workers/ai-image-video/src/split-character-legs.mjs"), /visor/);
	assert.match(read("workers/ai-image-video/src/split-character-legs.mjs"), /shrinkCharacterExtras/);
	assert.match(fn, /shrinkCharacterExtras/);
	assert.ok(
		fn.indexOf("sealCharacterParts") < fn.indexOf("shrinkCharacterExtras"),
		"hair helmet and arm webbing shrink after the legs are sealed",
	);
	assert.ok(
		fn.indexOf("shrinkCharacterExtras") < fn.indexOf("dilateGlbAtlases"),
		"photo paint runs on the shrunk silhouette",
	);
	assert.match(fn, /packIslands: opts.packIslands === true/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /packIslands !== false/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /photoBytes = up.bytes/);
	assert.match(
		read("workers/ai-image-video/src/atlas-dilate.mjs"),
		/if \(onIsland\) continue/,
	);
	assert.match(read("workers/ai-image-video/scripts/detect-mouth.py"), /torso_span_x/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /detachRemappedVerts/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /metallicFactor/);
	assert.match(read("workers/ai-image-video/src/split-character-legs.mjs"), /sentinelUv: false/);
	assert.doesNotMatch(read("workers/ai-image-video/src/split-character-legs.mjs"), /sentinelUv: true/);
	assert.match(fn, /fillCharacterHoles/);
	assert.match(fn, /sealCharacterParts/);
	assert.ok(
		fn.indexOf("fillCharacterHoles") < fn.indexOf("splitCharacterLegs"),
		"puncture holes must close before the leg cut",
	);
	assert.ok(
		fn.indexOf("splitCharacterLegs") < fn.indexOf("sealCharacterParts"),
		"each leg must be sealed after the sagittal cut, not before",
	);
	assert.ok(
		fn.indexOf("sealCharacterParts") < fn.indexOf("dilateGlbAtlases"),
		"photo paint and atlas pad run on the sealed mesh so new caps get UVs",
	);
	assert.match(fn, /splitCharacterLegs/);
	assert.ok(
		fn.indexOf("sealCharacterParts") < fn.indexOf("applyBipedAutorig("),
		"legs must be split and sealed before the walk rig binds the webbing",
	);
	assert.match(fn, /ensureCharacterActions/);
	assert.match(fn, /holdFrontOverhang/);
	assert.ok(
		fn.indexOf("holdFrontOverhang") < fn.indexOf("ensureCharacterActions"),
		"volume bones exist before the walk spring is written",
	);
	assert.ok(
		fn.indexOf("holdFrontOverhang") < fn.indexOf("placeFeetOnGround"),
		"belly bone is parented in bind space before the figure is stood on the ground",
	);
	assert.match(fn, /compactGlb/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /skipIslandU0/);
	assert.match(read("workers/ai-image-video/src/viseme-morphs.mjs"), /placeFeetOnGround/);
	assert.match(fn, /placeFeetOnGround/);
	assert.ok(
		fn.indexOf("ensureIdleClip") < fn.indexOf("placeFeetOnGround"),
		"stand the bind on the ground after clips are written",
	);
	assert.ok(
		fn.indexOf("placeFeetOnGround") < fn.indexOf("compactGlb"),
		"drop leftover buffers after the last rewrite",
	);
	assert.ok(
		fn.indexOf("ensureCharacterActions") < fn.indexOf("ensureIdleClip"),
		"sit/lie/eat/lift clips must land on every Mixamo-named rig, not only the biped fallback",
	);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	const product = jobs.slice(
		jobs.indexOf("export async function runProductMeshJob"),
		jobs.indexOf("export async function runMeshJob"),
	);
	assert.doesNotMatch(product, /splitCharacterLegs/);
	assert.match(product, /dilateGlbAtlases/);
});

test("requiredMachineFeature routes product mesh to TRELLIS", () => {
	assert.equal(isComfyTool("editor_generate_product_mesh"), true);
	assert.equal(
		requiredMachineFeature("editor_generate_product_mesh", []),
		"comfy_trellis",
	);
	assert.equal(requiredMachineFeature("editor_generate_mesh", []), "comfy_trellis");
	assert.deepEqual(
		extraRequiredMachineFeatures("editor_generate_mesh", {}),
		[],
	);
	assert.deepEqual(
		extraRequiredMachineFeatures("editor_generate_product_mesh", {}),
		[],
	);
	assert.deepEqual(
		extraRequiredMachineFeatures("editor_generate_product_mesh", {
			clearGlass: true,
		}),
		["comfy_image_edit"],
	);
	const glassBox = {
		features: {
			comfy_trellis: "pass" as const,
			comfy_image_edit: "pass" as const,
			comfy_install: "pass" as const,
		},
	};
	const trellisOnly = {
		features: {
			comfy_trellis: "pass" as const,
			comfy_install: "pass" as const,
		},
	};
	assert.equal(
		machineSatisfiesTool(glassBox, "editor_generate_product_mesh", [], {
			clearGlass: true,
		}),
		true,
	);
	assert.equal(
		machineSatisfiesTool(trellisOnly, "editor_generate_product_mesh", [], {
			clearGlass: true,
		}),
		false,
	);
	assert.equal(
		machineSatisfiesTool(trellisOnly, "editor_generate_product_mesh", [], {}),
		true,
	);
	const characterBox = {
		features: {
			comfy_trellis: "pass" as const,
			comfy_install: "pass" as const,
		},
	};
	assert.equal(machineSatisfiesTool(characterBox, "editor_generate_mesh", [], {}), true);
	assert.equal(machineSatisfiesTool(trellisOnly, "editor_generate_mesh", [], {}), true);
});

test("clearGlass is an explicit checkbox only", () => {
	assert.equal(parseClearGlass(true), true);
	assert.equal(parseClearGlass("true"), false);
	assert.equal(parseClearGlass(1), false);
	assert.equal(parseClearGlass(undefined), false);
	const start = read("lib/object/generate-mesh.ts");
	assert.match(start, /GLASS_PREP_NOT_READY/);
	assert.match(start, /comfy_image_edit/);
	assert.match(start, /PRODUCT_MESH_NOT_READY/);
});

test("watertight is an explicit checkbox only", () => {
	assert.equal(parseWatertight(true), true);
	assert.equal(parseWatertight("true"), false);
	assert.equal(parseWatertight(1), false);
	assert.equal(parseWatertight(undefined), false);
	const start = read("lib/object/generate-mesh.ts");
	assert.match(start, /parseWatertight/);
	assert.match(start, /\.\.\.\(watertight \? \{ watertight: true \} : \{\}\)/);
	const route = read("app/api/objects/generate-mesh/route.ts");
	assert.match(route, /watertight: body.watertight/);
	const editor = readSource("lib/mcp/tools/editor.ts");
	assert.match(editor, /watertight:/);
	const avatars = read("lib/mcp/tools/avatars.ts");
	assert.match(avatars, /watertight: args.watertight/);
	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /watertight:\s*\[\s*"2",\s*"watertight"\s*\]/);
	assert.match(runtime, /plate:\s*\[\s*"2",\s*"plate"\s*\]/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /watertight: true/);
	assert.match(read("workers/ai-image-video/src/mesh-solidify.mjs"), /export function solidifyGlb/);
	assert.match(runtime, /character:\s*\[\s*"2",\s*"character"\s*\]/);
	const wf = read("workers/ai-image-video/comfy/workflows/trellis_product.json");
	assert.match(wf, /"watertight": false/);
	assert.match(wf, /"character": false/);
});

test("generatedCopiesToFilesafe is false for both mesh tools", () => {
	assert.equal(generatedCopiesToFilesafe("editor_generate_product_mesh"), false);
	assert.equal(generatedCopiesToFilesafe("editor_generate_mesh"), false);
});

test("attach writes avatarId to user_avatars and objectId to user_objects", () => {
	const dest = read("lib/object/mesh-destination.ts");
	assert.match(dest, /ensureMeshDestinationAvatar/);
	assert.match(dest, /attachMeshToAvatar/);
	assert.match(dest, /user_avatars/);
	assert.match(dest, /model_url: patch\.modelUrl/);
	assert.match(dest, /glbUrl: opts\.glbUrl/);
	assert.match(read("lib/avatar/meshes.ts"), /modelUrl: opts\.glbUrl/);
	assert.match(dest, /args, "avatarId"/);
	assert.match(dest, /attachMeshToObject/);
});

test("user_avatars has the model_url column the attach writes", () => {
	assert.equal(schemaColumn("user_avatars", "model_url"), '"model_url" "text"');
});

test("locked workflow and stack-plan pin TRELLIS v1", () => {
	const wf = read("workers/ai-image-video/comfy/workflows/trellis_product.json");
	assert.match(wf, /TrellisProductMesh/);
	assert.match(wf, /LoadImage/);
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /github\.com\/microsoft\/TRELLIS\.git/);
	assert.match(plan, /193e0502b5cb3eb5997ec457d5340e95d09b158e/);
	assert.match(plan, /85a24602099d397264d5b30461ad7f3bfd726ca1/);
	assert.match(plan, /BUNDLE_FEATURE[\s\S]*trellis: "comfy_trellis"/);
	assert.match(plan, /microsoft\/TRELLIS-image-large/);
	assert.match(plan, /slat_dec_mesh_swin8_B_64l8m256c_fp16/);
	assert.match(plan, /dinov2_vitl14_reg4_pretrain\.pth/);
	for (const gone of [/u2net/i, /TRELLIS\.2-4B/, /ComfyUI-TRELLIS2/, /dinov3/i, /BiRefNet/i, /cuda-wheels/, /pymeshlab/]) {
		assert.doesNotMatch(plan, gone);
	}
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	assert.match(install, /193e0502b5cb3eb5997ec457d5340e95d09b158e/);
	assert.match(install, /85a24602099d397264d5b30461ad7f3bfd726ca1/);
	assert.match(install, /submodule update --init --recursive/);
	assert.match(install, /spconv-cu124/);
	assert.match(install, /xformers==/);
	assert.match(install, /xatlas/);
	const installCode = install.replace(/^\s*#.*$/gm, "");
	for (const gone of [/ComfyUI-TRELLIS2/, /ComfyUI-BiRefNet/, /cuda-wheels/, /nvdiffrast/, /diffoctreerast/, /pymeshlab/, /pymeshfix/, /plyfile/]) {
		assert.doesNotMatch(installCode, gone);
	}
	assert.doesNotMatch(read("workers/ai-image-video/scripts/fetch-comfy-weights.mjs"), /linkTrellisPozzettiLayout/);
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /class TrellisProductMesh/);
	assert.match(nodes, /"watertight": \("BOOLEAN"/);
	assert.match(nodes, /"character": \("BOOLEAN"/);
	assert.match(nodes, /def _adaptive_plate/);
	// A vivid red or blue product is dark on luma but reads on black: its strongest channel sends it there first.
	assert.match(nodes, /use_black = median255 >= 80\.0 or peak255 >= 128\.0/);
	assert.match(nodes, /"foregroundPeak": round\(peak255, 2\)/);
	assert.match(nodes, /def _bhw_mask/);
	assert.match(nodes, /def _is_mouth_loop/);
	assert.match(nodes, /radius < 0\.09 \* span\[1\]/);
	assert.match(nodes, /CRACK_PERIMETER = 0\.02/);
	assert.match(nodes, /TEXTURE_SIZE = 2048/);
	assert.match(nodes, /"OpenReelSubjectMask": SubjectMask/);
	assert.doesNotMatch(nodes, /Trellis2|cumesh|BiRefNet/);
	const v1 = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/trellis_v1.py");
	assert.match(v1, /formats=\["mesh"\]/);
	assert.match(v1, /source="local", pretrained=False/);
	for (const blocked of ["nvdiffrast", "diffoctreerast", "diff_gaussian_rasterization", "trellis.utils.postprocessing_utils", "trellis.utils.render_utils"]) {
		assert.ok(v1.includes(`"${blocked}"`), blocked);
	}
	const bake = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/mesh_bake.py");
	assert.match(bake, /xatlas\.parametrize/);
	assert.match(bake, /metallicFactor=0\.0/);
	assert.match(bake, /roughnessFactor=1\.0/);
	// Thin walls: the bake reads only source vertices on the texel's side of the surface.
	assert.match(bake, /def texel_colors\(pos, nrm, src_verts, src_colors, src_normals=None, k=4\)/);
	assert.match(read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py"), /texture_size=self\.TEXTURE_SIZE, src_faces=src_faces/);
	assert.match(read("workers/ai-image-video/comfy/workflows/subject_mask.json"), /OpenReelSubjectMask/);
	const mouth = read("workers/ai-image-video/scripts/detect-mouth.py");
	assert.match(mouth, /def map_landmarks/);
	assert.match(mouth, /head_index_map/);
	assert.match(mouth, /face_bbox/);
	const compat = read("workers/ai-image-video/comfy/custom_nodes/0_openreel_compat/__init__.py");
	assert.doesNotMatch(compat, /check_download_model/);
});

test("object dialog and presenter prefill contracts", () => {
	const objects = read("packages/actioneditor-editor/editor/ObjectEditorDialog.tsx");
	assert.match(objects, /clearGlass/);
	assert.match(objects, /watertight/);
	const objectCopy = read("lib/i18n/messages/en/editorPanelsB.json");
	assert.match(objectCopy, /Watertight solid/);
	assert.match(objectCopy, /The product 3D model is still downloading/);
	assert.match(objectCopy, /Glass prep is still downloading/);
	assert.doesNotMatch(objects, /Mixamo/);
	const preview = read("packages/actioneditor-editor/editor/ObjectGlbPreview.tsx");
	assert.match(preview, /HemisphereLight/);
	assert.match(preview, /environment/);
	const presenter = read(
		"packages/actioneditor-editor/editor/inspector/PresenterSetupFields.tsx",
	);
	assert.match(presenter, /libraryWithMesh/);
	assert.match(presenter, /avatarCustomGlbUrl: row.modelUrl/);
	const add = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(add, /args.avatarId/);
	assert.match(add, /modelUrl/);
});

// --- open cutouts (D18, 2026-12-03): no U²-Net anywhere ----------------------

test("a product photo with a busy background is redrawn on a plain backdrop before the mesh", async () => {
	const { ensurePlainBackdrop, PLAIN_BACKDROP_PROMPT } = await import("../workers/ai-image-video/src/comfy-jobs.mjs");
	const { PLAIN_BACKDROP_PROMPT: desktopPrompt, needsPlainBackdrop } = await import("../lib/desktop/comfy/triposr");
	assert.equal(desktopPrompt, PLAIN_BACKDROP_PROMPT, "the desktop redraws in the boxes' words");
	assert.doesNotMatch(PLAIN_BACKDROP_PROMPT, /\b(no|not|without)\b/i, "positive wording only");
	const runs: Array<{ name: string; inputs: Record<string, unknown> }> = [];
	const written: string[] = [];
	const deps = {
		runLockedWorkflow: async (call: { name: string; inputs: Record<string, unknown> }) => {
			runs.push(call);
			return { bytes: new Uint8Array([1, 2, 3]) };
		},
		fetchBytes: async () => new Uint8Array([9, 9, 9]),
		jobId: "job-1",
		freeComfy: undefined,
		report: undefined,
		writeInput: async (name: string) => void written.push(name),
	};
	// A plain backdrop keys as it is.
	const plain = await ensurePlainBackdrop("https://example.com/p.png", { ...deps, matte: async () => ({ mask: Buffer.from([1]), how: "backdrop" }) });
	assert.deepEqual([plain.redrawn, runs.length], [false, 0]);
	// A busy one is redrawn by klein and the redraw is what gets meshed.
	const busy = await ensurePlainBackdrop("https://example.com/p.png", { ...deps, matte: async () => null });
	assert.equal(busy.redrawn, true);
	assert.equal(runs[0].inputs.prompt, PLAIN_BACKDROP_PROMPT);
	assert.equal(busy.image, written[0]);
	assert.match(busy.image, /^plain-backdrop-job-1\.png$/);
	// The node's refusal is what the desktop retries on.
	assert.equal(needsPlainBackdrop(new Error("NoPlainBackdrop: the still's border is not one plain colour")), true);
	assert.equal(needsPlainBackdrop(new Error("CUDA out of memory")), false);
	assert.match(read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/trellis_v1.py"), /class NoPlainBackdrop\(RuntimeError\)/);
	assert.doesNotMatch(read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py"), /u2net/i);
});

test("the matte script cuts out a plain backdrop and refuses a busy one (self-test)", async () => {
	const { spawnSync } = await import("node:child_process");
	const r = spawnSync("python3", [join(import.meta.dirname, "../workers/ai-image-video/scripts/subject-matte.py"), "--self-test"], {
		encoding: "utf8",
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});
	if (r.error) return; // no python3 on this machine
	if (/No module named '(numpy|cv2)'/.test(r.stderr)) return;
	assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
	assert.match(r.stdout, /^ok$/m);
	// People go through MediaPipe's segmenter, read where the face files are fetched.
	const { FACE_MODEL_FILES } = await import("../workers/ai-image-video/src/face-models.mjs");
	const seg = FACE_MODEL_FILES.find((f: { id: string }) => f.id === "person-segmenter");
	assert.ok(seg && read("workers/ai-image-video/scripts/subject-matte.py").includes(seg.absPath));
	assert.match(read("workers/ai-image-video/scripts/install-face-venv.sh"), /"ai-edge-litert==2\.4\.0"/);
	assert.match(read("workers/ai-image-video/src/frame-extend.mjs"), /const matte = await subjectMatte\(bytes\);/);
});

/** A lit ball on a light grey backdrop with a soft shadow to its right, and with a white cap when `cap` is on. Prints what each cutout keeps, as shares of the product. */
const SHADOW_CHECK = `
import importlib.util, json, sys
import numpy as np
from scipy import ndimage
spec = importlib.util.spec_from_file_location("trellis_v1", sys.argv[1])
T = importlib.util.module_from_spec(spec); spec.loader.exec_module(T)
N = 320
y, x = np.mgrid[0:N, 0:N].astype(np.float32)
def oval(cx, cy, rx, ry): return (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1).astype(np.float32)
def cut(colour, cap=False, tint=0.0):
    ball = oval(140, 150, 62, 72); light = 1 - .45 * np.clip((x - 100) / 120, 0, 1)
    dark = ndimage.gaussian_filter(oval(190, 222, 80, 14), 9)
    back = np.array([.83, .83, .84]) * (1 - .55 * dark[..., None]) * (1 - tint * dark[..., None] * (1 - np.array(colour)))
    lid = ((np.abs(x - 140) < 22) & (y > 58) & (y < 86)).astype(np.float32) if cap else 0 * ball
    soft = lambda m: ndimage.gaussian_filter(m, .7)[..., None]
    rgb = back * (1 - soft(ball)) + np.array(colour) * light[..., None] * soft(ball)
    rgb = rgb * (1 - soft(lid)) + np.array([.97, .97, .97]) * (1 - .25 * np.clip((x - 120) / 40, 0, 1))[..., None] * soft(lid)
    rgb = np.clip(rgb + np.random.default_rng(1).normal(0, .003, rgb.shape), 0, 1).astype(np.float32)
    body = (ball + lid) > 0; away = ~ndimage.binary_dilation(body, iterations=4)
    inner = ndimage.binary_erosion(body, iterations=2)  # its outermost pixels are half floor
    old = T.backdrop_mask(rgb); new = T.without_shadow(rgb, old)
    share = lambda m, where: round(float(((m > .5) & where).sum() / body.sum()), 4)
    return dict(floor=[share(old, away), share(new, away)], product=[share(old, inner), share(new, inner)], same=bool(np.array_equal(old, new)))
print(json.dumps(dict(yellow=cut((.95, .75, .1)), tinted=cut((.95, .75, .1), tint=.2), black=cut((.05, .05, .05)), cap=cut((.1, .25, .7), cap=True), grey=cut((.5, .5, .5)), white=cut((.95, .95, .95)))))
`;

/** Products on a light backdrop, whose floor lies in deep shade at their foot and takes on their colour: what is lost of each, and what stays of the floor. */
const FOOT_CHECK = `
import importlib.util, json, sys
import numpy as np
from scipy import ndimage
spec = importlib.util.spec_from_file_location("trellis_v1", sys.argv[1])
T = importlib.util.module_from_spec(spec); spec.loader.exec_module(T)
N = 512
y, x = np.mgrid[0:N, 0:N].astype(np.float32)
def box(x0, y0, x1, y1): return (x >= x0) & (x <= x1) & (y >= y0) & (y <= y1)
def cut(parts, tint, shine=0 * x, pale=1.0, deep=.72, glow=.132, lit_by_it_only=False):
    solid = np.any([m for m, _ in parts], 0); away = ndimage.distance_transform_edt(~solid)
    near = np.clip((y - 333) / 40, 0, 1) * (y > 313)
    shade = 1 - deep * np.exp(-away / 17) * near - .25 * np.exp(-((x - 107) / 80) ** 2 - ((y - 366) / 17) ** 2)
    rgb = np.array([.80, .80, .79]) * np.clip(shade, .04, 1)[..., None] + np.array(tint) * (glow * np.exp(-away / 6) * near)[..., None]
    if lit_by_it_only:  # all of its colour, and darkest where the two meet
        near = np.clip((y - 310) / 30, 0, 1); line = .08 * (1 + 1.5 * np.clip((257 - x) / 170, 0, 1))
        dark = np.where(away < 12, line + (.17 - line) * away / 12, np.interp(away, [12, 20, 45], [.17, .5, 1]))
        rgb = np.array([.80, .80, .79]) * (1 - near * (1 - dark))[..., None] * (1 - (np.clip((14 - away) / 8, 0, 1) * near)[..., None] * (1 - np.array(tint)))
    for m, colour in parts:
        light = .75 + .35 * np.clip((200 - y) / 333 + (x - 253) / 600, -.4, .4)
        round_ = .45 + .55 * np.clip(ndimage.distance_transform_edt(m) / 3.3, 0, 1)
        rgb = np.where(m[..., None], np.array(colour) * (light * round_)[..., None], rgb)
    shine = (shine * ndimage.gaussian_filter(solid.astype(np.float32), 1))[..., None]
    rgb = ndimage.gaussian_filter(rgb * (1 - shine) + pale * shine, (.8, .8, 0))
    rgb = np.clip(rgb + np.random.default_rng(3).normal(0, .004, rgb.shape), 0, 1)
    rgb = np.where(rgb <= .0031308, rgb * 12.92, 1.055 * rgb ** (1 / 2.4) - .055).astype(np.float32)
    key = T.backdrop_mask(rgb); kept = T.without_shadow(rgb, key) > .5
    inside, outside = ndimage.binary_erosion(solid, iterations=2) & (key > .5), ~ndimage.binary_dilation(solid, iterations=2)
    return [round(float(m.sum() / solid.sum()), 4) for m in (inside & ~kept, outside & kept)]
red, yellow, brown, navy, black, white = (.6, .03, .03), (.85, .5, .02), (.22, .09, .03), (.006, .012, .05), (.006, .006, .006), (.86, .86, .85)
def band(at, high, strong): return strong * np.exp(-((y - at) / high) ** 2)
ball = ((x - 257) / 113) ** 2 + ((y - 253) / 120) ** 2 <= 1
body = box(160, 173, 353, 373)
table = [box(120, 173, 393, 220), box(133, 220, 141, 373), box(372, 220, 380, 373), box(253, 220, 260, 363)]
print(json.dumps(dict(
    ball=cut([(ball, yellow)], (.95, .6, .1)),
    duck=cut([(((x - 257) / 170) ** 2 + ((y - 285) / 88) ** 2 <= 1, yellow)], (1, .6, .02), lit_by_it_only=True),
    box=cut([(body, red)], (.9, .1, .1)),
    legs=cut([(m, brown) for m in table], (.3, .1, .03)),
    dark_stripe=cut([(body, red), (box(160, 352, 353, 360), navy)], (.9, .1, .1)),
    pale_stripe=cut([(body, red), (box(160, 357, 353, 365), white)], (.9, .1, .1), deep=.45, glow=.2),
    highlight=cut([(body, red)], (.9, .1, .1), band(361, 4, .5), deep=.45, glow=.2),
    pale_band=cut([(body, red)], (.9, .1, .1), band(352, 8, .9), pale=.32),
    boots=cut([(box(127, 173, 209, 373), black), (box(268, 173, 350, 369), black)], (.03, .03, .03)),
)))
`;

/** Cups and a basket with an opening, and a box with printed panels in the backdrop's colour: what stays of the openings, and what is lost of the product. */
const OPENING_CHECK = `
import importlib.util, json, sys
import numpy as np
from scipy import ndimage
spec = importlib.util.spec_from_file_location("trellis_v1", sys.argv[1])
T = importlib.util.module_from_spec(spec); spec.loader.exec_module(T)
N = 512
y, x = np.mgrid[0:N, 0:N].astype(np.float32)
def box(x0, y0, x1, y1): return (x > x0) & (x < x1) & (y > y0) & (y < y1)
def cut(solid, colour, back, print_=None, shade=.12):
    rgb = np.ones((N, N, 3)) * back
    rgb[solid] = (np.array(colour) * (.8 + .3 * np.clip((220 - x) / 300, -.5, .5))[..., None])[solid]
    if print_ is not None: rgb[print_] = (back * (1 - shade * np.clip((x - 150) / 250, 0, 1)))[print_][:, None]
    rgb = ndimage.gaussian_filter(rgb, (.8, .8, 0)) + np.random.default_rng(1).normal(0, .003, rgb.shape)
    rgb = np.clip(rgb, 0, 1).astype(np.float32)
    kept = T.without_shadow(rgb, T.backdrop_mask(rgb)) > .5
    whole = solid | print_ if print_ is not None else solid
    opening = ndimage.binary_erosion(ndimage.binary_fill_holes(whole) & ~whole, iterations=3)
    lost = ndimage.binary_erosion(whole, iterations=3) & ~kept
    return [round(float(kept[opening].mean()), 4) if opening.any() else 0, round(float(lost.sum() / whole.sum()), 4)]
r = np.hypot((x - 310) / 75, (y - 260) / 80); a = np.hypot((x - 256) / 90, (y - 190) / 110)
ring = np.hypot(x - 345, y - 230)
mug = box(130, 150, 310, 380) | ((ring < 58) & (ring > 38))
cup = box(130, 150, 310, 380) | ((r < 1) & (r > .62) & (x >= 305))
basket = box(120, 190, 392, 380) | ((a < 1) & (a > .82) & (y <= 192))
pack = box(130, 110, 380, 400)
bottle = box(170, 60, 342, 460)
out = {}
for name, back in dict(grey=.83, white=.97, blank=1.0).items():
    out["cup, " + name] = cut(cup, (.7, .1, .1), back)
    out["black cup, " + name] = cut(cup, (.06, .06, .06), back)
    out["mug, " + name] = cut(mug, (.06, .06, .06), back)
    out["basket, " + name] = cut(basket, (.45, .28, .12), back)
    for label, where in dict(panel=box(180, 180, 330, 330), frame=box(148, 128, 362, 382), side=box(145, 150, 365, 260)).items():
        out[label + ", " + name] = cut(pack, (.1, .3, .7), back, where)
    # Labels as light as the backdrop, on something as narrow as a bottle.
    for shade in (0, .02, .05):
        for label, where in dict(wide=box(180, 200, 332, 320), middle=box(200, 200, 312, 330), foot=box(185, 300, 327, 448), corner=box(210, 66, 336, 200)).items():
            out[f"{label} label {shade}, {name}"] = cut(bottle, (.1, .3, .2), back, where, shade)
print(json.dumps(out))
`;

const NODES = "workers/ai-image-video/comfy/custom_nodes/openreel_locked";

/** What the check prints about the cutout's code, or nothing where no Python here has numpy and scipy. */
async function askPython<T>(check: string): Promise<T | null> {
	const { spawnSync } = await import("node:child_process");
	const run = ["python3", "/usr/bin/python3"]
		.map((python) =>
			spawnSync(python, ["-c", check, join(import.meta.dirname, "..", NODES, "trellis_v1.py")], {
				encoding: "utf8",
				env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
			}),
		)
		.find((r) => !r.error && !/No module named '(numpy|scipy)/.test(r.stderr));
	if (!run) return null;
	assert.equal(run.status, 0, run.stderr);
	return JSON.parse(run.stdout) as T;
}

test("the shaded floor at a product's foot is not cut out with it, and its legs, stripes, highlights and black parts stay", async (t) => {
	const cut = await askPython<Record<string, [number, number]>>(FOOT_CHECK);
	if (!cut) return t.skip("no Python with numpy and scipy here");
	for (const [product, [lost, floor]] of Object.entries(cut)) {
		// Beside the duck, higher up, a little of the floor stays.
		assert.ok(floor < (product === "duck" ? 0.03 : 0.005), `${product}: ${floor} of floor left`);
		assert.ok(lost < 0.004, `${product}: ${lost} of it lost`);
	}
});

test("the opening of a handle is not cut out with the product, and a label in the backdrop's colour stays", async (t) => {
	assert.equal(read(`${NODES}/trellis_v1.py`), read("workers/zerogpu-studio/mesh/openreel_locked/trellis_v1.py"));
	const cut = await askPython<Record<string, [number, number]>>(OPENING_CHECK);
	if (!cut) return t.skip("no Python with numpy and scipy here");
	for (const [product, [opening, lost]] of Object.entries(cut)) assert.ok(opening < 0.02 && lost < 0.002, `${product}: ${opening} of the opening kept, ${lost} of it lost`);
});

/** White and coloured cups on a light, a grainy and a black backdrop: how much of each the key lets go of, and whether the node refuses it. */
const PALE_CHECK = `
import importlib.util, json, sys
import numpy as np
from scipy import ndimage
spec = importlib.util.spec_from_file_location("trellis_v1", sys.argv[1])
T = importlib.util.module_from_spec(spec); spec.loader.exec_module(T)
N = 1024
y, x = np.mgrid[0:N, 0:N].astype(np.float32)
ring = np.hypot(x - 690, y - 460)
cup = ((x > 260) & (x < 620) & (y > 300) & (y < 760)) | ((ring < 116) & (ring > 76))
label = (x > 360) & (x < 520) & (y > 420) & (y < 620)
def cut(colour, back, grain=0.0):
    rng = np.random.default_rng(1)
    rgb = np.ones((N, N, 3)) * back * (1 - .05 * y / N)[..., None]
    rgb += ndimage.gaussian_filter(rng.normal(0, 1, (N, N)), 2)[..., None] * grain
    rgb[cup] = (np.array(colour) * (1 - .02 * np.clip((x - 260) / 360, 0, 1))[..., None])[cup]
    rgb[label] = (.1, .2, .5)
    rgb = ndimage.gaussian_filter(rgb, (1, 1, 0)) + rng.normal(0, .003, rgb.shape)
    rgb = np.clip(rgb, 0, 1).astype(np.float32)
    mask = T.backdrop_mask(rgb)
    try: T.check_whole(rgb, mask); refused = ""
    except T.PaleProduct as e: refused = str(e)
    return [round(T.eaten_by_key(rgb, mask), 3), refused]
white = (.95, .95, .94)
print(json.dumps({"white on light": cut(white, .87), "cream on light": cut((.93, .91, .86), .87), "white on black": cut(white, .01),
    "red on light": cut((.7, .1, .1), .87), "black on light": cut((.06, .06, .06), .87), "red on cloth": cut((.7, .1, .1), .6, .25), "black on black": cut((.06, .06, .06), .01)}))
`;

test("a white product on a light backdrop is refused by the mesh node, and redrawn on black from its own photo", async (t) => {
	const { BLACK_BACKDROP_PROMPT, isPaleProduct, meshOrRedrawOnBlack } = await import("../workers/ai-image-video/src/comfy-jobs.mjs");
	const desktop = await import("../lib/desktop/comfy/triposr");
	assert.equal(desktop.BLACK_BACKDROP_PROMPT, BLACK_BACKDROP_PROMPT, "the desktop redraws in the boxes' words");
	assert.doesNotMatch(BLACK_BACKDROP_PROMPT, /\b(no|not|without)\b/i, "positive wording only");
	const runs: Array<{ inputs: Record<string, unknown> }> = [];
	const meshed: string[] = [];
	const job = (refuse: (still: string) => Error | null) => {
		runs.length = 0;
		meshed.length = 0;
		return meshOrRedrawOnBlack({
			photo: "photo.png",
			image: "plain-backdrop-1.png",
			build: async (still: string) => {
				meshed.push(still);
				const err = refuse(still);
				if (err) throw err;
				return { bytes: still };
			},
			runLockedWorkflow: async (call: { inputs: Record<string, unknown> }) => {
				runs.push(call);
				return { bytes: new Uint8Array([1]) };
			},
			freeComfy: undefined,
			report: () => {},
			jobId: "job-1",
			writeInput: async () => {},
		});
	};
	const pale = new Error("PaleProduct: the product is too near its backdrop's colour, 45% of it would be lost");
	await job((still) => (still.startsWith("black") ? null : pale));
	assert.deepEqual(meshed, ["plain-backdrop-1.png", "black-backdrop-job-1.png"]);
	assert.deepEqual([runs[0].inputs.image1, runs[0].inputs.prompt], ["photo.png", BLACK_BACKDROP_PROMPT]);
	await job(() => null);
	assert.deepEqual([meshed.length, runs.length], [1, 0], "any other product is meshed as it is");
	await assert.rejects(job(() => new Error("CUDA out of memory")), /CUDA/);
	assert.equal(runs.length, 0);
	await assert.rejects(job(() => pale), /PaleProduct/, "once, not for ever");
	assert.equal(runs.length, 1);

	const cut = await askPython<Record<string, [number, string]>>(PALE_CHECK);
	if (!cut) return t.skip("no Python with numpy and scipy here");
	for (const [product, [eaten, refused]] of Object.entries(cut)) {
		const expected = product === "white on light" || product === "cream on light";
		assert.equal(Boolean(refused), expected, `${product}: ${eaten} of it lost, "${refused}"`);
		if (!refused) continue;
		assert.ok(isPaleProduct(new Error(refused)) && desktop.isPaleProduct(refused) && !desktop.needsPlainBackdrop(refused), "the callers know the node's words");
	}
});

test("a product's shadow is not cut out with it, and a white or grey product keeps its cutout", async (t) => {
	const nodes = read(`${NODES}/nodes.py`);
	// Both product nodes, and a person's cutout as it was.
	assert.equal(nodes.match(/mask = trellis_v1\.backdrop_mask\(rgb\)\n\t\tif not character:\n\t\t\ttrellis_v1\.check_whole\(rgb, mask\)\n\t\t\tmask = trellis_v1\.without_shadow\(rgb, mask\)\n/g)?.length, 2);
	const cut = await askPython<Record<string, { floor: [number, number]; product: [number, number]; same: boolean }>>(SHADOW_CHECK);
	if (!cut) return t.skip("no Python with numpy and scipy here");
	// A strong colour is thrown back on the floor beside it: a little of that stays.
	for (const [product, most] of Object.entries({ yellow: 0.02, tinted: 0.05, black: 0.02, cap: 0.02 })) {
		const { floor, product: kept } = cut[product];
		assert.ok(floor[0] > 0.08, `${product}: the key alone keeps the floor (${floor[0]})`);
		assert.ok(floor[1] < most, `${product}: ${floor[1]} of floor left`);
		assert.ok(kept[1] > kept[0] - 0.005, `${product}: ${kept}`);
	}
	assert.deepEqual([cut.grey.same, cut.white.same], [true, true], "not to be told from its shadow: left alone");
});
