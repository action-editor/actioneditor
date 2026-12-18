import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

/** nvidia-smi must list a GPU. A missing binary or an empty list is not ready. */
export function readyFromNvidiaSmi(stdout) {
	const text = String(stdout ?? "");
	if (!/\bGPU\b|\d+\s*MiB/i.test(text) && !/NVIDIA/i.test(text)) {
		return { ok: false, reason: "nvidia-smi has no gpu" };
	}
	if (!text.trim()) return { ok: false, reason: "nvidia-smi has no gpu" };
	return { ok: true };
}

/**
 * Readiness with one warmup at a time. /readyz and the job loop both ask;
 * the second caller joins the warmup already running instead of starting a
 * second Python process that would load the model beside the first.
 */
export function createTranscribeReady({ exec = execFileAsync, cwd = HERE } = {}) {
	let warmed = false;
	/** @type {Promise<{ ok: boolean, reason?: string }> | null} */
	let warming = null;

	async function nvidiaSmi() {
		try {
			const { stdout } = await exec(
				"nvidia-smi",
				["--query-gpu=name,memory.total", "--format=csv,noheader"],
				{ timeout: 8000 },
			);
			return readyFromNvidiaSmi(stdout);
		} catch (e) {
			return { ok: false, reason: e?.message ?? "nvidia-smi failed" };
		}
	}

	function warmup() {
		if (warmed) return Promise.resolve({ ok: true });
		if (warming) return warming;
		warming = exec("python3", ["transcribe.py", "warmup"], { timeout: 120_000, cwd })
			.then(() => {
				warmed = true;
				return { ok: true };
			})
			.catch((e) => ({ ok: false, reason: e?.stderr || e?.message || "warmup failed" }))
			.finally(() => {
				warming = null;
			});
		return warming;
	}

	/** 200 only after the host GPU is visible and Whisper small has loaded on CUDA. */
	async function transcribeReady() {
		const gpu = await nvidiaSmi();
		if (!gpu.ok) return gpu;
		return warmup();
	}

	return {
		transcribeReady,
		get warmed() {
			return warmed;
		},
		get warming() {
			return warming !== null;
		},
	};
}

const shared = createTranscribeReady();
export const transcribeReady = shared.transcribeReady;
