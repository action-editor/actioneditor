/**
 * One still made on the person's own compute ("Run on": this computer's Local AI, their GPU machine
 * or their Hugging Face), for the generate buttons that otherwise go to our cloud: the Inspector's
 * AI image recipe and Storyline's Compose still. The same jobs AI Image sends (GenerateImagePanel):
 * txt2img from a prompt, image_edit from up to three reference pictures. Captions come from
 * generate.image.gpu(.local|.huggingface).
 */

import { shapeFromDimensions } from "@/lib/image/gen";
import { type GpuMachineJob, machineForKind, runMachineJob } from "./gpu-machine";
import { recordMachinePrompt } from "./machine-prompt-history";

export type MachineStillKind = "txt2img" | "image_edit";
export type MachinePick = NonNullable<Awaited<ReturnType<typeof machineForKind>>>;

/** The caption group under generate.image for where the job runs. */
export function machineCaptionGroup(picked: MachinePick): "gpu" | "gpu.local" | "gpu.huggingface" {
	return picked.local ? "gpu.local" : picked.config.runner === "huggingface" ? "gpu.huggingface" : "gpu";
}

/** The caption key under that group for a job update. */
export function machineCaptionKey(job: GpuMachineJob): { key: "running" | "runningPct" | "waiting" | "waking"; pct?: number } {
	// Only the studio Space wakes (hf-studio-runner.ts studioAwake): its captions have the key.
	if (job.status === "waking") return { key: "waking" };
	if (job.status !== "running") return { key: "waiting" };
	const pct = job.progress?.max ? Math.round((job.progress.value / job.progress.max) * 100) : null;
	return pct == null ? { key: "running" } : { key: "runningPct", pct };
}

async function asFile(url: string, i: number): Promise<File> {
	// A guest's picture is kept in this browser (`local://`, local-storylines.ts).
	const { blobOfMediaUrl } = await import("./local-storylines");
	const blob = await blobOfMediaUrl(url).catch((e) => {
		throw new Error(`Could not read reference picture ${i + 1}: ${e instanceof Error ? e.message : e}`);
	});
	return new File([blob], `reference-${i + 1}.png`, { type: blob.type || "image/png" });
}

/**
 * Makes one still on `picked`. `imageUrls` (image_edit only): the references in order, the first the
 * picture drawn over; at most three are sent, as AI Image does.
 */
export async function makeMachineStill(
	picked: MachinePick,
	kind: MachineStillKind,
	input: { prompt: string; imageUrls?: string[]; width: number; height: number },
	opts: { signal?: AbortSignal; onUpdate?: (job: GpuMachineJob) => void } = {},
): Promise<File> {
	const refs = kind === "image_edit" ? await Promise.all((input.imageUrls ?? []).slice(0, 3).map(asFile)) : [];
	if (kind === "image_edit" && refs.length === 0) throw new Error("Add a reference picture first.");
	void recordMachinePrompt({ prompt: input.prompt, shape: shapeFromDimensions(input.width, input.height) });
	const { files } = await runMachineJob(
		picked.config,
		kind,
		kind === "image_edit"
			? {
					prompt: input.prompt,
					image: refs[0],
					...(refs.length > 1 ? { images: refs.slice(1) } : {}),
					width: input.width,
					height: input.height,
				}
			: { prompt: input.prompt, count: 1, width: input.width, height: input.height },
		{ signal: opts.signal, onUpdate: opts.onUpdate },
	);
	const still = files.find((file) => file.type.startsWith("image/"));
	if (!still) throw new Error("finished without an image");
	return still;
}
