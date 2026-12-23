/**
 * `runOn` on an MCP call: where this one call runs, over the person's "Where work runs" row.
 * It extends the Run later pick
 * (lib/mcp/scheduled-run-on.ts, internal `__runOn`), which it becomes:
 *
 *   - "here" (also "tab", "browser"): a tab of the person's own, or nothing.
 *   - "site" (also "cloud"): this site's cloud (a cloud editor or GPU box), never the person's tab or
 *     machines; on the plan or credits.
 *   - "machine": one of the person's own machines (desktop app's Local AI or My GPU), or nothing.
 *   - "desktop" (also "local-ai"): the desktop app's Local AI only.
 *   - "gpu" (also "my-gpu", "aws"): the My GPU machine only.
 *   - "hf" (also "huggingface"): the person's own Hugging Face (our studio Space on their ZeroGPU
 *     minutes), run from a tab of theirs, or nothing.
 *   - "auto" or left out: the row decides, as without it.
 *
 * Which picks a tool has follows its row: AI images, edits, video, talking scenes, interviews and
 * product 3D take the row's runners; renders, writing, transcription and voiceovers take here or
 * site; a tool that runs in one place has none. A pick its tool does not have is refused with the
 * ones it has. A pick of the person's own runner never falls back to the site: when it is not on,
 * the call fails saying so and spends nothing.
 *
 * Pure.
 */

import { generationKindForTool, ROW_RUNNERS, type WorkRunner } from "@/lib/compute/work-routes";
import { VOICE_TOOLS } from "@/lib/compute/device-rows";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import { RUN_ON_ARG, RunOnError, runOnChoicesFor } from "./scheduled-run-on";

export const RUN_ON_PUBLIC_ARG = "runOn";

export type RunOnPick = "tab" | "cloud" | "machine" | "desktop" | "gpu" | "hf";

/** The public names, as an agent may spell them, to the pick they mean. */
const ALIASES: Readonly<Record<string, RunOnPick | "auto">> = {
	auto: "auto",
	default: "auto",
	here: "tab",
	tab: "tab",
	browser: "tab",
	device: "tab",
	"this-device": "tab",
	site: "cloud",
	cloud: "cloud",
	server: "cloud",
	backend: "cloud",
	machine: "machine",
	mine: "machine",
	own: "machine",
	desktop: "desktop",
	"local-ai": "desktop",
	"this-computer": "desktop",
	computer: "desktop",
	gpu: "gpu",
	"my-gpu": "gpu",
	aws: "gpu",
	hf: "hf",
	huggingface: "hf",
	"hugging-face": "hf",
	"my-hugging-face": "hf",
};

/** The public name of each pick, as tools/list and refusals say it. */
export const PICK_NAME: Readonly<Record<RunOnPick, string>> = {
	tab: "here",
	cloud: "site",
	machine: "machine",
	desktop: "desktop",
	gpu: "gpu",
	hf: "hf",
};

const RUNNER_PICK: Readonly<Record<WorkRunner, RunOnPick>> = {
	desktop: "desktop",
	gpu: "gpu",
	huggingface: "hf",
	site: "cloud",
};

/**
 * A server tool that starts another tool's job takes that tool's picks: `object_generate_mesh` makes
 * the product model `editor_generate_product_mesh` makes, filed on an object (lib/object/generate-mesh.ts).
 */
const RUNS_AS: Readonly<Record<string, string>> = { object_generate_mesh: "editor_generate_product_mesh" };

function rowTool(tool: string): string {
	return RUNS_AS[tool] ?? tool;
}

/** Tools that run in a tab or on a cloud editor, beyond the Run later list (transcription, voiceovers). */
function tabOrCloud(tool: string): boolean {
	return runOnChoicesFor(tool).includes("tab") || isSaladTranscribeTool(tool) || VOICE_TOOLS.has(tool);
}

/**
 * The picks a call has, without "auto"; empty when it runs in one place. A generation tool's depend
 * on its arguments (a scene with a script is a talking scene).
 */
export function runOnPicksFor(tool: string, args?: Record<string, unknown> | null): RunOnPick[] {
	const kind = generationKindForTool(rowTool(tool), args ?? {});
	if (kind) {
		const runners = ROW_RUNNERS[kind];
		const picks: RunOnPick[] = runners.map((r) => RUNNER_PICK[r]);
		if (runners.includes("desktop") || runners.includes("gpu")) picks.push("machine");
		return picks;
	}
	if (tabOrCloud(tool)) return ["tab", "cloud"];
	// Upscale and the like: a cloud GPU or the person's machine (the Run later picks).
	return runOnChoicesFor(tool).filter((c) => c !== "auto") as RunOnPick[];
}

/** Whether a tool can take `runOn` at all, whatever its arguments (for tools/list). */
export function toolTakesRunOn(tool: string): boolean {
	if (runOnPicksFor(tool).length > 0) return true;
	// editor_animate_scene with a cast has no row, but without one it has.
	return generationKindForTool(tool, { script: "x" }) !== null;
}

/** Split `runOn` off a call's arguments, unless the tool declares its own. */
export function takeRunOn(
	args: Record<string, unknown>,
	toolSchema?: { properties?: Record<string, unknown> } | null,
): { runOn: unknown; rest: Record<string, unknown> } {
	if (!(RUN_ON_PUBLIC_ARG in args)) return { runOn: undefined, rest: args };
	if (toolSchema?.properties && RUN_ON_PUBLIC_ARG in toolSchema.properties) return { runOn: undefined, rest: args };
	const { [RUN_ON_PUBLIC_ARG]: runOn, ...rest } = args;
	return { runOn, rest };
}

/** The pick a call asked for, "auto" for none. Throws RunOnError for one the call does not have. */
/**
 * `siteGpu`: whether this site offers its cloud GPU (lib/site/site-gpu.ts; the route passes
 * `siteGpuOfferNow() !== "nobody"`). Off: "site" is refused for GPU work. Left out: offered.
 */
export interface RunOnSite {
	siteGpu?: boolean;
}

export function resolveRunOn(tool: string, args: Record<string, unknown>, raw: unknown, site: RunOnSite = {}): RunOnPick | "auto" {
	if (raw === undefined || raw === null || raw === "") return "auto";
	const picks = runOnPicksFor(tool, args);
	const key = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[\s_]+/g, "-") : "";
	const pick = ALIASES[key];
	if (pick === "auto") return "auto";
	if (!pick || !picks.includes(pick)) {
		throw new RunOnError(
			picks.length
				? `${tool} can run on: ${["auto", ...picks.map((p) => PICK_NAME[p])].join(", ")}. Leave runOn out to follow Where work runs.`
				: `${tool} runs in one place only; leave runOn out.`,
		);
	}
	if (pick === "cloud" && site.siteGpu === false && gpuWorkTool(tool, args)) {
		const own = picks.filter((p) => p !== "cloud" && p !== "tab").map((p) => PICK_NAME[p]);
		throw new RunOnError(
			`This site does not run ${tool} on its own cloud GPU.${own.length ? ` Pick ${own.join(", ")}, or leave runOn out to follow Where work runs.` : ""}`,
		);
	}
	return pick;
}

/** Image, video, 3D and upscale work: what the site's cloud GPU runs. */
function gpuWorkTool(tool: string, args: Record<string, unknown>): boolean {
	return generationKindForTool(rowTool(tool), args) !== null || runOnChoicesFor(tool).includes("machine");
}

/**
 * The internal fields a pick becomes, beside the call's own arguments (only `__` fields are added).
 * The relay reads them (lib/mcp/relay.ts), the queue and the boxes read the stamps they already know
 * (`__tabOnly`, `__workerOnly`, `__cloudGpu`, `__ownMachines`), and the tab's router reads `__runOn`
 * (services/gpu-machine.ts routedMachine).
 */
export function runOnStamps(tool: string, args: Record<string, unknown>, pick: RunOnPick): Record<string, unknown> {
	const gpuWork = gpuWorkTool(tool, args);
	switch (pick) {
		case "tab":
			return { __tabOnly: true, [RUN_ON_ARG]: "tab" };
		case "cloud":
			return gpuWork ? { __workerOnly: true, __cloudGpu: true, [RUN_ON_ARG]: "cloud" } : { __workerOnly: true, [RUN_ON_ARG]: "cloud" };
		case "machine":
			return { [RUN_ON_ARG]: "machine" };
		case "desktop":
			return { [RUN_ON_ARG]: "desktop", __ownMachines: ["desktop"] };
		case "gpu":
			return { [RUN_ON_ARG]: "gpu", __ownMachines: ["gpu"] };
		case "hf":
			// Only a tab runs the studio Space with the person's sign-in.
			return { __tabOnly: true, [RUN_ON_ARG]: "hf" };
	}
}

/**
 * A call's arguments with its `runOn` applied: the pick's stamps added, or the arguments as they
 * were for "auto". Throws RunOnError as resolveRunOn does.
 */
export function withRunOnPick(tool: string, args: Record<string, unknown>, raw: unknown, site: RunOnSite = {}): Record<string, unknown> {
	const pick = resolveRunOn(tool, args, raw, site);
	if (pick === "auto") return args;
	const { [RUN_ON_ARG]: _old, __tabOnly: _t, __workerOnly: _w, __cloudGpu: _c, __ownMachines: _o, ...rest } = args;
	return { ...rest, ...runOnStamps(tool, args, pick) };
}

/**
 * What a scheduled call keeps of a pick: the Run later values (tab, cloud, machine). The desktop app
 * and My GPU are kept as "machine"; Hugging Face cannot be kept for later (it runs from a tab with the
 * person's sign-in), so it is refused.
 */
export function scheduledRunOnFor(tool: string, args: Record<string, unknown>, raw: unknown, site: RunOnSite = {}): "auto" | "tab" | "cloud" | "machine" {
	const pick = resolveRunOn(tool, args, raw, site);
	if (pick === "hf") throw new RunOnError(`A scheduled ${tool} cannot be set to run on your Hugging Face; leave runOn out, or pick machine or site.`);
	if (pick === "desktop" || pick === "gpu") return runOnChoicesFor(tool).includes("machine") ? "machine" : "auto";
	if (pick !== "auto" && !runOnChoicesFor(tool).includes(pick)) {
		throw new RunOnError(`A scheduled ${tool} can run on: ${runOnChoicesFor(tool).map((c) => (c === "tab" ? "here" : c === "cloud" ? "site" : c)).join(", ")}.`);
	}
	return pick;
}

/** The schema tools/list adds to a tool that takes `runOn`. */
export const RUN_ON_SCHEMA = {
	type: "string",
	description:
		"Where this one call runs, over the account's Where work runs setting: auto (default), here (the person's own tab), site (this site's cloud), machine (their desktop app or GPU machine), desktop, gpu, or hf (their Hugging Face). A tool accepts only the places it can run; one of the person's own that is off fails the call instead of using the site.",
} as const;
