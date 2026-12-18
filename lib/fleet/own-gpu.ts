/**
 * A user's own GPU machine: an AWS Marketplace GPU machine (aws/) linked with
 * their Action Editor API key (/api/worker/aws-gpu-link). Its worker row is
 * provider "own_gpu", id `gpu-aws-…`, image tag "own-gpu", and it runs only
 * its owner's AI image, video and upscale jobs (Comfy, no mesh) and the face
 * compare. Any account, Free included, can link one.
 */

import {
	desktopRunsArgs,
	desktopRunsInterview,
	desktopRunsProductMesh,
	desktopRunsScene,
	desktopRunsTalkingScene,
	INTERVIEW_KIND,
	sceneSpeaks,
	STILL_HOST_KIND,
	STILL_VISION_KIND,
	TALKING_KIND,
} from "@/lib/desktop/comfy/fleet-job";
import { isComfyTool, isMeshGenerateTool } from "./features";
import { readOwnMachinesArg } from "@/lib/compute/work-routes";
import { PRESENCE_WINDOW_MS, type MachineView } from "./types";

export const OWN_GPU_PROVIDER = "own_gpu" as const;
export const OWN_GPU_PREFIX = "gpu-aws-";
export const OWN_GPU_IMAGE_TAG = "own-gpu" as const;

/**
 * The desktop app on a signed-in person's computer, running jobs on the
 * ComfyUI it connected or set up (the desktop ComfyUI plan, stage 5).
 * Same provider and routing as an AWS machine, but it takes only the tools
 * whose Local AI feature its heartbeat reports ready (DESKTOP_TOOL_FEATURE).
 */
export const OWN_GPU_DESKTOP_PREFIX = "gpu-desktop-";

export function isOwnGpuInstanceId(instanceId: string): boolean {
	return instanceId.startsWith(OWN_GPU_PREFIX) || instanceId.startsWith(OWN_GPU_DESKTOP_PREFIX);
}

export function isDesktopGpuInstanceId(instanceId: string | null | undefined): boolean {
	return Boolean(instanceId?.startsWith(OWN_GPU_DESKTOP_PREFIX));
}

/**
 * What a desktop machine runs: each tool and the machine_capabilities feature
 * that says it is ready there. The heartbeat writes these from `localKinds`
 * (the Local AI job kinds, lib/desktop/comfy/job-api.ts) as `local_<kind>`.
 */
export const DESKTOP_TOOL_FEATURE: Readonly<Record<string, string>> = {
	editor_generate_image: "local_txt2img",
	editor_compose_image: "local_image_edit",
	editor_upscale_video: "local_upscale",
	// Through their own rules in ownGpuTakesComfy (desktopRunsScene, desktopRunsProductMesh).
	editor_animate_image: "local_i2v",
	editor_generate_product_mesh: "local_product_mesh",
};

/** The Local AI job kinds a desktop heartbeat may report, as their capability names. */
export const DESKTOP_LOCAL_KINDS = ["txt2img", "image_edit", "upscale", "i2v", "product_mesh", TALKING_KIND, STILL_HOST_KIND, STILL_VISION_KIND, INTERVIEW_KIND] as const;

export function desktopGpuInstanceId(userId: string, computerName: string): string {
	const slug = computerName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 24);
	return `${OWN_GPU_DESKTOP_PREFIX}${userId}-${slug || "computer"}`;
}

export function ownGpuInstanceId(userId: string, machineName: string): string {
	const slug = machineName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 24);
	return `${OWN_GPU_PREFIX}${userId}-${slug || "gpu"}`;
}

type OwnGpuView =
	| (Pick<MachineView, "provider" | "dedicatedUserId"> & Partial<Pick<MachineView, "instanceId" | "features">>)
	| null
	| undefined;

function ownedBy(machine: OwnGpuView, userId: string | null | undefined): boolean {
	return Boolean(
		machine &&
			machine.provider === OWN_GPU_PROVIDER &&
			machine.dedicatedUserId &&
			userId &&
			userId === machine.dedicatedUserId,
	);
}

/**
 * Image, video and upscale for the account that linked this machine. Mesh
 * bakes stay on Clore.
 *
 * A job stamped `__cloudGpu` is one its owner asked to run on a cloud GPU
 * although their own machine is up (a Run later call's "Cloud GPU" pick,
 * lib/mcp/scheduled-run-on.ts): their machine does not take it and the other
 * boxes do not leave it for that machine. Every caller that has the job's
 * arguments passes them, so the two sides agree.
 */
export function ownGpuTakesComfy(
	machine: OwnGpuView,
	job: { userId?: string | null; tool?: string | null; args?: Record<string, unknown> | null } | null | undefined,
): boolean {
	const tool = String(job?.tool ?? "");
	if (job?.args?.__cloudGpu === true) return false;
	if (!ownedBy(machine, job?.userId)) return false;
	// "Where work runs" put only some of the person's machines ahead of the site (lib/compute/work-routes.ts).
	const allowed = readOwnMachinesArg(job?.args);
	if (allowed && !allowed.includes(isDesktopGpuInstanceId(machine?.instanceId) ? "desktop" : "gpu")) return false;
	if (isDesktopGpuInstanceId(machine?.instanceId)) {
		// The stills it runs the box's way (fleet-job.ts), and only when that feature is ready there.
		// The variants also need the job host (stage 7), which runs the box's still job itself,
		// and those that read the still need its vision model ("Picture checks").
		const host = machine?.features?.[`local_${STILL_HOST_KIND}`] === "pass";
		// The box's own interview through the job host (off until D19, fleet-job.ts).
		if (tool === "editor_interview") {
			return desktopRunsInterview(tool, job?.args, { host, interview: machine?.features?.[`local_${INTERVIEW_KIND}`] === "pass" });
		}
		// A talking scene the box's way: its runSceneJob in the job host, Kokoro voices, S2V on built-in nodes.
		if ((tool === "editor_animate_scene" || tool === "editor_animate_image") && sceneSpeaks(job?.args ?? {})) {
			const f = machine?.features ?? {};
			return desktopRunsTalkingScene(tool, job?.args, { host, s2v: f[`local_${TALKING_KIND}`] === "pass", klein: f.local_image_edit === "pass" });
		}
		// Animate image the box's way (its runSceneJob in the job host), and product 3D (TripoSR, D16).
		if (tool === "editor_animate_image") {
			const f = machine?.features ?? {};
			return desktopRunsScene(tool, job?.args, { host, i2v: f.local_i2v === "pass", klein: f.local_image_edit === "pass" });
		}
		if (tool === "editor_generate_product_mesh") {
			return desktopRunsProductMesh(tool, job?.args, { mesh: machine?.features?.local_product_mesh === "pass" });
		}
		const feature = DESKTOP_TOOL_FEATURE[tool];
		const vision = host && machine?.features?.[`local_${STILL_VISION_KIND}`] === "pass";
		return Boolean(feature && machine?.features?.[feature] === "pass" && desktopRunsArgs(tool, job?.args, { host, vision }));
	}
	return isComfyTool(tool) && !isMeshGenerateTool(tool);
}

/** The face compare. Same owner machine, not a Comfy graph. */
export function ownGpuTakesCompare(
	machine: OwnGpuView,
	job: { userId?: string | null; tool?: string | null } | null | undefined,
): boolean {
	// The desktop app has no face model; the compare stays on the AWS machine or the fleet.
	return String(job?.tool ?? "") === "editor_compare_media" && ownedBy(machine, job?.userId) && !isDesktopGpuInstanceId(machine?.instanceId);
}

/** Everything a user's own GPU machine runs. */
export function ownGpuTakes(
	machine: OwnGpuView,
	job: { userId?: string | null; tool?: string | null; args?: Record<string, unknown> | null } | null | undefined,
): boolean {
	return ownGpuTakesComfy(machine, job) || ownGpuTakesCompare(machine, job);
}

type OwnGpuMachine = Pick<
	MachineView,
	"instanceId" | "provider" | "dedicatedUserId" | "enabled" | "status" | "lastSeenAt"
> &
	// A desktop machine takes only what its features say is ready.
	Partial<Pick<MachineView, "features">>;

/** A user's own GPU machine is heartbeating. */
export function ownGpuMachineUp(machine: OwnGpuMachine, now = Date.now()): boolean {
	if (machine.provider !== OWN_GPU_PROVIDER || !machine.dedicatedUserId || !machine.enabled) return false;
	if (machine.status !== "ready" && machine.status !== "degraded") return false;
	return now - machine.lastSeenAt <= PRESENCE_WINDOW_MS;
}

/**
 * The job's owner has their own GPU machine up that takes it. Other boxes
 * leave such a job for it (splitFleetJobs), on every plan.
 */
export function ownMachineTakes(
	machines: OwnGpuMachine[],
	job: { userId?: string | null; tool?: string | null; args?: Record<string, unknown> | null },
	exceptInstanceId: string,
	now = Date.now(),
): boolean {
	return machines.some(
		(machine) => machine.instanceId !== exceptInstanceId && ownGpuTakes(machine, job) && ownGpuMachineUp(machine, now),
	);
}

/**
 * D4 on the server (lib/compute/work-routes.ts decideRunner): the job's owner has machines of their
 * own set up for it (switched on for jobs, and they take this job) but none of them is up. Which
 * kinds those are ("desktop", "gpu"), else null: none set up, or one is up.
 */
export function ownMachinesDown(
	machines: OwnGpuMachine[],
	job: { userId?: string | null; tool?: string | null; args?: Record<string, unknown> | null },
	now = Date.now(),
): Array<"desktop" | "gpu"> | null {
	const mine = machines.filter((m) => m.provider === OWN_GPU_PROVIDER && m.enabled && ownGpuTakes(m, job));
	if (mine.length === 0 || mine.some((m) => ownGpuMachineUp(m, now))) return null;
	return [...new Set(mine.map((m) => (isDesktopGpuInstanceId(m.instanceId) ? ("desktop" as const) : ("gpu" as const))))];
}

/** D4's refusal on the server: the row waits for the person's own machines and none is on. */
export function runnersWaitMessage(down: ReadonlyArray<"desktop" | "gpu">): string {
	const names = down.map((k) => (k === "desktop" ? "your desktop app's Local AI" : "your GPU machine")).join(" and ");
	return `This kind of work is set to wait for your own machines (Settings → AI Models → Where work runs), and ${names} ${down.length > 1 ? "are" : "is"} not on now. Nothing was run on this site. Turn one on and run it again, or set that row to "Use this site".`;
}
