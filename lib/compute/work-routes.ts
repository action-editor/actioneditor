/**
 * "Where work runs" for generation: one row per
 * kind of work, each an ordered list of runners, and the model the row uses.
 *
 * The rows live beside the five older routes in the browser AI preference (Settings → AI Models →
 * "Where work runs") and are account fields (lib/browser-ai/account-route-fields.ts): a change
 * reaches every device, and the relay reads them for jobs sent from anywhere (an MCP call too).
 *
 * Runners, in the person's words:
 * - `desktop`: this computer's Local AI (the desktop app's ComfyUI). Server side: the person's
 *   desktop machines linked to the account (`gpu-desktop-*`).
 * - `gpu`: the person's own GPU machine (Settings → My GPU, the AWS machine).
 * - `site`: this site's backend (its boxes, on the plan or credits).
 * - `huggingface`: the person's own Hugging Face: our public studio Space run with their Hugging
 *   Face sign-in, so it spends their ZeroGPU minutes (lib/compute/hf-studio.ts, D5 as amended
 *   2026-12-08). Up when the account has a working connection and the studio runs the job. The
 *   editor tab runs it; the server's own routing has no Hugging Face path yet.
 *
 * The first runner in a row that is up takes the job. When the person's own runners ahead of the site
 * are set up but none can take it now (off, unreachable, out of Hugging Face minutes), the row's
 * standing choice decides (D4, {@link decideRunner}): wait for them, or the site's backend. With no
 * choice yet the editor asks once and keeps the answer (`<row>WhenDown`); a row without the site in it
 * always waits. Nothing of the person's set up: the site, as before. No row stored: today's order
 * (this computer, then My GPU when it takes jobs, then the site).
 *
 * Pure; the editor and the relay supply what is up.
 */

export const GENERATION_KINDS = ["imageGen", "imageEdit", "video", "talking", "interview", "mesh", "room3d"] as const;
export type GenerationKind = (typeof GENERATION_KINDS)[number];

export const WORK_RUNNERS = ["desktop", "gpu", "huggingface", "site"] as const;
export type WorkRunner = (typeof WORK_RUNNERS)[number];

/** The runners routing can send work to today. */
export const RUNNABLE_RUNNERS: ReadonlySet<WorkRunner> = new Set(["desktop", "gpu", "huggingface", "site"]);

/** The preference field that holds each row's order, a comma list such as "gpu,site". */
export const RUN_ORDER_FIELD = {
	imageGen: "imageGenRun",
	imageEdit: "imageEditRun",
	video: "videoRun",
	talking: "talkingRun",
	interview: "interviewRun",
	mesh: "meshRun",
	room3d: "room3dRun",
} as const satisfies Record<GenerationKind, string>;

/**
 * The runners a row can use. A talking scene (one still and a script, Wan S2V) and a street interview
 * run on this computer's Local AI, the person's Hugging Face or the site: My GPU has neither kind.
 * A 3D model of a product (one photo) runs on this computer's Local AI (TripoSR), the person's
 * Hugging Face (TRELLIS on the studio Space, on their ZeroGPU minutes, run from the tab) or the site
 * (TRELLIS on its boxes). A set's
 * 3D room (and, from stage 3b, a Blender bake of a model) runs on the person's Hugging Face (the studio
 * Space: wall photos on their ZeroGPU minutes, Blender on its CPU, run from the tab) or the site.
 * Avatars run on the site only and have no row.
 */
export const ROW_RUNNERS: Readonly<Record<GenerationKind, readonly WorkRunner[]>> = {
	imageGen: WORK_RUNNERS,
	imageEdit: WORK_RUNNERS,
	video: WORK_RUNNERS,
	talking: ["desktop", "huggingface", "site"],
	interview: ["desktop", "huggingface", "site"],
	mesh: ["desktop", "huggingface", "site"],
	room3d: ["huggingface", "site"],
};

/**
 * What a row does when the person's own runners in it are set up but none can take the job (D4):
 * `wait` for one of them, or `site` (this site's backend, on the plan or credits). Absent: ask once.
 */
export type WhenDown = "wait" | "site";
/** What the field may hold: a choice, or `ask` (the person put it back to asking). */
export const WHEN_DOWN_VALUES = ["ask", "wait", "site"] as const;
export type WhenDownValue = (typeof WHEN_DOWN_VALUES)[number];

/** The preference field that holds each row's {@link WhenDown}. */
export const WHEN_DOWN_FIELD = {
	imageGen: "imageGenWhenDown",
	imageEdit: "imageEditWhenDown",
	video: "videoWhenDown",
	talking: "talkingWhenDown",
	interview: "interviewWhenDown",
	mesh: "meshWhenDown",
	room3d: "room3dWhenDown",
} as const satisfies Record<GenerationKind, string>;
export type WhenDownField = (typeof WHEN_DOWN_FIELD)[GenerationKind];
export const WHEN_DOWN_FIELDS: readonly WhenDownField[] = Object.values(WHEN_DOWN_FIELD);

export function parseWhenDown(raw: unknown): WhenDownValue | undefined {
	return typeof raw === "string" && (WHEN_DOWN_VALUES as readonly string[]).includes(raw) ? (raw as WhenDownValue) : undefined;
}

export type RunOrderField = (typeof RUN_ORDER_FIELD)[GenerationKind];
export const RUN_ORDER_FIELDS: readonly RunOrderField[] = Object.values(RUN_ORDER_FIELD);

/** The model a row uses, with the same values the tools take (`editModel`, `videoModel`). */
export const IMAGE_EDIT_MODELS = ["klein", "qwen-edit-2511"] as const;
export const VIDEO_MODELS = ["wan-14b", "wan-5b"] as const;
export type ImageEditModel = (typeof IMAGE_EDIT_MODELS)[number];
export type VideoModel = (typeof VIDEO_MODELS)[number];
export const ROW_MODEL_FIELDS = ["imageEditModel", "videoModel"] as const;
export type RowModelField = (typeof ROW_MODEL_FIELDS)[number];

/**
 * The order while a row is not set. The person's own Hugging Face comes before the site (owner,
 * 2026-12-10): connecting it means using it, and a guest has no site to fall back to. Each runner
 * is only taken when it is connected and up, so this changes nothing for anyone who has not
 * connected Hugging Face.
 */
export const DEFAULT_RUN_ORDER: readonly WorkRunner[] = ["desktop", "gpu", "huggingface", "site"];

/** The order stored as text, or null when it is not one. Unknown names and repeats are refused. */
export function parseRunOrder(raw: unknown): WorkRunner[] | null {
	if (typeof raw !== "string") return null;
	const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
	if (names.length === 0) return null;
	const seen = new Set<string>();
	for (const name of names) {
		if (!(WORK_RUNNERS as readonly string[]).includes(name) || seen.has(name)) return null;
		seen.add(name);
	}
	return names as WorkRunner[];
}

export function formatRunOrder(order: readonly WorkRunner[]): string {
	return [...new Set(order)].join(",");
}

/** A stored model choice, or undefined when the field holds none of the row's values. */
export function parseRowModel(field: RowModelField, raw: unknown): string | undefined {
	const allowed: readonly string[] = field === "imageEditModel" ? IMAGE_EDIT_MODELS : VIDEO_MODELS;
	return typeof raw === "string" && allowed.includes(raw) ? raw : undefined;
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

/**
 * The row a tool call belongs to, or null for work these rows do not cover (a talking scene with a
 * cast, a mesh). A scene with no script is a silent video; one with a script, a talking scene.
 */
export function generationKindForTool(tool: string, args: Record<string, unknown> | null | undefined): GenerationKind | null {
	if (tool === "editor_generate_image") return "imageGen";
	if (tool === "editor_compose_image") return "imageEdit";
	if (tool === "editor_animate_image") return str(args?.provider).toLowerCase() === "chrome" ? null : "video";
	if (tool === "editor_animate_scene") {
		if (Array.isArray(args?.cast) && args.cast.length) return null;
		return str(args?.script).trim() ? "talking" : "video";
	}
	if (tool === "editor_interview") return "interview";
	if (tool === "editor_generate_product_mesh") return "mesh";
	return null;
}

/** The row for a machine job kind (the editor's own buttons: Generate image, Edit image, Animate). */
export function generationKindForMachineKind(kind: string): GenerationKind | null {
	if (kind === "txt2img") return "imageGen";
	if (kind === "image_edit" || kind === "image_edit_2511") return "imageEdit";
	if (kind === "i2v" || kind === "t2v" || kind === "video_5b" || kind === "i2v_draft") return "video";
	if (kind === "talking_scene") return "talking";
	if (kind === "interview") return "interview";
	if (kind === "product_mesh") return "mesh";
	if (kind === "room" || kind === "object_bake") return "room3d";
	return null;
}

/** What routing needs from the stored preference: the raw fields, as kept. */
export type WorkRoutePreference = Partial<Record<RunOrderField | RowModelField | WhenDownField, unknown>>;

/**
 * A row's order. A row not set follows today's switches: My GPU's "Use it for AI images and video"
 * (`gpuRunsJobs: false`) leaves it out.
 */
export function runOrderFor(kind: GenerationKind, pref: WorkRoutePreference | null | undefined, opts: { gpuRunsJobs?: boolean } = {}): WorkRunner[] {
	const allowed = ROW_RUNNERS[kind];
	const stored = parseRunOrder(pref?.[RUN_ORDER_FIELD[kind]]);
	if (stored) {
		const kept = stored.filter((r) => allowed.includes(r));
		return kept.length > 0 ? kept : ["site"];
	}
	return DEFAULT_RUN_ORDER.filter((r) => allowed.includes(r) && (r !== "gpu" || opts.gpuRunsJobs !== false));
}

/** Whether a row was set by the person (not today's default). */
export function rowIsSet(kind: GenerationKind, pref: WorkRoutePreference | null | undefined): boolean {
	return parseRunOrder(pref?.[RUN_ORDER_FIELD[kind]]) !== null;
}

/**
 * The row's standing choice for when its own runners are down (D4). A row the person set without the
 * site in it always waits: they took the site out. Null: not chosen yet, ask.
 */
export function whenDownFor(kind: GenerationKind, pref: WorkRoutePreference | null | undefined): WhenDown | null {
	const stored = parseRunOrder(pref?.[RUN_ORDER_FIELD[kind]]);
	if (stored && !stored.includes("site")) return "wait";
	const choice = parseWhenDown(pref?.[WHEN_DOWN_FIELD[kind]]);
	return choice === "wait" || choice === "site" ? choice : null;
}

/**
 * How each of the person's own runners stands for one job: `up` (can take it now), `down` (set up
 * for this job but cannot take it now: off, unreachable, out of minutes). A runner left out is not
 * set up for it here (not connected, or it does not run this kind), and routing passes it by.
 */
export type RunnerStates = Partial<Record<Exclude<WorkRunner, "site">, "up" | "down">>;

/** Where a job goes: a runner, or wait for the listed ones (D4), or ask the person which. */
export type RunnerDecision =
	| { go: WorkRunner }
	| { wait: Array<Exclude<WorkRunner, "site">> }
	| { ask: Array<Exclude<WorkRunner, "site">> };

/**
 * D4: the first of the person's runners ahead of the site that is up takes the job. When some of them
 * are set up but all of those are down, the row's choice decides: the site, wait for them, or (not
 * chosen yet) ask. When none of them is set up for this job, the site, as before.
 */
export function decideRunner(order: readonly WorkRunner[], states: RunnerStates, whenDown: WhenDown | null): RunnerDecision {
	const down: Array<Exclude<WorkRunner, "site">> = [];
	for (const runner of order) {
		if (runner === "site") break;
		if (!RUNNABLE_RUNNERS.has(runner)) continue;
		const state = states[runner];
		if (state === "up") return { go: runner };
		if (state === "down") down.push(runner);
	}
	if (down.length === 0) return { go: "site" };
	const choice = order.includes("site") ? whenDown : "wait";
	if (choice === "site") return { go: "site" };
	if (choice === "wait") return { wait: down };
	return { ask: down };
}

/**
 * Where the job goes: the first runner in the order that routing can use and that is up. The site
 * is up unless `up.site` is false (the site does not offer its cloud GPU, lib/site/site-gpu.ts); a
 * row with no runner up falls back to the site, or then to its first own runner (which waits).
 */
export function pickRunner(order: readonly WorkRunner[], up: Partial<Record<WorkRunner, boolean>>): WorkRunner {
	for (const runner of order) {
		if (!RUNNABLE_RUNNERS.has(runner)) continue;
		if (runner === "site" ? up.site !== false : up[runner]) return runner;
	}
	if (up.site !== false) return "site";
	return order.find((r) => r !== "site" && RUNNABLE_RUNNERS.has(r)) ?? "site";
}

/**
 * The person's own machines a job may use on the server, in the row's order: those ahead of the
 * site. Empty: the site's backend runs it even when a machine is up.
 */
export function ownMachinesBeforeSite(order: readonly WorkRunner[]): Array<"desktop" | "gpu"> {
	const out: Array<"desktop" | "gpu"> = [];
	for (const runner of order) {
		if (runner === "site") break;
		if (runner === "desktop" || runner === "gpu") out.push(runner);
	}
	return out;
}

/** The internal argument that carries {@link ownMachinesBeforeSite} to the fleet (lib/fleet/own-gpu.ts). */
export const OWN_MACHINES_ARG = "__ownMachines";

/** The machine kinds a stamped job may run on, or null when the job carries no stamp. */
export function readOwnMachinesArg(args: Record<string, unknown> | null | undefined): Array<"desktop" | "gpu"> | null {
	const v = args?.[OWN_MACHINES_ARG];
	if (!Array.isArray(v)) return null;
	return v.filter((x): x is "desktop" | "gpu" => x === "desktop" || x === "gpu");
}

/**
 * The call with its row's model filled in when the call names none. A call that names a model keeps
 * it, so an agent can still pick per call. Frame extend and speech are not touched: they ignore it.
 */
export function withRowModel(
	tool: string,
	args: Record<string, unknown>,
	pref: WorkRoutePreference | null | undefined,
): Record<string, unknown> {
	const kind = generationKindForTool(tool, args);
	if (kind === "imageEdit" && !str(args.editModel).trim()) {
		const model = parseRowModel("imageEditModel", pref?.imageEditModel);
		if (model && model !== "klein") return { ...args, editModel: model };
	}
	if (kind === "video" && !str(args.videoModel).trim()) {
		const model = parseRowModel("videoModel", pref?.videoModel);
		// The 5B takes no end frame: a call with one stays on the 14B.
		if (model === "wan-5b" && !str(args.endImage).trim()) return { ...args, videoModel: model };
	}
	return args;
}

/**
 * The server's stamp for a job whose row the person set: which of their machines may take it
 * (`__ownMachines`), or `__cloudGpu` when none may (the existing "run on a cloud GPU" stamp). A row
 * not set, or a job that already says where it runs, is left alone.
 */
export function stampOwnMachines(
	tool: string,
	args: Record<string, unknown>,
	pref: WorkRoutePreference | null | undefined,
): Record<string, unknown> {
	const kind = generationKindForTool(tool, args);
	if (!kind || !rowIsSet(kind, pref)) return args;
	if (args.__cloudGpu === true || args[OWN_MACHINES_ARG] !== undefined || args.__runOn !== undefined) return args;
	const allowed = ownMachinesBeforeSite(runOrderFor(kind, pref));
	if (allowed.length === 0) return { ...args, __cloudGpu: true };
	if (allowed.length === 2) return args;
	return { ...args, [OWN_MACHINES_ARG]: allowed };
}
