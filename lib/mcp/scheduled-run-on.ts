/**
 * Where one Run later call runs.
 *
 * A scheduled call normally runs "where work runs then": the account's Run on
 * settings, read when the cron makes the call. A call can carry its own pick
 * instead, kept on the row as the internal argument `__runOn`:
 *
 *   - "tab": a tab of the person's own, or nothing. The job waits for one and
 *     fails, saying so, when none is open at that time.
 *   - "cloud": a cloud machine. The person's tab never takes it, and their own
 *     GPU machine leaves an image or video for the cloud GPUs.
 *   - "machine": the person's own GPU machine (Settings → My GPU). The call
 *     fails, saying so, when the machine is not on at that time, instead of
 *     spending credits on a cloud GPU.
 *
 * Which picks a tool has depends on where it can run at all: a render or a
 * piece of writing can run in a tab or in the cloud, an AI image or video on a
 * cloud GPU or the person's machine. A tool that runs in one place only (a
 * server tool, a mesh) has no pick.
 *
 * Pure. `routedArgs` turns the pick into the stamps the router already reads
 * (lib/mcp/relay.ts, lib/mcp/job-lanes.ts, lib/fleet/own-gpu.ts).
 */

export type ScheduledRunOn = "auto" | "tab" | "cloud" | "machine";

export const RUN_ON_ARG = "__runOn";

/** Renders and writing: a tab of the person's, or a cloud editor. */
const TAB_OR_CLOUD: ReadonlySet<string> = new Set([
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"clip_generate_ideas",
	"generate_social_meta",
]);

/** AI images and video: a cloud GPU, or the person's own GPU machine. */
const GPU: ReadonlySet<string> = new Set([
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_scene",
	"editor_upscale_video",
]);

/** The picks a tool has, "auto" first; empty when it runs in one place only. */
export function runOnChoicesFor(tool: string): ScheduledRunOn[] {
	if (TAB_OR_CLOUD.has(tool)) return ["auto", "tab", "cloud"];
	if (GPU.has(tool)) return ["auto", "cloud", "machine"];
	return [];
}

/** The pick a call carries; "auto" when it has none or one its tool does not have. */
export function runOnOf(tool: string, args: Record<string, unknown> | null | undefined): ScheduledRunOn {
	const raw = args?.[RUN_ON_ARG];
	return typeof raw === "string" && raw !== "auto" && (runOnChoicesFor(tool) as string[]).includes(raw)
		? (raw as ScheduledRunOn)
		: "auto";
}

export class RunOnError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunOnError";
	}
}

/** `args` carrying `runOn` ("auto" removes it). Throws RunOnError for a pick the tool does not have. */
export function withRunOn(
	tool: string,
	args: Record<string, unknown>,
	runOn: unknown,
): Record<string, unknown> {
	const { [RUN_ON_ARG]: _old, ...rest } = args;
	if (runOn === undefined || runOn === null || runOn === "" || runOn === "auto") return rest;
	const choices = runOnChoicesFor(tool);
	if (typeof runOn !== "string" || !(choices as string[]).includes(runOn)) {
		throw new RunOnError(
			choices.length
				? `${tool} can run on: ${choices.join(", ")}.`
				: `${tool} runs in one place only; it has no "runs on" choice.`,
		);
	}
	return { ...rest, [RUN_ON_ARG]: runOn };
}

/**
 * The arguments the call is made with at its time. The pick stays on them as
 * `__runOn` (the relay reads it), beside the stamps that already mean the
 * same to the queue. Only internal (`__`) fields are added, so the tool's own
 * arguments pass its schema as they were kept:
 *
 *   - tab: `__tabOnly`, so no box is shown the job.
 *   - cloud: `__workerOnly`, so no tab claims it; an image or video is also
 *     kept off the person's own machine (`__cloudGpu`, lib/fleet/own-gpu.ts).
 *   - machine: nothing more; the relay checks the machine is on.
 */
export function routedArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
	const runOn = runOnOf(tool, args);
	const { [RUN_ON_ARG]: _pick, ...rest } = args;
	if (runOn === "auto") return rest;
	if (runOn === "tab") return { ...rest, __tabOnly: true, [RUN_ON_ARG]: "tab" };
	if (runOn === "cloud") {
		return GPU.has(tool)
			? { ...rest, __workerOnly: true, __cloudGpu: true, [RUN_ON_ARG]: "cloud" }
			: { ...rest, __workerOnly: true, [RUN_ON_ARG]: "cloud" };
	}
	return { ...rest, [RUN_ON_ARG]: "machine" };
}

/**
 * The relay's side of a pick, applied to a job's arguments before it is
 * routed: a render set to the browser opts out of the container
 * (`preferContainer: false`), one set to the cloud asks for it. An image or
 * video has no tab path, so its arguments are left alone.
 */
export function withPickedContainer(args: Record<string, unknown>): Record<string, unknown> {
	const pick = args[RUN_ON_ARG];
	if (pick === "tab") return { ...args, preferContainer: false };
	if (pick === "cloud" && args.__cloudGpu !== true) return { ...args, preferContainer: true };
	return args;
}

/** What the person is told when their pick could not be met at run time. */
export const RUN_ON_TAB_MISSING =
	"It was set to run in your browser, and no tab of yours that could run it was open at that time. Open Action Editor and run it now, or change where it runs.";
export const RUN_ON_MACHINE_OFF =
	"It was set to run on your GPU machine, and no machine signed in to your account was on at that time. Turn it on, check it is signed in with Action Editor on its own settings page, and run it now, or change where it runs.";

/** A per-call pick (lib/mcp/run-on-arg.ts) of one of the person's own runners that is not on. */
export const RUN_ON_DESKTOP_OFF =
	"It was set to run on your desktop app's Local AI, and no desktop app signed in to your account with that job ready was on. Nothing was run on this site. Open the app (Settings → Local AI) and run it again, or change where it runs.";
export const RUN_ON_GPU_OFF =
	"It was set to run on your GPU machine (Settings → My GPU), and none signed in to your account was on. Nothing was run on this site. Turn it on and run it again, or change where it runs.";
export const RUN_ON_HF_TAB_MISSING =
	"It was set to run on your Hugging Face, which runs from a tab of yours with your Hugging Face sign-in, and no tab of yours was open. Nothing was run on this site. Open Action Editor and run it again, or change where it runs.";

/** Picks that run only in a tab of the person's (`__tabOnly`), and what they are told without one. */
export function tabPickMissing(pick: unknown): string | null {
	if (pick === "tab") return RUN_ON_TAB_MISSING;
	if (pick === "hf") return RUN_ON_HF_TAB_MISSING;
	return null;
}

/** Picks of the person's own machines, and what they are told when none is on. */
export function machinePickOff(pick: unknown): string | null {
	if (pick === "machine") return RUN_ON_MACHINE_OFF;
	if (pick === "desktop") return RUN_ON_DESKTOP_OFF;
	if (pick === "gpu") return RUN_ON_GPU_OFF;
	return null;
}
