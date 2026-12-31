/**
 * Where an ai_load_model warm should run, and what each surface can do.
 *
 * Their desktop browser comes first. Our machines
 * are next: the full Chrome editor, the light Chrome editor, then Clore Comfy.
 * A warm only goes to a Chrome that already has that model. Wan and in-browser
 * I2V are not warmed in our editor images.
 */

import { featurePasses } from "@/lib/fleet/features";
import {
	editorReplicaUp,
	isFullEditor,
	isLightEditor,
} from "@/lib/fleet/browser-editor-replica";
import { machinesStillThere } from "@/lib/fleet/job-offer";
import { loadMachinesFor } from "@/lib/fleet/registry";
import { PRESENCE_WINDOW_MS, type MachineView } from "@/lib/fleet/types";
import { parseCapabilities } from "@/lib/mcp/device-capability-routing";
import { getServiceSupabase } from "@/lib/supabase/service";

export type AiLoadCategory =
	| "clipping"
	| "contentWriting"
	| "svgGraphics"
	| "txt2img"
	| "i2v"
	| "talkingPortrait";

export type WarmSurface = "browser" | "chrome-full" | "chrome-light";

export interface SurfaceReport {
	up: boolean;
	runs: string[];
}

export interface AiLoadDecision {
	category: AiLoadCategory;
	yours: { browser: SurfaceReport };
	ours: {
		chromeFull: SurfaceReport;
		chromeLight: SurfaceReport;
		comfy: SurfaceReport;
	};
	warm: { surface: WarmSurface; instanceId: string | null } | null;
	note: string;
}

export function parseAiLoadCategory(raw: unknown): AiLoadCategory {
	if (
		raw === "clipping" ||
		raw === "contentWriting" ||
		raw === "svgGraphics" ||
		raw === "txt2img" ||
		raw === "i2v" ||
		raw === "talkingPortrait"
	) {
		return raw;
	}
	return "clipping";
}

interface DecideInput {
	category: AiLoadCategory;
	browserUp: boolean;
	browserWebgpu: boolean;
	fullUp: boolean;
	fullId: string | null;
	lightUp: boolean;
	lightId: string | null;
	comfyUp: boolean;
	comfyTxt2img: boolean;
	comfyI2v: boolean;
}

function textRuns(label: string): string[] {
	return [`text (${label})`];
}

export function decideAiLoad(input: DecideInput): AiLoadDecision {
	const browser: SurfaceReport = {
		up: input.browserUp,
		runs: input.browserUp
			? [
					...textRuns("this tab's own model"),
					...(input.browserWebgpu
						? ["talking portrait"]
						: []),
				]
			: [],
	};
	const chromeFull: SurfaceReport = {
		up: input.fullUp,
		runs: input.fullUp
			? [...textRuns("Qwen 9B"), "talking portrait", "word-level captions"]
			: [],
	};
	const chromeLight: SurfaceReport = {
		up: input.lightUp,
		runs: input.lightUp ? [...textRuns("Qwen 0.6B"), "word-level captions"] : [],
	};
	const comfyRuns: string[] = [];
	if (input.comfyUp) {
		comfyRuns.push("Wan video");
		if (input.comfyTxt2img) comfyRuns.push("Qwen-Image");
		if (input.comfyI2v) comfyRuns.push("Wan I2V is ready");
	}
	const comfy: SurfaceReport = { up: input.comfyUp, runs: comfyRuns };

	const warm = pickWarm(input);
	return {
		category: input.category,
		yours: { browser },
		ours: { chromeFull, chromeLight, comfy },
		warm: warm
			? { surface: warm.surface, instanceId: warm.instanceId }
			: null,
		note: warmNote(input.category, warm?.surface ?? null),
	};
}

function pickWarm(
	input: DecideInput,
): { surface: WarmSurface; instanceId: string | null } | null {
	if (input.category === "svgGraphics") return null;
	// No model to warm: pictures and generated motion are a ComfyUI box's, and
	// the tab's own animation (a camera move over the still) loads nothing.
	if (input.category === "txt2img" || input.category === "i2v") return null;
	const needsGpu = input.category === "talkingPortrait";
	if (input.browserUp && (!needsGpu || input.browserWebgpu)) {
		return { surface: "browser", instanceId: null };
	}
	if (input.fullUp) return { surface: "chrome-full", instanceId: input.fullId };
	if (!needsGpu && input.lightUp) {
		return { surface: "chrome-light", instanceId: input.lightId };
	}
	return null;
}

function warmNote(category: AiLoadCategory, surface: WarmSurface | null): string {
	if (category === "svgGraphics") {
		return "The graphics model loads in the tab with the first slide that draws one. There is nothing to warm.";
	}
	if (category === "txt2img") {
		return "Pictures are drawn by Qwen-Image on a ComfyUI box; no Chrome holds an image model any more. Nothing was warmed.";
	}
	if (category === "i2v") {
		return "Generated motion is Wan on a ComfyUI box, and the tab's own animation is a camera move that loads no model. Nothing was warmed.";
	}
	if (!surface) {
		return "No browser or editor image can warm this. The next tool loads the model itself when a machine is up.";
	}
	if (surface === "browser") return "Warming in the user's desktop browser.";
	if (surface === "chrome-full") return "Warming on our full Chrome editor.";
	return "Warming on our light Chrome editor.";
}

function machineUp(machine: MachineView, now: number): boolean {
	return (
		machine.enabled &&
		machine.status === "ready" &&
		now - machine.lastSeenAt <= PRESENCE_WINDOW_MS
	);
}

export async function routeAiLoadModel(
	userId: string,
	args: Record<string, unknown>,
): Promise<
	| { kind: "report"; body: Record<string, unknown> }
	| { kind: "warm"; args: Record<string, unknown>; placement: Record<string, unknown> }
> {
	const category = parseAiLoadCategory(args.category);
	const now = Date.now();
	const supabase = getServiceSupabase();
	const machines = await loadMachinesFor(supabase, userId);
	const since = new Date(now - PRESENCE_WINDOW_MS).toISOString();
	const { data } = await supabase
		.from("device_sessions")
		.select("capabilities")
		.eq("user_id", userId)
		.is("disconnected_at", null)
		.gte("last_seen_at", since);
	const devices = (data ?? [])
		.map((row) => parseCapabilities(row.capabilities))
		.filter((d) => d && d.headless !== true && d.isMobile !== true);
	const browserUp = devices.length > 0;
	const browserWebgpu = devices.some((d) => d?.webgpu === true);

	const decide = (machines: MachineView[]) => {
		const full = machines.find(
			(m) => editorReplicaUp(m, now) && isFullEditor(m),
		);
		const light = machines.find(
			(m) => editorReplicaUp(m, now) && isLightEditor(m),
		);
		const clore = machines.filter((m) => m.provider === "clore" && machineUp(m, now));
		return decideAiLoad({
			category,
			browserUp,
			browserWebgpu,
			fullUp: Boolean(full),
			fullId: full?.instanceId ?? null,
			lightUp: Boolean(light),
			lightId: light?.instanceId ?? null,
			comfyUp: clore.length > 0,
			comfyTxt2img: clore.some((m) => featurePasses(m, "comfy_txt2img")),
			comfyI2v: clore.some((m) => featurePasses(m, "comfy_i2v")),
		});
	};
	// The model is loaded on the machine named here, so one that only rests is made sure of.
	const decision = decide(await machinesStillThere(supabase, machines, (up) => up.find((m) => m.instanceId === decide(up).warm?.instanceId)));

	const placement = {
		category: decision.category,
		yours: decision.yours,
		ours: decision.ours,
		warm: decision.warm,
		note: decision.note,
	};
	if (!decision.warm) {
		return { kind: "report", body: { ok: true, warmed: false, ...placement } };
	}
	const next: Record<string, unknown> = { ...args, __aiLoadRouted: true, category };
	if (decision.warm.surface === "browser") {
		next.preferContainer = false;
		delete next.__instanceId;
	} else if (decision.warm.instanceId) {
		next.preferContainer = true;
		next.__instanceId = decision.warm.instanceId;
	}
	return { kind: "warm", args: next, placement };
}
