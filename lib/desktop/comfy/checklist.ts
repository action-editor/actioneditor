/**
 * The Local AI checklist: what a person's ComfyUI has, and per feature
 * whether it is ready, what to download, or why this computer cannot run it
 * yet (the desktop ComfyUI plan, sections 2 and "Platform matrix").
 *
 * ComfyUI is asked by the desktop app's main process (a page cannot: ComfyUI
 * refuses requests whose Origin is another site). Pure apart from the
 * `fetch` passed in.
 */
import { type SmallMacChoice, WAN_5B_FILES, WAN_5B_KIND, type WanModel, wan5bNodes, wanModelFor } from "./wan-5b";
import { modelVariant, type ModelVariant, variantFiles, variantNodes } from "./variants";
import { LOCAL_AI_FEATURES, type LocalAiFeature, type LocalAiFeatureId, type ModelFile, modelFoldersNeeded, OUR_PACK_NODES } from "./features";

/** What ComfyUI answered about itself. */
export interface ComfyFacts {
	version: string | null;
	/** Python's `os.name`: "posix" (Mac, Linux) or "nt" (Windows). */
	os: string | null;
	python: string | null;
	torch: string | null;
	ramGb: number | null;
	devices: { name: string; type: string; vramGb: number | null }[];
	/** The command line it was started with: its folder and its extra model paths file are read from it. */
	argv: string[];
	/** Every node class it has loaded. */
	nodes: Set<string>;
	/** File names per model folder, as ComfyUI lists them (its own folders and every extra path). */
	models: Record<string, string[]>;
	/**
	 * ComfyUI's own folder (where main.py and its extra model paths file are),
	 * from /internal/folder_paths; null when it does not say or was started
	 * with --base-directory (its models folder is elsewhere then).
	 */
	folder?: string | null;
}

export type ComfyProbe = { up: true; facts: ComfyFacts } | { up: false; error: string };

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const GB = 2 ** 30;

function gb(bytes: unknown): number | null {
	const n = Number(bytes);
	return Number.isFinite(n) && n > 0 ? Math.round((n / GB) * 10) / 10 : null;
}

/** /system_stats as ComfyFacts' first half. Tolerates older ComfyUI that leaves fields out. */
export function parseSystemStats(body: unknown): Omit<ComfyFacts, "nodes" | "models"> {
	const root = (body && typeof body === "object" ? body : {}) as { system?: Record<string, unknown>; devices?: unknown[] };
	const system = root.system ?? {};
	const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
	return {
		version: text(system.comfyui_version),
		os: text(system.os),
		python: text(system.python_version),
		torch: text(system.pytorch_version),
		ramGb: gb(system.ram_total),
		argv: Array.isArray(system.argv) ? system.argv.map(String) : [],
		devices: (Array.isArray(root.devices) ? root.devices : []).map((raw) => {
			const device = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
			return { name: String(device.name ?? ""), type: String(device.type ?? ""), vramGb: gb(device.vram_total) };
		}),
	};
}

/**
 * ComfyUI's own folder from its /internal/folder_paths answer: the parent of
 * the models folder its checkpoints live in. null under --base-directory,
 * which moves models/ away from main.py, or when the answer has no such path.
 */
export function comfyFolderFromPaths(body: unknown, argv: readonly string[]): string | null {
	if (argv.includes("--base-directory")) return null;
	const paths = body && typeof body === "object" ? (body as Record<string, unknown>).checkpoints : null;
	const first = Array.isArray(paths) && typeof paths[0] === "string" ? paths[0] : "";
	const match = /^(.+)[\\/]models[\\/]checkpoints[\\/]?$/.exec(first);
	return match ? match[1] : null;
}

/**
 * Ask a ComfyUI at `origin` everything the checklist needs. A refused or
 * failed /system_stats means it is not there; the other calls are allowed to
 * fail (an old ComfyUI without /models/<folder>), leaving their part empty.
 */
export async function probeComfy(origin: string, fetchImpl: FetchLike = fetch, timeoutMs = 4000): Promise<ComfyProbe> {
	const get = async (path: string, ms = timeoutMs) => {
		const res = await fetchImpl(`${origin}${path}`, { signal: AbortSignal.timeout(ms) });
		if (!res.ok) throw new Error(`${path} answered ${res.status}`);
		return res.json();
	};
	let stats: unknown;
	try {
		stats = await get("/system_stats");
	} catch (err) {
		return { up: false, error: err instanceof Error ? err.message : String(err) };
	}
	const base = parseSystemStats(stats);
	if (!base.devices.length && !base.python && !base.version) return { up: false, error: "that address is not a ComfyUI" };
	let nodes = new Set<string>();
	try {
		// Every node's description: a few MB on a large install, so more time.
		nodes = new Set(Object.keys((await get("/object_info", 30_000)) as Record<string, unknown>));
	} catch {
		/* left empty: every row then asks for nodes */
	}
	const models: Record<string, string[]> = {};
	await Promise.all(
		modelFoldersNeeded().map(async (folder) => {
			try {
				const list = await get(`/models/${encodeURIComponent(folder)}`);
				models[folder] = Array.isArray(list) ? list.map(String) : [];
			} catch {
				models[folder] = [];
			}
		}),
	);
	let folder: string | null = null;
	try {
		folder = comfyFolderFromPaths(await get("/internal/folder_paths"), base.argv);
	} catch {
		/* an older ComfyUI: the person picks the folder */
	}
	return { up: true, facts: { ...base, nodes, models, folder } };
}

/**
 * The kind of computer ComfyUI is running its models on, by its first
 * device. A ROCm Torch calls an AMD card "cuda", so the name decides.
 */
export type ComfyPlatform = "nvidia-linux" | "nvidia-windows" | "apple" | "amd" | "intel" | "cpu" | "other";

export function comfyPlatform(facts: Pick<ComfyFacts, "devices" | "os">): ComfyPlatform {
	const device = facts.devices[0];
	if (!device) return "other";
	const type = device.type.toLowerCase();
	const name = device.name.toLowerCase();
	if (type === "mps") return "apple";
	if (type === "cpu") return "cpu";
	if (type === "xpu") return "intel";
	if (/\b(amd|radeon)\b/.test(name)) return "amd";
	if (type === "cuda") return facts.os === "nt" ? "nvidia-windows" : "nvidia-linux";
	return "other";
}

/**
 * Where each built feature may run (stage 0 of the plan: a cell turns on
 * only once it has run on a real machine; until then the cloud runs it).
 * `beta`: on, with a "Beta" label, while that system has not had a real run.
 */
export const PLATFORM_SUPPORT: Partial<Record<LocalAiFeatureId, Partial<Record<ComfyPlatform, "on" | "beta">>>> = {
	// Apple chips and AMD read the GGUF/bf16 variants (stage 4, D12, variants.ts): Beta until one has run there.
	"generate-image": { "nvidia-linux": "on", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	"edit-image": { "nvidia-linux": "on", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// fp8mixed weights and no GGUF/bf16 variant yet: NVIDIA only, Beta until it has run on a desktop.
	"edit-image-2511": { "nvidia-linux": "beta", "nvidia-windows": "beta" },
	// The small-Mac 5B's GGUF graph (our pack's GGUF loaders): any graphics that runs Animate image.
	"fast-video": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// Built-in Wan nodes, fp8 weights (stage 3): Beta until the parity run.
	"animate-image": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// Animate image's draft on a distill pair: where Animate image runs.
	"fast-previews": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// The same nodes and weights family as Animate image (stage 7).
	"text-to-video": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// Wan 2.2 S2V on built-in nodes (D14): as Animate image.
	"talking-video": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	"talking-scene": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta" },
	// TripoSR (D16): plain PyTorch, so any graphics ComfyUI runs on; Beta until each kind of computer has run it.
	"product-3d": { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta", intel: "beta", cpu: "beta" },
	// Vulkan, so any graphics; Beta everywhere until a desktop has run it (the boxes run the same program).
	upscale: { "nvidia-linux": "beta", "nvidia-windows": "beta", apple: "beta", amd: "beta", intel: "beta", cpu: "beta", other: "beta" },
	// Serves the job host, which runs where Edit image does (stage 7).
	"picture-checks": { "nvidia-linux": "beta", "nvidia-windows": "beta" },
	// The job host again, with Animate image and Talking video's Wan (stage 7, D19).
	interview: { "nvidia-linux": "beta", "nvidia-windows": "beta" },
};

/** The programs the app runs itself, for rows with engine "helper": installed, or the bytes to download (null: no build here). */
export interface HelperFacts {
	upscale?: { installed: boolean; downloadBytes: number | null };
	"picture-checks"?: { installed: boolean; downloadBytes: number | null };
	interview?: { installed: boolean; downloadBytes: number | null };
}

/** Why a platform cannot run a feature yet, for the ❌ row. */
export type NotHereReason =
	| "apple-fp8"
	| "amd"
	| "intel"
	| "cpu"
	| "other"
	| "later"
	/** A Mac under 64 GB: the 14B does not fit, and the person sends these elsewhere (or it is under 16 GB). */
	| "small-mac";

export type ChecklistStatus =
	/** Every node and file is there: jobs run on this computer. */
	| "ready"
	/** Files to download (and nothing else missing). */
	| "download"
	/** The files are on disk in our folder but ComfyUI has not loaded the folder yet: restart it. */
	| "restart"
	/** A built-in node is missing: this ComfyUI is older than the workflow. */
	| "update-comfy"
	/** Files in place; only our pack's nodes are missing: "Install Action Editor nodes". */
	| "install-nodes"
	/** Not on this computer yet; the cloud runs it. */
	| "not-here";

export interface ChecklistRow {
	id: LocalAiFeatureId;
	status: ChecklistStatus;
	beta: boolean;
	/** Runs, but the card or memory is below the comfortable size. */
	slow: boolean;
	missingFiles: ModelFile[];
	downloadBytes: number;
	missingNodes: string[];
	reason?: NotHereReason;
	/** The smaller Wan 2.2 5B runs it on this Mac (D13). */
	model?: "wan-5b";
}

export interface Checklist {
	platform: ComfyPlatform;
	vramGb: number | null;
	ramGb: number | null;
	rows: ChecklistRow[];
	/** Which files this computer reads (variants.ts): the boxes' fp8, or GGUF/bf16 on Apple chips and AMD. */
	variant: ModelVariant;
	/** Which Wan animates here (wan-5b.ts, D13): the 14B, the 5B on a small Mac, or none (elsewhere). */
	wanModel: WanModel;
	/** A Mac's unified memory, which decides that; null elsewhere. */
	memoryGb: number | null;
	/** The job kinds this computer runs now (`/api/v1/info`). */
	readyKinds: string[];
}

function notHereReason(feature: LocalAiFeature, platform: ComfyPlatform): NotHereReason {
	if (!feature.built) return "later";
	if (platform === "apple") return "apple-fp8";
	if (platform === "amd" || platform === "intel" || platform === "cpu") return platform;
	return "other";
}

/** The rows the 5B runs on a small Mac, and every row that needs the Wan 14B. */
const WAN_5B_FEATURES: readonly LocalAiFeatureId[] = ["animate-image", "text-to-video"];
const WAN_14B_FEATURES: readonly LocalAiFeatureId[] = ["animate-image", "text-to-video", "fast-previews", "talking-video", "talking-scene"];

/** A file ComfyUI lists, by name, in its folder or a subfolder of it. */
function listed(models: Record<string, string[]>, file: ModelFile): boolean {
	return (models[file.folder] ?? []).some((entry) => entry === file.name || entry.split(/[\\/]/).pop() === file.name);
}

/**
 * The rows. `ownFiles` holds `folder/name` for the model files already in the
 * app's own model folder: when ComfyUI does not list one of those, it has not
 * read that folder yet (the extra paths file is read at start) and needs a restart.
 */
export function buildChecklist(
	facts: ComfyFacts,
	ownFiles: ReadonlySet<string> = new Set(),
	helpers: HelperFacts = {},
	prefs: { smallMac?: SmallMacChoice } = {},
): Checklist {
	const platform = comfyPlatform(facts);
	const vramGb = facts.devices[0]?.vramGb ?? null;
	const variant = modelVariant(platform);
	const memoryGb = platform === "apple" ? (facts.ramGb ?? vramGb) : null;
	const wanModel = wanModelFor(platform, memoryGb, prefs.smallMac);
	const rows = LOCAL_AI_FEATURES.map((feature): ChecklistRow => {
		const support = PLATFORM_SUPPORT[feature.id]?.[platform];
		const base = { id: feature.id, beta: support === "beta", slow: false, missingFiles: [], downloadBytes: 0, missingNodes: [] };
		if (!feature.built || !support) return { ...base, status: "not-here", reason: notHereReason(feature, platform) };
		// A Mac too small for the 14B: Animate image and Text to video on the 5B (or elsewhere, by
		// choice); what only the 14B does (talking, the draft pair) goes elsewhere.
		const on5b = wanModel === "5b" && WAN_5B_FEATURES.includes(feature.id);
		if (wanModel !== "14b" && WAN_14B_FEATURES.includes(feature.id) && !on5b) return { ...base, status: "not-here", reason: "small-mac" };
		if (feature.engine === "helper") {
			const helper = helpers[feature.id as keyof HelperFacts];
			if (!helper || (!helper.installed && helper.downloadBytes == null)) return { ...base, status: "not-here", reason: "other" };
			return { ...base, status: helper.installed ? "ready" : "download", downloadBytes: helper.installed ? 0 : (helper.downloadBytes ?? 0) };
		}
		const files = on5b ? [...WAN_5B_FILES] : variantFiles(feature.files, variant);
		const missingNodes = (on5b ? wan5bNodes() : variantNodes(feature.nodes, feature.files, variant)).filter((node) => !facts.nodes.has(node));
		const missingFiles = files.filter((file) => !listed(facts.models, file));
		const toDownload = missingFiles.filter((file) => !ownFiles.has(`${file.folder}/${file.name}`));
		const slow =
			!on5b &&
			((feature.comfortableVramGb != null && vramGb != null && vramGb < feature.comfortableVramGb) ||
				(feature.minRamGb != null && facts.ramGb != null && facts.ramGb < feature.minRamGb));
		const builtInMissing = missingNodes.some((node) => !OUR_PACK_NODES.includes(node));
		const status: ChecklistStatus = builtInMissing
			? "update-comfy"
			: toDownload.length
				? "download"
				: missingFiles.length
					? "restart"
					: missingNodes.length
						? "install-nodes"
						: "ready";
		return {
			...base,
			status,
			slow,
			missingFiles: toDownload,
			downloadBytes: toDownload.reduce((sum, file) => sum + file.minBytes, 0),
			missingNodes,
			...(on5b ? { model: "wan-5b" as const } : {}),
		};
	});
	const readyKinds = rows
		.filter((row) => row.status === "ready")
		.flatMap((row) => LOCAL_AI_FEATURES.find((feature) => feature.id === row.id)?.jobKinds ?? []);
	// Marks the 5B, so the account route and the interview leave this computer the 14B's work.
	if (wanModel === "5b" && readyKinds.some((kind) => kind === "i2v" || kind === "t2v")) readyKinds.push(WAN_5B_KIND);
	return { platform, vramGb, ramGb: facts.ramGb, rows, variant, wanModel, memoryGb, readyKinds };
}

/** A ComfyUI that listens beyond this computer: it has no login, so anyone on the network could use it. */
export function listensOnNetwork(argv: readonly string[]): boolean {
	const at = argv.lastIndexOf("--listen");
	if (at < 0) return false;
	const value = argv[at + 1];
	// `--listen` alone means 0.0.0.0.
	if (!value || value.startsWith("--")) return true;
	return value
		.split(",")
		.map((host) => host.trim())
		.some((host) => host !== "127.0.0.1" && host !== "localhost" && host !== "::1");
}
