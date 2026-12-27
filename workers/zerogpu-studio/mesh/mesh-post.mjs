// The steps a GPU box runs on a TRELLIS model after the node (workers/ai-image-video/src/comfy-jobs.mjs
// buildTrellisMesh and runProductMeshJob), on this Space's CPU with Node. The four files beside this one are
// the box's own, copied byte for byte (test/studio-space-mesh.test.ts).
//
//   node mesh-post.mjs solidify <in.glb> <out.glb>   caps a missing back; prints {husk, plate, rejects}
//   node mesh-post.mjs finish   <in.glb> <out.glb>   spreads the texture past its seams, drops unused data
import { readFileSync, writeFileSync } from "node:fs";
import { dilateGlbAtlases } from "./atlas-dilate.mjs";
import { huskRejectsJob, solidifyGlb } from "./mesh-solidify.mjs";
import { compactGlb } from "./viseme-morphs.mjs";

const [op, input, output] = process.argv.slice(2);
const bytes = new Uint8Array(readFileSync(input));
if (op === "solidify") {
	const solid = solidifyGlb(bytes);
	writeFileSync(output, solid.bytes);
	console.log(JSON.stringify({ husk: Boolean(solid.husk), plate: solid.plate ?? null, rejects: huskRejectsJob(solid, false) }));
} else if (op === "finish") {
	const painted = dilateGlbAtlases(bytes, { blendSeams: false });
	writeFileSync(output, compactGlb(painted.bytes));
	console.log(JSON.stringify({ dilated: painted.dilated !== false }));
} else {
	console.error("mesh-post.mjs: solidify or finish");
	process.exit(2);
}
