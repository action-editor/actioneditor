/**
 * Product 3D on a desktop with TripoSR (the desktop ComfyUI plan, D16).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildChecklist, type ComfyFacts } from "../lib/desktop/comfy/checklist";
import { featureById, LOCAL_AI_FEATURES, OUR_PACK_NODES } from "../lib/desktop/comfy/features";
import { OUR_PACK_REQUIREMENTS } from "../lib/desktop/comfy/node-pack";
import { savedGlb, TRIPOSR_MODEL, TRIPOSR_NODE, TRIPOSR_SOURCE_COMMIT, TRIPOSR_WORKFLOW, triposrProductGraph } from "../lib/desktop/comfy/triposr";

const read = (p: string) => readFileSync(p, "utf8");
const PACK = "workers/ai-image-video/comfy/custom_nodes/openreel_locked";
const VENDOR = "desktop/vendor/triposr";

function facts(over: Partial<ComfyFacts> = {}): ComfyFacts {
	const models: Record<string, string[]> = {};
	for (const feature of LOCAL_AI_FEATURES) for (const file of feature.files) (models[file.folder] ??= []).push(file.name);
	return {
		version: "0.3.60",
		os: "posix",
		python: "3.12.9",
		torch: "2.7.1",
		ramGb: 32,
		devices: [{ name: "mps", type: "mps", vramGb: null }],
		argv: ["main.py"],
		nodes: new Set(LOCAL_AI_FEATURES.flatMap((f) => f.nodes)),
		models,
		...over,
	};
}

test("Product 3D is TripoSR: one pinned download, the cutout a backdrop key (no U²-Net, D18)", () => {
	const feature = featureById("product-3d");
	assert.ok(feature?.built);
	assert.equal(feature.workflow, TRIPOSR_WORKFLOW);
	assert.deepEqual(feature.nodes, ["LoadImage", TRIPOSR_NODE]);
	assert.deepEqual(
		feature.files.map((f) => `${f.folder}/${f.name}`),
		["triposr/model.ckpt"],
	);
	assert.match(TRIPOSR_MODEL.url, /^https:\/\/huggingface\.co\/stabilityai\/TripoSR\/resolve\/[0-9a-f]{40}\/model\.ckpt$/);
	assert.match(TRIPOSR_MODEL.sha256 ?? "", /^[0-9a-f]{64}$/);
	assert.ok(OUR_PACK_NODES.includes(TRIPOSR_NODE));
	// The node the graph names is the one the pack registers.
	assert.match(read(`${PACK}/nodes.py`), /"TripoSRProductMesh": TripoSRProductMesh,/);
});

test("checklist: any graphics; a missing pack node asks for the pack, not a newer ComfyUI", () => {
	for (const devices of [
		[{ name: "mps", type: "mps", vramGb: null }],
		[{ name: "cuda:0 AMD Radeon RX 7900 XTX", type: "cuda", vramGb: 24 }],
		[{ name: "cuda:0 NVIDIA GeForce RTX 3060", type: "cuda", vramGb: 12 }],
	]) {
		const row = buildChecklist(facts({ devices })).rows.find((r) => r.id === "product-3d");
		assert.deepEqual([row?.status, row?.beta], ["ready", true], devices[0].name);
	}
	assert.ok(buildChecklist(facts()).readyKinds.includes("product_mesh"));

	const noPack = facts({ nodes: new Set([...facts().nodes].filter((n) => n !== TRIPOSR_NODE)) });
	const row = buildChecklist(noPack).rows.find((r) => r.id === "product-3d")!;
	assert.equal(row.status, "install-nodes");
	assert.ok(!buildChecklist(noPack).readyKinds.includes("product_mesh"));

	// Files still to fetch come first: the person can download before installing the nodes.
	const nothing = facts({ nodes: noPack.nodes, models: { ...noPack.models, triposr: [] } });
	assert.equal(buildChecklist(nothing).rows.find((r) => r.id === "product-3d")?.status, "download");

	const old = facts({ nodes: new Set([TRIPOSR_NODE]) });
	assert.equal(buildChecklist(old).rows.find((r) => r.id === "product-3d")?.status, "update-comfy");
});

test("the graph and its GLB", () => {
	const graph = triposrProductGraph("ae-mesh-1.png", true);
	assert.deepEqual(graph["1"], { class_type: "LoadImage", inputs: { image: "ae-mesh-1.png" } });
	assert.deepEqual(graph["2"].inputs, { image: ["1", 0], watertight: true, character: false });
	const meta = { filename: "openreel_packshot_1_2.glb", subfolder: "", type: "output" };
	// nodes.py _output_ui puts the same file under files, glb and mesh.
	assert.deepEqual(savedGlb({ outputs: { "2": { files: [meta], glb: [meta], mesh: [meta] } } }), meta);
	assert.equal(savedGlb({ outputs: { "2": { glb: [{ filename: "x.png" }] } } }), null);
	assert.equal(savedGlb({}), null);
});

test("the vendored package ships whole, unmodified, with its licence", () => {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const full = path.join(dir, name);
			if (statSync(full).isDirectory()) walk(full);
			else files.push(path.relative(VENDOR, full).split(path.sep).join("/"));
		}
	};
	walk(VENDOR);
	const pack = read("desktop/src/comfy-pack.ts");
	for (const file of files) {
		const dest = file === "LICENSE.txt" ? "tsr/LICENSE.txt" : file;
		assert.ok(pack.includes(`"${dest}": `), `${file} is bundled as ${dest}`);
		assert.ok(pack.includes(`"../vendor/triposr/${file}"`), `${file} is imported`);
	}
	assert.ok(files.length >= 11);
	assert.match(read(`${VENDOR}/LICENSE.txt`), /^MIT License/);
	// What we replace is never vendored or required.
	assert.match(read(`${VENDOR}/tsr/models/isosurface.py`), /from torchmcubes import marching_cubes/);
	for (const name of ["PyMCubes", "omegaconf", "xatlas", "fast-simplification"]) assert.ok((OUR_PACK_REQUIREMENTS as readonly string[]).includes(name), name);
	for (const name of OUR_PACK_REQUIREMENTS) assert.doesNotMatch(name, /torchmcubes|rembg/i);
	const assets = JSON.parse(read("third-party/assets.json")).assets as { id: string; files: string[]; version: string; license: string }[];
	const entry = assets.find((a) => a.id === "desktop-triposr");
	assert.deepEqual(entry?.files, [`${VENDOR}/**`]);
	assert.equal(entry?.license, "MIT");
	assert.ok(entry?.version.includes(TRIPOSR_SOURCE_COMMIT));
});

test("triposr_v1.py: shims before tsr, a proper rotation, no non-commercial import", () => {
	const src = read(`${PACK}/triposr_v1.py`);
	// tsr is imported only inside load_model, after install_shims().
	assert.doesNotMatch(src.split("def load_model")[0], /^\s*(from|import) tsr/m);
	assert.ok(src.indexOf("install_shims()") < src.indexOf("from tsr.system import TSR"));
	assert.match(src, /torch\.load\(weights, map_location="cpu", weights_only=True\)/);
	const script = String.raw`
import ast, json, sys
tree = ast.parse(sys.stdin.read())
ns = {}
for node in tree.body:
    if isinstance(node, ast.Assign) and node.targets[0].id in ("TSR_TO_GLTF", "FOREGROUND_RATIO", "PLATE"):
        ns[node.targets[0].id] = ast.literal_eval(node.value)
print(json.dumps(ns))
`;
	const run = spawnSync("python3", ["-I", "-c", script], { input: src, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const { TSR_TO_GLTF: m, FOREGROUND_RATIO, PLATE } = JSON.parse(run.stdout) as { TSR_TO_GLTF: number[][]; FOREGROUND_RATIO: number; PLATE: number };
	assert.deepEqual([FOREGROUND_RATIO, PLATE], [0.85, 0.5], "TripoSR's run.py preprocessing");
	const det =
		m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
	assert.equal(det, 1, "a rotation, never a mirror");
	for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.equal(m[i].reduce((s, _, k) => s + m[i][k] * m[j][k], 0), i === j ? 1 : 0);
	// TripoSR's z (up) becomes glTF's y.
	assert.deepEqual(m[2], [0, 1, 0]);
	const node = read(`${PACK}/nodes.py`);
	const triposrNode = node.slice(node.indexOf("class TripoSRProductMesh"), node.indexOf("class SubjectMask"));
	assert.doesNotMatch(`${src}\n${triposrNode}`, /nvdiffrast|diff_gaussian|diffoctreerast/);
	// rembg is only probed, inside try, and stubbed when absent.
	assert.match(src, /try:\n\t\timport rembg {2}# noqa: F401\n\texcept Exception:/);
});
