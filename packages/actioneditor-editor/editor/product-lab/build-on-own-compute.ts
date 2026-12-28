/**
 * Builds an offer's picture or clip on the person's own compute ("Where work runs": this computer's
 * Local AI, their GPU machine or their Hugging Face), for an offer kept in this browser. A guest has
 * no account for the site's cloud to bill, so this is how their images and video get made; the
 * file lands in This computer and the offer keeps a `local-source:` reference to it
 * (local-files.tsx), as when they pick a file by hand.
 *
 * Images: one txt2img still. Text to video: one clip. Image to video: a still, then the clip from
 * it. Slideshows and talking avatars are made by the site's pipelines, so they are not built here.
 */
import type { AssetKind, ProductLabStackItem } from "@/lib/product-lab";
import { type GpuMachineJob, machineForKind, runMachineJob } from "../../services/gpu-machine";
import { addLocalFiles } from "../../services/local-sources";

const OWN_COMPUTE_KINDS: ReadonlySet<AssetKind> = new Set<AssetKind>(["images", "t2v", "i2v"]);

/** The stack item kinds a person's own compute can build. */
export function ownComputeBuilds(kind: AssetKind): boolean {
	return OWN_COMPUTE_KINDS.has(kind);
}

/** Thrown when nothing of the person's own is connected and up for the job. */
export class NoOwnComputeError extends Error {
	constructor() {
		super("no own compute");
		this.name = "NoOwnComputeError";
	}
}

const STILL = { width: 1024, height: 1024 };
const CLIP = { width: 832, height: 480 };
const CLIP_SECONDS = 5;

function slug(title: string): string {
	return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "product-lab";
}

function extOf(file: File, fallback: string): string {
	return /\.([a-z0-9]{2,5})$/i.exec(file.name)?.[1] ?? file.type.split("/")[1]?.split(";")[0] ?? fallback;
}

type BuildOptions = { signal?: AbortSignal; onUpdate?: (job: GpuMachineJob) => void };

/** What the build calls; a test passes its own. */
export type OwnComputeDeps = {
	machineForKind: typeof machineForKind;
	runMachineJob: typeof runMachineJob;
	addLocalFiles: typeof addLocalFiles;
};
const REAL: OwnComputeDeps = { machineForKind, runMachineJob, addLocalFiles };

async function still(prompt: string, opts: BuildOptions, deps: OwnComputeDeps): Promise<File> {
	const picked = await deps.machineForKind("txt2img", { signal: opts.signal });
	if (!picked) throw new NoOwnComputeError();
	const { files } = await deps.runMachineJob(picked.config, "txt2img", { prompt, count: 1, ...STILL }, opts);
	const picture = files.find((f) => f.type.startsWith("image/"));
	if (!picture) throw new Error("It finished without a picture.");
	return picture;
}

/**
 * Builds `item` on the person's own compute and keeps the file in This computer. Returns the
 * reference the offer stores. Throws NoOwnComputeError when none is connected and up.
 */
export async function buildOnOwnCompute(
	item: Pick<ProductLabStackItem, "kind" | "title" | "brief" | "prompts">,
	opts: BuildOptions = {},
	deps: OwnComputeDeps = REAL,
): Promise<{ ref: string }> {
	const prompt = (item.prompts?.[0] || item.brief || item.title).trim();
	let made: File;
	if (item.kind === "images") {
		made = await still(prompt, opts, deps);
	} else if (item.kind === "t2v" || item.kind === "i2v") {
		// Asked before the still is drawn, so an image-to-video with no machine for video costs nothing.
		const picked = await deps.machineForKind(item.kind, { signal: opts.signal });
		if (!picked) throw new NoOwnComputeError();
		const values =
			item.kind === "i2v"
				? { image: await still(prompt, opts, deps), motionPrompt: prompt, durationSec: CLIP_SECONDS }
				: { motionPrompt: prompt, durationSec: CLIP_SECONDS, ...CLIP };
		const { files } = await deps.runMachineJob(picked.config, item.kind, values, opts);
		const clip = files.find((f) => f.type.startsWith("video/"));
		if (!clip) throw new Error("It finished without a video.");
		made = clip;
	} else {
		throw new Error("This kind of file is not built on your own compute.");
	}
	const named = new File([made], `${slug(item.title)}.${extOf(made, item.kind === "images" ? "png" : "mp4")}`, { type: made.type });
	const { added, skipped } = await deps.addLocalFiles([named]);
	if (!added[0]) throw new Error(skipped[0] ?? "The file could not be kept on this computer.");
	return { ref: `local-source:${added[0].id}` };
}
