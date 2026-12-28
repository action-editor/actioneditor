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
    old = T.backdrop_mask(rgb); new = T.without_shadow(rgb, old)
    share = lambda m, where: round(float(((m > .5) & where).sum() / body.sum()), 4)
    return dict(floor=[share(old, away), share(new, away)], product=[share(old, body), share(new, body)], same=bool(np.array_equal(old, new)))
print(json.dumps(dict(yellow=cut((.95, .75, .1)), tinted=cut((.95, .75, .1), tint=.2), black=cut((.05, .05, .05)), cap=cut((.1, .25, .7), cap=True), grey=cut((.5, .5, .5)), white=cut((.95, .95, .95)))))
`;

test("a product's shadow is not cut out with it, and a white or grey product keeps its cutout", async (t) => {
	const { spawnSync } = await import("node:child_process");
	const NODES = "workers/ai-image-video/comfy/custom_nodes/openreel_locked";
	const nodes = read(`${NODES}/nodes.py`);
	// Both product nodes, and a person's cutout as it was.
	assert.equal(nodes.match(/mask = trellis_v1\.backdrop_mask\(rgb\)\n\t\tif not character:\n\t\t\tmask = trellis_v1\.without_shadow\(rgb, mask\)\n/g)?.length, 2);
	const run = ["python3", "/usr/bin/python3"]
		.map((python) =>
			spawnSync(python, ["-c", SHADOW_CHECK, join(import.meta.dirname, "..", NODES, "trellis_v1.py")], {
				encoding: "utf8",
				env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
			}),
		)
		.find((r) => !r.error && !/No module named '(numpy|scipy)/.test(r.stderr));
	if (!run) return t.skip("no Python with numpy and scipy here");
	assert.equal(run.status, 0, run.stderr);
	const cut = JSON.parse(run.stdout) as Record<string, { floor: [number, number]; product: [number, number]; same: boolean }>;
	// A strong colour is thrown back on the floor beside it: a little of that stays.
	for (const [product, most] of Object.entries({ yellow: 0.02, tinted: 0.05, black: 0.02, cap: 0.02 })) {
		const { floor, product: kept } = cut[product];
		assert.ok(floor[0] > 0.08, `${product}: the key alone keeps the floor (${floor[0]})`);
		assert.ok(floor[1] < most, `${product}: ${floor[1]} of floor left`);
		assert.ok(kept[1] > kept[0] - 0.005, `${product}: ${kept}`);
	}
	assert.deepEqual([cut.grey.same, cut.white.same], [true, true], "not to be told from its shadow: left alone");
});
