/**
 * Which engine makes an AI picture or animates one: ComfyUI on a GPU box, or
 * the user's own tab.
 *
 * The rule, decided with the user: an account whose plan includes `comfy`
 * always gets Comfy, and waits for a box when none is up, rather than a
 * lower-quality local render. The tab is a fallback, for animation only (its
 * model-free camera move), for accounts without the grant (and with no trial
 * credit left) whose connected desktop can do it. A picture is never drawn in
 * the tab: its engine, SD-Turbo, was removed 2026-11-21, so `provider:
 * "chrome"` on editor_generate_image is read as no choice. An explicit
 * `provider` is otherwise honoured, except that a plan without Comfy cannot
 * ask for it once gates enforce.
 *
 * Pure: the relay (lib/mcp/relay.ts) reads the plan, the trial meter and the
 * devices, then calls `resolveImageProvider`.
 */

import { type DeviceCapabilities, deviceCanHandle } from "./device-capability-routing";

export type ImageProviderRequest = "auto" | "chrome" | "comfy";

export type ImageProviderDecision =
	| { provider: "comfy"; reason: string }
	| { provider: "chrome"; reason: string }
	| { provider: "refuse"; reason: string };

export interface ImageProviderInput {
	/** editor_generate_image or editor_animate_image. */
	tool: string;
	requested: ImageProviderRequest;
	/** The plan (or the plan of the pipeline/project owner) includes `comfy`. */
	entitled: boolean;
	/** A free account still has a comfy_generation credit. Spent only when gates enforce. */
	trialLeft: boolean;
	/** `ENTITLEMENTS_ENFORCE`: in shadow mode nothing is refused. */
	enforced: boolean;
	devices: (DeviceCapabilities | null)[];
	/**
	 * The user's own GPU machine (an AWS machine linked to the account) is up and
	 * takes this tool. It runs the job whatever the plan, with no credit spent: the
	 * fleet gate passes a box that belongs to the job's owner.
	 */
	ownMachine?: boolean;
}

/** The tools this rule governs. */
export const PROVIDER_RULED_TOOLS: readonly string[] = ["editor_generate_image", "editor_animate_image"];

/**
 * A connected desktop of the user's that can take a GPU job. An unparsed
 * capability row counts as capable (fail open, as routing does everywhere).
 */
export function tabCanGenerate(tool: string, devices: (DeviceCapabilities | null)[]): boolean {
	return devices.some((caps) => caps?.headless !== true && deviceCanHandle("gpu", caps, tool));
}

export function resolveImageProvider(input: ImageProviderInput): ImageProviderDecision {
	const { entitled, trialLeft, enforced } = input;
	const tabHasEngine = input.tool !== "editor_generate_image";
	const requested = input.requested === "chrome" && !tabHasEngine ? "auto" : input.requested;
	if (requested === "comfy") {
		if (input.ownMachine) return { provider: "comfy", reason: "the user's own GPU machine takes it" };
		if (enforced && !entitled && !trialLeft) {
			return { provider: "refuse", reason: "this plan does not include ComfyUI generation and no free credit is left" };
		}
		return { provider: "comfy", reason: "asked for" };
	}
	if (requested === "chrome") {
		// Honoured as asked; the tab's handler fails fast without a GPU.
		return { provider: "chrome", reason: "asked for" };
	}
	if (input.ownMachine) return { provider: "comfy", reason: "the user's own GPU machine takes it" };
	if (entitled) return { provider: "comfy", reason: "the plan includes ComfyUI generation" };
	if (enforced && trialLeft) return { provider: "comfy", reason: "a free credit covers it" };
	if (tabHasEngine && tabCanGenerate(input.tool, input.devices)) {
		return { provider: "chrome", reason: "no ComfyUI plan; a connected desktop GPU renders it" };
	}
	if (!enforced) return { provider: "comfy", reason: "shadow mode: no capable tab, the box takes it" };
	return {
		provider: "refuse",
		reason: tabHasEngine
			? "this plan does not include ComfyUI generation and no connected desktop has a GPU"
			: "this plan does not include ComfyUI generation and no free credit is left",
	};
}

/**
 * editor_generate_image asked to change a picture: `initImage`, or `restyle`
 * (also sent as `mode: "restyle"`). Both ran only on the removed in-tab engine.
 */
export function wantsImageEdit(args: Record<string, unknown> | null | undefined): boolean {
	if (!args) return false;
	// Any spelling an agent sends (reStyle, init_image): the repair layer leaves these keys alone.
	for (const [key, value] of Object.entries(args)) {
		const name = key.toLowerCase().replace(/[^a-z]/g, "");
		if (name === "initimage" && typeof value === "string" && value.trim()) return true;
		if (name === "restyle" && (value === true || value === "true")) return true;
	}
	return typeof args.mode === "string" && args.mode.trim().toLowerCase() === "restyle";
}

/** Why editor_generate_image refuses an edit, and what does one. */
export const IMAGE_EDIT_IS_COMPOSE =
	"editor_generate_image draws from the prompt alone; initImage and restyle were removed with the in-tab engine. To change a picture you already have, call editor_compose_image with that picture in images and the result you want as the prompt.";

/** The 402 text, in the shape the fleet gate and the Director's upgrade chip already read. */
export function providerRefusal(tool: string, reason: string): string {
	const what = tool === "editor_animate_image" ? "Animating a picture" : "An AI picture";
	return `upgrade_required:comfy: ${what} needs AI image and video generation: ${reason}. Use a file instead, or upgrade.`;
}
