import { execFileSync } from "node:child_process";

/** nvidia-smi must list a GPU. A missing binary or an empty list is not a driver. */

export function nvidiaSmiHasGpu(stdout) {
	const text = String(stdout ?? "");
	if (!text.trim()) return false;
	return /\bGPU\b|\d+\s*MiB|NVIDIA/i.test(text);
}


let driverVersion = null;
/** Host driver version from nvidia-smi, read once. Empty when there is no GPU. */
export function nvidiaDriverVersion() {
	if (driverVersion !== null) return driverVersion;
	try {
		driverVersion = String(
			execFileSync("nvidia-smi", ["--query-gpu=driver_version", "--format=csv,noheader"], {
				timeout: 8000,
				encoding: "utf8",
			}),
		)
			.split("\n")[0]
			.trim();
	} catch {
		driverVersion = "";
	}
	return driverVersion;
}
