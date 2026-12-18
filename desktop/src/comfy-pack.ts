/**
 * "Install Action Editor nodes" (the desktop ComfyUI plan, section 3,
 * D2, D9): our node pack, shipped inside the app (its .py files are bundled as
 * text, scripts/desktop/build-main.mjs), and the two packs it drives,
 * downloaded at pinned commits. What is pinned and the rules are in
 * lib/desktop/comfy/node-pack.ts.
 *
 * Only on the person's request. A folder in custom_nodes we did not write
 * stays as it is: ours refuses to replace it, a third-party one is kept (it is
 * their own copy). The app's own ComfyUI gets the Python packages and a
 * restart; a connected one gets the files and the command to run with its own
 * Python, then a restart by the person.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, net } from "electron";
import {
	archiveUrl,
	insideArchive,
	keptInPack,
	OUR_PACK_REQUIREMENTS,
	PACK_MARKER,
	type PackMarker,
	packFolderState,
	parseMarker,
	pipCommandFor,
	safeRequirements,
	THIRD_PARTY_PACKS,
} from "../../lib/desktop/comfy/node-pack";
import { readZip } from "../../lib/desktop/node/zip-read";
import compatInit from "../../workers/ai-image-video/comfy/custom_nodes/0_openreel_compat/__init__.py";
import compatPrestartup from "../../workers/ai-image-video/comfy/custom_nodes/0_openreel_compat/prestartup_script.py";
import lockedInit from "../../workers/ai-image-video/comfy/custom_nodes/openreel_locked/__init__.py";
import lockedMeshBake from "../../workers/ai-image-video/comfy/custom_nodes/openreel_locked/mesh_bake.py";
import lockedNodes from "../../workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py";
import lockedTrellis from "../../workers/ai-image-video/comfy/custom_nodes/openreel_locked/trellis_v1.py";
import lockedTripoSR from "../../workers/ai-image-video/comfy/custom_nodes/openreel_locked/triposr_v1.py";
import tsrLicense from "../vendor/triposr/LICENSE.txt";
import tsrSystem from "../vendor/triposr/tsr/system.py";
import tsrUtils from "../vendor/triposr/tsr/utils.py";
import tsrModelsIsosurface from "../vendor/triposr/tsr/models/isosurface.py";
import tsrModelsNerfRenderer from "../vendor/triposr/tsr/models/nerf_renderer.py";
import tsrModelsNetworkUtils from "../vendor/triposr/tsr/models/network_utils.py";
import tsrModelsTokenizersImage from "../vendor/triposr/tsr/models/tokenizers/image.py";
import tsrModelsTokenizersTriplane from "../vendor/triposr/tsr/models/tokenizers/triplane.py";
import tsrModelsTransformerAttention from "../vendor/triposr/tsr/models/transformer/attention.py";
import tsrModelsTransformerBasicTransformerBlock from "../vendor/triposr/tsr/models/transformer/basic_transformer_block.py";
import tsrModelsTransformerTransformer1d from "../vendor/triposr/tsr/models/transformer/transformer_1d.py";
import { managedPipInstall } from "./comfy-managed";
import { log } from "./log";

/** Every file of our two folders (test/desktop-comfy-node-pack.test.ts checks the list against the folders), and the vendored TripoSR package. */
const OUR_FILES: Record<string, Record<string, string>> = {
	openreel_locked: {
		"__init__.py": lockedInit,
		"nodes.py": lockedNodes,
		"mesh_bake.py": lockedMeshBake,
		"trellis_v1.py": lockedTrellis,
		"triposr_v1.py": lockedTripoSR,
		// TripoSR's package, unmodified (desktop/vendor/triposr, MIT): Product 3D off CUDA (D16).
		"tsr/LICENSE.txt": tsrLicense,
		"tsr/system.py": tsrSystem,
		"tsr/utils.py": tsrUtils,
		"tsr/models/isosurface.py": tsrModelsIsosurface,
		"tsr/models/nerf_renderer.py": tsrModelsNerfRenderer,
		"tsr/models/network_utils.py": tsrModelsNetworkUtils,
		"tsr/models/tokenizers/image.py": tsrModelsTokenizersImage,
		"tsr/models/tokenizers/triplane.py": tsrModelsTokenizersTriplane,
		"tsr/models/transformer/attention.py": tsrModelsTransformerAttention,
		"tsr/models/transformer/basic_transformer_block.py": tsrModelsTransformerBasicTransformerBlock,
		"tsr/models/transformer/transformer_1d.py": tsrModelsTransformerTransformer1d,
	},
	"0_openreel_compat": { "__init__.py": compatInit, "prestartup_script.py": compatPrestartup },
};

/** Our pack's version: a hash of its files, so a newer app replaces an older install. */
const OUR_VERSION = (() => {
	const hash = createHash("sha256");
	for (const folder of Object.keys(OUR_FILES).sort()) {
		for (const name of Object.keys(OUR_FILES[folder]).sort()) hash.update(`${folder}/${name}\0${OUR_FILES[folder][name]}\0`);
	}
	return hash.digest("hex").slice(0, 16);
})();

const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

export type NodePackStep = "ours" | "wan-wrapper" | "video-helper" | "packages" | "restart";

export interface NodePackState {
	installing: boolean;
	step: NodePackStep | null;
	error: string | null;
	/** Finished: files in place (and, for the app's own ComfyUI, packages and restart done). */
	done: boolean;
	/** A connected ComfyUI: the command to run with its Python, then restart it. */
	pipCommand: string | null;
	/** Third-party folders already there that are not ours: kept as they are. */
	kept: string[];
}

let state: NodePackState = { installing: false, step: null, error: null, done: false, pipCommand: null, kept: [] };

export function nodePackState(): NodePackState {
	return { ...state, kept: [...state.kept] };
}

/** Whether our pack is in this custom_nodes folder at this app's version. */
export function nodePackInstalled(customNodes: string): boolean {
	return Object.keys(OUR_FILES).every((folder) => {
		const dest = path.join(customNodes, folder);
		return packFolderState(fs.existsSync(dest), readMarker(dest), markerId(folder), OUR_VERSION) === "current";
	});
}

const markerId = (folder: string) => `action-editor:${folder}`;

function readMarker(dir: string): PackMarker | null {
	try {
		return parseMarker(fs.readFileSync(path.join(dir, PACK_MARKER), "utf8"));
	} catch {
		return null;
	}
}

/** Write a folder beside its destination, then swap it in, so a failure leaves the old one whole. */
function writeFolder(dest: string, files: { rel: string; data: Uint8Array | string }[], marker: PackMarker): void {
	const staging = `${dest}.ae-partial`;
	fs.rmSync(staging, { recursive: true, force: true });
	for (const file of files) {
		const out = path.join(staging, ...file.rel.split("/"));
		if (!out.startsWith(staging + path.sep)) throw new Error(`unsafe path in a node pack: ${file.rel}`);
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, file.data);
	}
	fs.writeFileSync(path.join(staging, PACK_MARKER), `${JSON.stringify(marker, null, "\t")}\n`);
	fs.rmSync(dest, { recursive: true, force: true });
	fs.renameSync(staging, dest);
}

async function download(url: string): Promise<Buffer> {
	const res = await net.fetch(url, { cache: "no-store" });
	if (!res.ok || !res.body) throw new Error(`download ${url}: ${res.status}`);
	const parts: Buffer[] = [];
	let size = 0;
	const reader = res.body.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_ARCHIVE_BYTES) throw new Error(`download ${url}: larger than expected`);
		parts.push(Buffer.from(value));
	}
	return Buffer.concat(parts);
}

export interface NodePackTarget {
	/** ComfyUI's custom_nodes folder. */
	customNodes: string;
	/** The app's own ComfyUI: its folder (pip and a restart are done here). */
	managedFolder: string | null;
	/** A connected ComfyUI's Torch (from its system stats), held in the constraints file. */
	torch: string | null;
	/** Restart the app's own ComfyUI. */
	restart: () => Promise<void>;
}

/** Answers at once; the steps report through nodePackState(). */
export function installNodePack(target: NodePackTarget): { ok: true } | { ok: false; error: string } {
	if (state.installing) return { ok: true };
	if (!fs.existsSync(target.customNodes)) return { ok: false, error: `ComfyUI's custom_nodes folder is not at ${target.customNodes}.` };
	for (const folder of Object.keys(OUR_FILES)) {
		const dest = path.join(target.customNodes, folder);
		if (packFolderState(fs.existsSync(dest), readMarker(dest), markerId(folder), OUR_VERSION) === "foreign") {
			return { ok: false, error: `custom_nodes already has a folder named ${folder} that this app did not put there. Rename or remove it first.` };
		}
	}
	state = { installing: true, step: null, error: null, done: false, pipCommand: null, kept: [] };
	const current = state;
	void (async () => {
		try {
			const requirements: string[] = [...OUR_PACK_REQUIREMENTS];
			current.step = "ours";
			const installedAt = new Date().toISOString();
			for (const [folder, files] of Object.entries(OUR_FILES)) {
				const dest = path.join(target.customNodes, folder);
				if (packFolderState(fs.existsSync(dest), readMarker(dest), markerId(folder), OUR_VERSION) === "current") continue;
				writeFolder(dest, Object.entries(files).map(([rel, data]) => ({ rel, data })), { id: markerId(folder), version: OUR_VERSION, installedAt });
			}
			for (const pack of THIRD_PARTY_PACKS) {
				current.step = pack.id as NodePackStep;
				const dest = path.join(target.customNodes, pack.folder);
				const now = packFolderState(fs.existsSync(dest), readMarker(dest), pack.id, pack.sha);
				if (now === "foreign") {
					current.kept.push(pack.folder);
					continue;
				}
				if (now !== "current") {
					const entries = readZip(await download(archiveUrl(pack)), (name) => {
						const rel = insideArchive(name);
						return rel !== null && keptInPack(rel);
					});
					writeFolder(
						dest,
						entries.map((e) => ({ rel: insideArchive(e.name) as string, data: e.data })),
						{ id: pack.id, version: pack.sha, installedAt },
					);
				}
				const reqFile = path.join(dest, "requirements.txt");
				if (fs.existsSync(reqFile)) requirements.push(...safeRequirements(fs.readFileSync(reqFile, "utf8")));
			}
			current.step = "packages";
			const dir = path.join(app.getPath("userData"), "local-ai", "node-pack");
			fs.mkdirSync(dir, { recursive: true });
			const reqPath = path.join(dir, "requirements.txt");
			const constraintsPath = path.join(dir, "constraints.txt");
			fs.writeFileSync(reqPath, `${[...new Set(requirements)].join("\n")}\n`);
			if (target.managedFolder) {
				await managedPipInstall(target.managedFolder, reqPath, constraintsPath);
				current.step = "restart";
				await target.restart();
			} else {
				fs.writeFileSync(constraintsPath, target.torch ? `torch==${target.torch}\n` : "");
				current.pipCommand = pipCommandFor(reqPath, constraintsPath);
			}
			current.done = true;
			log("local-ai", `node pack ${OUR_VERSION} installed in ${target.customNodes}${current.kept.length ? `; kept ${current.kept.join(", ")}` : ""}`);
		} catch (err) {
			current.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `node pack install failed: ${current.error}`);
		} finally {
			current.installing = false;
			current.step = null;
		}
	})();
	return { ok: true };
}
