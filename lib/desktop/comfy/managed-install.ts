/**
 * "Set up ComfyUI for me" (the desktop ComfyUI plan, D1, D6, stage 2):
 * the pins and the choices, kept here without Electron so a test can read
 * them. desktop/src/comfy-managed.ts does the downloads and runs the steps.
 *
 * What it installs, in one folder the person picked or the app's data folder:
 *  - uv (Astral; MIT or Apache-2.0) at a pinned release, checked against its sha256,
 *  - a standalone CPython from uv (uv checks its own checksums),
 *  - ComfyUI (GPL-3.0, run as a separate program) at a pinned tag, checked against its sha256,
 *  - Torch for this computer's graphics, then ComfyUI's own requirements.
 * Nothing is installed into a system Python. Licences: third-party/assets.json.
 */

export const UV_VERSION = "0.13.12";

/** uv's release file and its sha256, per `platform-arch` (Node's names). */
export const UV_ASSETS: Readonly<Record<string, { file: string; sha256: string }>> = {
	"darwin-arm64": { file: "uv-aarch64-apple-darwin.tar.gz", sha256: "d905e1a64548255c3ed1235fc933e5f7d0d5b7351d2b458c715d47577fe1412c" },
	"darwin-x64": { file: "uv-x86_64-apple-darwin.tar.gz", sha256: "ed4e96c5b2c69dc1d3f0866ad5e3b659eeb6bd3e0f2dcf60b7c7d8fa39e77e72" },
	"linux-x64": { file: "uv-x86_64-unknown-linux-gnu.tar.gz", sha256: "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee" },
	"linux-arm64": { file: "uv-aarch64-unknown-linux-gnu.tar.gz", sha256: "33566e9a9736a658745e843cae59e9d749c46b370ec1a96394a1bbae4cfc64bc" },
	"win32-x64": { file: "uv-x86_64-pc-windows-msvc.zip", sha256: "12c4aa5774d2924cbc8b9b7a6b351951f9dfc5d7f11995742ed558434114bd1d" },
	"win32-arm64": { file: "uv-aarch64-pc-windows-msvc.zip", sha256: "7c824762c7e6b38f30b3284876b58aa891373e67b759f9b70e0dfc2b4d2e2765" },
};

export function uvAssetFor(platform: string, arch: string): { url: string; file: string; sha256: string } | null {
	const asset = UV_ASSETS[`${platform}-${arch}`];
	return asset ? { ...asset, url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset.file}` } : null;
}

/** The Python ComfyUI runs on: what its own install notes ask for, and what we tested (2026-12-03). */
export const PYTHON_VERSION = "3.12";

/**
 * ComfyUI's tag. The boxes take current master (stack-plan.mjs); a managed
 * install is pinned so every computer gets the same tree, and moves with the
 * boxes by changing these two lines. Checked on a Mac 2026-12-03 (0.47.0).
 */
export const COMFYUI_TAG = "v0.47.1";
export const COMFYUI_SHA256 = "40f1c53b7ba25551830825a2208dae281c10ba6a9a417f8de677cf0112995537";
export const COMFYUI_URL = `https://codeload.github.com/comfyanonymous/ComfyUI/tar.gz/refs/tags/${COMFYUI_TAG}`;

/** The graphics card that decides the Torch build. */
export type ComfyGpuVendor = "nvidia" | "amd" | "intel" | "apple" | "none";

export interface TorchChoice {
	/** PyTorch's package index for this build; null: PyPI's default build (Apple's Metal on a Mac). */
	indexUrl: string | null;
	/** Which build, for the log and the panel. */
	label: "cuda" | "rocm" | "mps" | "cpu";
}

/**
 * The Torch build for this computer. NVIDIA gets CUDA 12.8 (it covers the
 * RTX 50 series); AMD on Linux gets ROCm; a Mac takes PyPI's build, which uses
 * Metal. AMD and Intel on Windows are "prove first" in the platform matrix,
 * so they get the processor build until a real run shows another works.
 */
export function torchFor(platform: string, vendor: ComfyGpuVendor): TorchChoice {
	if (platform === "darwin") return { indexUrl: null, label: "mps" };
	if (vendor === "nvidia") return { indexUrl: "https://download.pytorch.org/whl/cu128", label: "cuda" };
	if (vendor === "amd" && platform === "linux") return { indexUrl: "https://download.pytorch.org/whl/rocm6.4", label: "rocm" };
	return { indexUrl: "https://download.pytorch.org/whl/cpu", label: "cpu" };
}

/**
 * Space the install needs before any model, in GB, with room for uv's
 * download cache (cleared at the end). Measured on a Mac: 1.9 GB installed,
 * 1.8 GB cache. CUDA and ROCm Torch are several times larger.
 */
export function installGb(torch: TorchChoice): number {
	return torch.label === "cuda" || torch.label === "rocm" ? 14 : 5;
}

/** The steps, in order, as the panel shows them. */
export const INSTALL_STEPS = ["uv", "python", "comfyui", "torch", "packages", "start"] as const;
export type InstallStep = (typeof INSTALL_STEPS)[number];

/** The file that marks a folder as ours, so Remove deletes only a folder this app made. */
export const MANAGED_MARKER = ".action-editor-comfyui";

/** Where each part lives under the install folder. */
export function managedPaths(folder: string, platform: string, sep: "/" | "\\" = platform === "win32" ? "\\" : "/") {
	const join = (...parts: string[]) => [folder.replace(/[\\/]+$/, ""), ...parts].join(sep);
	const win = platform === "win32";
	return {
		uv: join("bin", win ? "uv.exe" : "uv"),
		pythonDir: join("python"),
		cache: join("uv-cache"),
		comfy: join("ComfyUI"),
		venv: join("venv"),
		python: win ? join("venv", "Scripts", "python.exe") : join("venv", "bin", "python"),
		marker: join(MANAGED_MARKER),
		log: join("install.log"),
	};
}

/**
 * How the app starts its own ComfyUI: on this computer only, on a port of
 * its own, never opening a browser, reading our model folder through a file
 * the app owns (so their settings are never touched and no restart dance is
 * needed for the link itself).
 */
export function managedComfyArgs(port: number, modelPathsFile: string): string[] {
	// --disable-metadata: no prompt or workflow written inside the pictures and videos it saves.
	return ["main.py", "--listen", "127.0.0.1", "--port", String(port), "--disable-auto-launch", "--disable-metadata", "--extra-model-paths-config", modelPathsFile];
}

/** A folder the person picked must be empty or already ours: we never install into their files. */
export function folderUsable(entries: readonly string[]): boolean {
	const seen = entries.filter((name) => name !== ".DS_Store" && name !== "Thumbs.db");
	return seen.length === 0 || seen.includes(MANAGED_MARKER);
}
