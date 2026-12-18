/**
 * gpu-machine.ts for the Generate Image panel in generate-image-run.spec.ts: every export as it is,
 * but the job goes to a fake Hugging Face that ends when the spec says.
 */

import type { GpuMachineConfig, GpuMachineJob } from "../../packages/actioneditor-editor/services/gpu-machine";

export * from "../../packages/actioneditor-editor/services/gpu-machine";

type Ending = { files: File[]; job: GpuMachineJob };
const w = window as unknown as { __finishRun: () => Promise<void>; __failRun: (message: string) => void };

export async function machineForKind(): Promise<{ config: GpuMachineConfig; local: boolean }> {
	return { config: { url: "https://huggingface.co", key: "", runner: "huggingface" } as GpuMachineConfig, local: false };
}

export function runMachineJob(
	_machine: GpuMachineConfig,
	kind: string,
	_values: unknown,
	opts: { onUpdate?: (job: GpuMachineJob) => void; signal?: AbortSignal } = {},
): Promise<Ending> {
	const job: GpuMachineJob = { id: "fake", kind, label: "Image", status: "running", error: null, file: null, files: [], outputName: null, progress: null };
	opts.onUpdate?.(job);
	return new Promise<Ending>((resolve, reject) => {
		w.__finishRun = async () => {
			const canvas = new OffscreenCanvas(8, 8);
			const ctx = canvas.getContext("2d");
			if (ctx) {
				ctx.fillStyle = "#c33";
				ctx.fillRect(0, 0, 8, 8);
			}
			const blob = await canvas.convertToBlob({ type: "image/png" });
			resolve({ files: [new File([blob], "teapot.png", { type: "image/png" })], job: { ...job, status: "done", result: { seed: 2166102744 } } as GpuMachineJob });
		};
		w.__failRun = (message: string) => reject(new Error(message));
		opts.signal?.addEventListener("abort", () => reject(new Error("Stopped.")));
	});
}
