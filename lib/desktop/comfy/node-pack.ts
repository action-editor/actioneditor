/**
 * "Install Action Editor nodes" (the desktop ComfyUI plan, section 3
 * and D2): our pack (`openreel_locked`, `0_openreel_compat`, path-clean per
 * D9) and the two packs it drives (kijai's WanVideoWrapper, VideoHelperSuite),
 * put into a person's ComfyUI only when they ask.
 *
 * - Third-party packs come as GitHub's zip of one pinned commit (no git
 *   needed; the box clones the same repositories, scripts/install-comfy.sh),
 *   unpacked with lib/desktop/node/zip-read.ts.
 * - Python packages go in with the box's filter (no flash-attn, no diffusers
 *   override) and never a Torch line, under a constraints file that holds
 *   the Torch they already have, so we cannot break it.
 * - A folder we did not write (no marker) is never touched.
 *
 * Pure: no Node, no Electron.
 */

export interface ThirdPartyPack {
	id: string;
	/** owner/name on GitHub. */
	repo: string;
	/** The commit we install. */
	sha: string;
	/** Its folder in custom_nodes. */
	folder: string;
	license: string;
	/** Only the desktop installs it (the boxes have no use for it): not in scripts/install-comfy.sh. */
	desktopOnly?: true;
}

/** Pinned 2026-12-03 to the commits a box built that day clones (it takes the latest). */
export const THIRD_PARTY_PACKS: readonly ThirdPartyPack[] = [
	{ id: "wan-wrapper", repo: "kijai/ComfyUI-WanVideoWrapper", sha: "a7439db30bed0c5b5fa437d77ae8a7bb220dfd00", folder: "ComfyUI-WanVideoWrapper", license: "Apache-2.0" },
	{ id: "video-helper", repo: "Kosinkadink/ComfyUI-VideoHelperSuite", sha: "775ae691ecbab6a6d09a2c186f95d130cf8a10d3", folder: "ComfyUI-VideoHelperSuite", license: "GPL-3.0" },
	// The GGUF loader the Mac and AMD variants read (variants.ts, D12); its requirements are gguf, sentencepiece, protobuf. Pinned 2026-12-04.
	{ id: "gguf", repo: "city96/ComfyUI-GGUF", sha: "6ea2651e7df66d7585f6ffee804b20e92fb38b8a", folder: "ComfyUI-GGUF", license: "Apache-2.0", desktopOnly: true },
];

/** Our own folders, as the box has them in custom_nodes. */
export const OUR_PACK_FOLDERS = ["openreel_locked", "0_openreel_compat"] as const;

/**
 * What our pack imports that ComfyUI does not already bring (it has torch,
 * numpy, Pillow, transformers, einops). imageio-ffmpeg gives SaveVideo an
 * FFmpeg where none is on the PATH (nodes.py _ffmpeg_exe). Product 3D on
 * TripoSR (D16) adds omegaconf (BSD-3) for its config, PyMCubes (BSD-3) in place
 * of torchmcubes (MPL-2.0, compiled), and the CPU bake's xatlas and
 * fast-simplification (both MIT). TRELLIS' extras (spconv, xformers) are
 * CUDA-only and stay on the boxes.
 */
export const OUR_PACK_REQUIREMENTS = [
	"opencv-python-headless",
	"onnxruntime",
	"trimesh",
	"scipy",
	"imageio-ffmpeg",
	"omegaconf",
	"PyMCubes",
	"xatlas",
	"fast-simplification",
] as const;

/** Written into every folder we install; its absence means the folder is someone else's. */
export const PACK_MARKER = ".action-editor-pack.json";

export interface PackMarker {
	id: string;
	/** A commit for a third-party pack; our pack's content hash for ours. */
	version: string;
	installedAt: string;
}

export function archiveUrl(pack: ThirdPartyPack): string {
	return `https://codeload.github.com/${pack.repo}/zip/${pack.sha}`;
}

/** GitHub's zip puts everything under `<name>-<sha>/`; the path inside the pack, or null for that folder itself. */
export function insideArchive(name: string): string | null {
	const slash = name.indexOf("/");
	if (slash < 0) return null;
	const rest = name.slice(slash + 1);
	return rest && !rest.endsWith("/") ? rest : null;
}

/** Python's own clutter, left out of an install. */
export function keptInPack(rel: string): boolean {
	return !/(^|\/)(__pycache__|\.git|\.github)(\/|$)/.test(rel) && !rel.endsWith(".pyc");
}

const TORCH = /^(torch|torchvision|torchaudio|xformers|triton)$/i;
const BOX_SKIP = /^(flash.?attn|flash_attn|diffusers)$/i;

/**
 * A requirements file with the box's filter and no Torch: options (an index
 * URL could swap Torch), direct URLs and editable installs go too.
 */
export function safeRequirements(text: string): string[] {
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.replace(/\s+#.*$/, "").trim();
		if (!line || line.startsWith("#") || line.startsWith("-")) continue;
		if (/[@]|:\/\//.test(line)) continue;
		const name = line.split(/[\s<>=!~;[]/)[0];
		if (!name || TORCH.test(name) || BOX_SKIP.test(name)) continue;
		if (!out.includes(line)) out.push(line);
	}
	return out;
}

/** Holds what is installed: `torch==2.9.0+cu128` and friends, from `python -c` output of name=version lines. */
export function torchConstraints(probe: string): string[] {
	return probe
		.split(/\r?\n/)
		.map((line) => line.trim().match(/^(torch|torchvision|torchaudio)=([0-9][\w.+-]*)$/))
		.filter((m): m is RegExpMatchArray => Boolean(m))
		.map((m) => `${m[1]}==${m[2]}`);
}

/** Prints name=version for each Torch package the Python has; nothing for one it lacks. */
export const TORCH_PROBE =
	"import importlib.metadata as m\nfor n in ('torch','torchvision','torchaudio'):\n    try: print(n + '=' + m.version(n))\n    except Exception: pass";

export type PackFolderState = "absent" | "current" | "old" | "foreign";

/** What a folder in custom_nodes is, from whether it exists and its marker (null when none or unreadable). */
export function packFolderState(exists: boolean, marker: PackMarker | null, id: string, version: string): PackFolderState {
	if (!exists) return "absent";
	if (!marker || marker.id !== id) return "foreign";
	return marker.version === version ? "current" : "old";
}

export function parseMarker(text: string | null): PackMarker | null {
	if (!text) return null;
	try {
		const v = JSON.parse(text) as Partial<PackMarker>;
		return typeof v.id === "string" && typeof v.version === "string" ? { id: v.id, version: v.version, installedAt: String(v.installedAt ?? "") } : null;
	} catch {
		return null;
	}
}

/**
 * The command for a ComfyUI the app did not install: it cannot tell which
 * Python runs that one, so the person runs this with it.
 */
export function pipCommandFor(requirementsFile: string, constraintsFile: string): string {
	const q = (file: string) => (/\s/.test(file) ? `"${file}"` : file);
	return `python -m pip install -r ${q(requirementsFile)} -c ${q(constraintsFile)}`;
}
