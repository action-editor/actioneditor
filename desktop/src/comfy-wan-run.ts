/**
 * One built-in Wan graph (lib/desktop/comfy/wan-builtin.ts, wan-s2v-builtin.ts)
 * to an MP4: ComfyUI saves each frame, the app reads them back and joins them
 * with its own encoder (native/frames-video.ts), with the speech when given.
 * Shared by Local AI's job routes (comfy.ts) and the job host's interview
 * (comfy-jobs-host.ts), which runs the boxes' `i2v` and `talking_s2v` this way.
 */
import fs from "node:fs";
import path from "node:path";
import { savedFrames } from "../../lib/desktop/comfy/wan-builtin";
import { fetchComfyView, runLockedWorkflow, setComfyOrigin } from "../../workers/ai-image-video/src/comfy-runtime.mjs";
import { framesToMp4 } from "./native/frames-video";

export async function uploadToComfy(origin: string, bytes: Uint8Array, name: string, type = "image/png"): Promise<string> {
	const body = new FormData();
	body.append("image", new Blob([new Uint8Array(bytes)], { type }), name);
	body.append("overwrite", "true");
	const up = await fetch(`${origin}/upload/image`, { method: "POST", body });
	if (!up.ok) throw new Error(`ComfyUI would not take ${name} (${up.status}).`);
	return ((await up.json()) as { name?: string }).name ?? name;
}

export async function wanGraphToMp4(opts: {
	origin: string;
	name: string;
	graph: Record<string, unknown>;
	/** The SaveImage node: "14" in the I2V and T2V graphs, "90" in S2V. */
	saveNode?: string;
	fps: number;
	size: { width: number; height: number };
	/** Where the frames go while they are joined, and the MP4's path. */
	dir: string;
	out: string;
	audio?: string;
	timeoutMs: number;
	onFraction?: (fraction: number) => void;
	/** ComfyUI's progress as the tracker reports it (label, stage, steps), for the job host's band mapping. */
	onProgress?: (snap: Record<string, unknown>) => void;
}): Promise<number> {
	setComfyOrigin(opts.origin);
	const result = (await runLockedWorkflow({
		name: opts.name,
		graph: opts.graph,
		inputs: {},
		timeoutMs: opts.timeoutMs,
		onProgress: (snap: Record<string, unknown>) => {
			opts.onFraction?.(Math.max(0, Math.min(1, Number(snap.fraction) || 0)));
			opts.onProgress?.(snap);
		},
	})) as { history: unknown };
	const frames = savedFrames(result.history, opts.saveNode);
	if (!frames.length) throw new Error("ComfyUI finished without frames.");
	const framesDir = path.join(opts.dir, `frames-${path.basename(opts.out, ".mp4")}`);
	fs.mkdirSync(framesDir, { recursive: true });
	try {
		for (const [index, frame] of frames.entries()) {
			const view = (await fetchComfyView(frame)) as { bytes: Uint8Array };
			fs.writeFileSync(path.join(framesDir, `${String(index + 1).padStart(8, "0")}.png`), view.bytes);
		}
		await framesToMp4(path.join(framesDir, "%08d.png"), opts.fps, opts.out, opts.size, opts.audio);
	} finally {
		fs.rmSync(framesDir, { recursive: true, force: true });
	}
	return frames.length;
}
