"use client";

/**
 * Runners for a guest's Run later that need no open project
 * (services/local-scheduled-work.ts). The export is the toolbar's own, since
 * it renders the project open in that tab.
 *
 *   - gpu_image: Generate Image → Text on the person's GPU machine.
 *   - gpu_job: any other job the machine's form offers (From images, image to
 *     video, a voice), with the pictures it was given kept beside it.
 *   - send_post: a To review video sent to the account's review queue at a
 *     time, where that account's Auto post takes over. Only a page that can
 *     send (the AWS machine signed in to an account) runs it: a guest with no
 *     account has nothing that can post for them.
 */

import { generatedStillFileName } from "../editor/save-stills-to-folder";
import { machineForKind, runMachineJob } from "./gpu-machine";
import { listLocalPosts } from "./local-posts";
import { addLocalFiles } from "./local-sources";
import { currentSendRoute, sendPostToAccount } from "./send-post-to-account";
import { keptFilesNote, keptJobValues, LocalScheduledWait, registerLocalScheduledRunner } from "./local-scheduled-work";

export const GPU_IMAGE_KIND = "gpu_image";
export const GPU_JOB_KIND = "gpu_job";
export const SEND_POST_KIND = "send_post";

const NO_MACHINE = "Turn on Local AI (Settings → Local AI) or your GPU machine for jobs (Settings → My GPU) to run it.";

/** Any job the machine's form offers, on Local AI first; what it makes lands in This computer. */
async function runGpuJob(args: Record<string, unknown>): Promise<string> {
	const kindId = typeof args.kindId === "string" ? args.kindId : "";
	if (!kindId) throw new Error("It does not say which job to run.");
	const picked = await machineForKind(kindId);
	if (!picked) throw new LocalScheduledWait(NO_MACHINE);
	const values = keptJobValues((args.values ?? {}) as Record<string, unknown>);
	const { files } = await runMachineJob(picked.config, kindId, values);
	if (files.length === 0) throw new Error(`${picked.local ? "ComfyUI on this computer" : "Your GPU machine"} finished without a file.`);
	const { added, skipped } = await addLocalFiles(files);
	if (added.length === 0) throw new Error(skipped[0] ?? "The files could not be kept on this computer.");
	return keptFilesNote(added.length);
}

/** A To review video into the account's review queue, where its Auto post takes over. */
async function runSendPost(args: Record<string, unknown>): Promise<string> {
	if (!currentSendRoute(true)) {
		throw new LocalScheduledWait("Open this on a machine signed in to your Action Editor account to send it.");
	}
	const postId = typeof args.postId === "string" ? args.postId : "";
	const post = (await listLocalPosts("*")).find((p) => p.id === postId);
	if (!post) throw new Error("That video is no longer in To review on this device.");
	if (post.sentToQueueId) return "Already in your review queue.";
	const sent = await sendPostToAccount(post, {
		guest: true,
		pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
	});
	return sent.pipelineName ? `Sent to ${sent.pipelineName}'s review queue.` : "Sent to your review queue.";
}

/** Generate Image → Text on Local AI or the person's own GPU machine; the pictures land in This computer. */
async function runGpuImage(args: Record<string, unknown>): Promise<string> {
	const picked = await machineForKind("txt2img");
	if (!picked) throw new LocalScheduledWait(NO_MACHINE);
	const prompt = typeof args.prompt === "string" ? args.prompt : "";
	if (!prompt) throw new Error("It has no prompt.");
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const { files } = await runMachineJob(picked.config, "txt2img", {
		prompt,
		...(num(args.count) ? { count: num(args.count) } : {}),
		...(num(args.width) ? { width: num(args.width) } : {}),
		...(num(args.height) ? { height: num(args.height) } : {}),
		...(num(args.seed) ? { seed: num(args.seed) } : {}),
		...(args.removeBackground === true ? { removeBackground: true } : {}),
	});
	const pictures = files.filter((f) => f.type.startsWith("image/"));
	if (pictures.length === 0) throw new Error(`${picked.local ? "ComfyUI on this computer" : "Your GPU machine"} finished without an image.`);
	const named = pictures.map(
		(f, i) => new File([f], generatedStillFileName(prompt, f.type, i, pictures.length), { type: f.type }),
	);
	const { added, skipped } = await addLocalFiles(named);
	if (added.length === 0) throw new Error(skipped[0] ?? "The pictures could not be kept on this computer.");
	return `${added.length} picture${added.length === 1 ? "" : "s"} in Sources → This computer.`;
}

let registered = false;

/** Register the runners this module holds, once per tab. */
export function registerBuiltInLocalRunners(): void {
	if (registered) return;
	registered = true;
	registerLocalScheduledRunner(GPU_IMAGE_KIND, runGpuImage);
	registerLocalScheduledRunner(GPU_JOB_KIND, runGpuJob);
	registerLocalScheduledRunner(SEND_POST_KIND, runSendPost);
}
