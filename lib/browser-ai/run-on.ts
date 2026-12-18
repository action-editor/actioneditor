/**
 * The "Run on" choice shown beside a task (Transcribe, Generate Image, Generate
 * Video). It is the same setting as Settings → AI Models ("Where work runs")
 * and Settings → My GPU ("Use it for AI images and video"), never a copy: a
 * pick here changes the setting, and a change there shows here.
 *
 * A choice the person cannot use yet stays in the list, saying what opens it
 * (a free account, a plan, their own GPU machine on AWS); picking it opens
 * that offer and leaves the setting as it was. Pure, so the rules are tested
 * without React.
 */

import { type GenerationKind, pickRunner, ROW_RUNNERS, runOrderFor, type WorkRoutePreference, type WorkRunner } from "@/lib/compute/work-routes";
import { siteCloudUnlock } from "@/lib/site/site-gpu";
import type { ThreeWay } from "./browser-ai-preference";

/** What a locked choice opens instead of being picked. */
export type RunOnUnlock = "signup" | "upgrade" | "connect-machine" | "local-ai";

export interface RunOnOption<V extends string> {
	value: V;
	label: string;
	/** Present when this choice cannot be used yet: what picking it opens. */
	unlock?: RunOnUnlock;
}

export interface RunOnContext {
	guest: boolean;
	/** The plan includes cloud processing (or the gate is not enforced). */
	cloud: boolean;
	/** The page is inside the desktop app or the AWS editor: its own programs do the work. */
	onMachine: boolean;
	/** The site's cloud is offered for this work to this account (lib/site/site-gpu.ts siteGpuShown). Left out: yes. */
	cloudShown?: boolean;
	/** Free cloud credits left for this work (lib/plan/trial-meter.ts trialLeft): a count opens the cloud without a plan. */
	creditsLeft?: number | null;
}

/** Whether an account's plan has cloud processing, from the editor's capabilities (unknown counts as yes). */
export function cloudFromCapabilities(guest: boolean, caps: { features: readonly string[] | null; enforced: boolean }): boolean {
	return !guest && (!caps.enforced || caps.features === null || caps.features.includes("cloud_compute"));
}

/** "This machine" inside the desktop app or the AWS editor, "This browser" anywhere else. */
export function deviceLabel(onMachine: boolean): string {
	return onMachine ? "This machine" : "This browser";
}

/** What opens a locked cloud choice: an account for a guest, a plan for an account without free credits left. */
export function cloudUnlock(ctx: Pick<RunOnContext, "guest" | "cloud" | "creditsLeft">): RunOnUnlock | undefined {
	return siteCloudUnlock(ctx);
}

type RouteCtx = Pick<RunOnContext, "guest" | "cloud" | "cloudShown" | "creditsLeft">;

/** Whether the cloud can take this route's work now: offered by the site and open to the account. */
function routeCloudOpen(ctx: RouteCtx): boolean {
	return ctx.cloudShown !== false && !cloudUnlock(ctx);
}

export function unlockLabel(unlock: RunOnUnlock): string {
	switch (unlock) {
		case "signup":
			return "sign up free";
		case "upgrade":
			return "upgrade";
		case "connect-machine":
			return "connect one";
		case "local-ai":
			return "set up";
	}
}

/** The choices for one of the account's routes (transcribeInBrowser and the rest). */
export function routeOptions(ctx: RunOnContext): RunOnOption<ThreeWay>[] {
	const unlock = cloudUnlock(ctx);
	const out: RunOnOption<ThreeWay>[] = [
		{ value: "auto", label: "Auto" },
		{ value: "browser-first", label: deviceLabel(ctx.onMachine) },
	];
	// Where nobody could run it on the site's cloud (lib/site/site-gpu.ts), Cloud is not a choice.
	if (ctx.cloudShown !== false) out.push({ value: "box-first", label: "Cloud", ...(unlock ? { unlock } : {}) });
	return out;
}

/** Transcribe's choices: a route value, one of the person's machines, or the way to connect one. */
export type TranscribePlace = ThreeWay | `machine:${string}` | "connect-own";

/**
 * Where a transcription can run: Auto, this device, the person's own linked
 * machines (their desktop app, their Hugging Face Space) by name, and the
 * cloud. With none linked, the list says one can be. `cloudOff`: a file kept
 * on this computer, which the cloud cannot fetch. `deviceOff`: a phone, whose
 * browser cannot hold the speech model.
 */
export function transcribeOptions(
	ctx: RunOnContext,
	machines: ReadonlyArray<{ nodeId: string; name: string }>,
	opts: { cloudOff?: boolean; deviceOff?: boolean } = {},
): RunOnOption<TranscribePlace>[] {
	const routes = routeOptions(ctx).filter((o) => {
		if (o.value === "box-first") return !opts.cloudOff;
		// Auto means "here, else the cloud": with no cloud for this file it is this device.
		return !opts.deviceOff && !(opts.cloudOff && o.value === "auto");
	});
	const own: RunOnOption<TranscribePlace>[] = machines.length
		? machines.map((m) => ({ value: `machine:${m.nodeId}`, label: m.name }))
		: [{ value: "connect-own", label: "Your computer or Hugging Face", unlock: "connect-machine" }];
	const device = routes.filter((o) => o.value !== "box-first");
	return [...device, ...own, ...routes.filter((o) => o.value === "box-first")];
}

/**
 * What the select shows for a route. Without cloud processing every route runs
 * on this device whatever is stored, so it says that rather than "Cloud".
 */
export function shownRoute(stored: ThreeWay | undefined, ctx: RouteCtx): ThreeWay {
	if (!routeCloudOpen(ctx)) return "browser-first";
	return stored ?? "auto";
}

/** Whether the person's own pick sends this run to the cloud before this device tries. */
export function routeGoesToCloudFirst(stored: ThreeWay | undefined, ctx: RouteCtx): boolean {
	return routeCloudOpen(ctx) && stored === "box-first";
}

export type GpuRunOn = "cloud" | "machine";

/**
 * AI images and video: a cloud GPU, or the person's own GPU machine (Settings
 * → My GPU). A guest has no cloud GPU without an account; without a machine
 * connected, picking it opens My GPU, where the AWS listing is.
 */
export function gpuOptions(ctx: { guest: boolean; machineConnected: boolean }): RunOnOption<GpuRunOn>[] {
	return [
		{ value: "cloud", label: "Cloud GPU", ...(ctx.guest ? { unlock: "signup" as const } : {}) },
		{
			value: "machine",
			label: "Your GPU machine",
			...(ctx.machineConnected ? {} : { unlock: "connect-machine" as const }),
		},
	];
}

/** What the images and video choice shows: the machine only when it is connected and switched on. */
export function shownGpu(ctx: { machineConnected: boolean; machineRunsJobs: boolean }): GpuRunOn {
	return ctx.machineConnected && ctx.machineRunsJobs ? "machine" : "cloud";
}

/**
 * "Run on" for one generation row of "Where work runs" (lib/compute/work-routes.ts): images, image
 * edits, video, talking scenes and street interviews. The choices are the row's runners: this
 * computer's Local AI (inside the desktop app), the person's GPU machine, their Hugging Face, and
 * the site's cloud GPU. What shows is where the job goes now (the first runner of the row that is
 * up); a pick puts that runner first in the row and keeps the rest behind it. A runner not up yet
 * stays in the list with what opens it: Settings → My GPU for a machine or Hugging Face, a free
 * account (a guest) or a plan for the cloud.
 */
export interface WorkRunOnContext {
	guest: boolean;
	/** The plan includes cloud processing. */
	cloud: boolean;
	/** This computer's Local AI runs this job kind now (desktop app only). */
	desktopUp: boolean;
	/** Inside the desktop app, where "This computer" can be set up. */
	inDesktopApp: boolean;
	machineConnected: boolean;
	/** Hugging Face is connected and its studio takes this job kind. */
	hfUp: boolean;
	/** The site's cloud GPU is offered to this account (lib/site/site-gpu.ts siteGpuShown). Left out: yes. */
	siteGpu?: boolean;
	/** Free cloud credits left for AI images and video (lib/plan/trial-meter.ts): a count opens the cloud GPU without a plan. */
	creditsLeft?: number | null;
}

export function workRunLabel(runner: WorkRunner): string {
	switch (runner) {
		case "desktop":
			return "This computer";
		case "gpu":
			return "Your GPU machine";
		case "huggingface":
			return "Your Hugging Face";
		case "site":
			return "Cloud GPU";
	}
}

/** What each runner needs before it can take this kind of job, as `pickRunner` reads it. */
export function workRunUp(ctx: WorkRunOnContext): Partial<Record<WorkRunner, boolean>> {
	return { desktop: ctx.desktopUp, gpu: ctx.machineConnected, huggingface: ctx.hfUp, site: ctx.siteGpu !== false };
}

export function workRunOptions(kind: GenerationKind, ctx: WorkRunOnContext): RunOnOption<WorkRunner>[] {
	const out: RunOnOption<WorkRunner>[] = [];
	for (const runner of ROW_RUNNERS[kind]) {
		if (runner === "desktop") {
			// Only the desktop app has Local AI; outside it the choice could never be opened here.
			if (ctx.inDesktopApp) out.push({ value: "desktop", label: workRunLabel("desktop"), ...(ctx.desktopUp ? {} : { unlock: "local-ai" as const }) });
		} else if (runner === "gpu") {
			out.push({ value: "gpu", label: workRunLabel("gpu"), ...(ctx.machineConnected ? {} : { unlock: "connect-machine" as const }) });
		} else if (runner === "huggingface") {
			out.push({ value: "huggingface", label: workRunLabel("huggingface"), ...(ctx.hfUp ? {} : { unlock: "connect-machine" as const }) });
		} else if (ctx.siteGpu !== false) {
			const unlock = cloudUnlock(ctx);
			out.push({ value: "site", label: workRunLabel("site"), ...(unlock ? { unlock } : {}) });
		}
	}
	return out;
}

/** Where a job of this row goes now: the row's first runner that is up, else the site. */
export function shownWorkRunner(kind: GenerationKind, pref: WorkRoutePreference | null | undefined, ctx: WorkRunOnContext, opts: { gpuRunsJobs?: boolean } = {}): WorkRunner {
	return pickRunner(runOrderFor(kind, pref, opts), workRunUp(ctx));
}

/** The row's order with `runner` first and the others the person kept behind it. */
export function orderWithFirst(kind: GenerationKind, order: readonly WorkRunner[], runner: WorkRunner): WorkRunner[] {
	if (!ROW_RUNNERS[kind].includes(runner)) return [...order];
	return [runner, ...order.filter((r) => r !== runner)];
}
