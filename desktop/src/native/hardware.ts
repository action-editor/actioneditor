/**
 * What this computer is, read once: memory, cores and the graphics card, and
 * the plan that follows from them (lib/desktop/hardware-tier.ts).
 */
import os from "node:os";
import { app } from "electron";
import { type GpuKind, type HardwareFacts, type HardwarePlan, planFor } from "../../../lib/desktop/hardware-tier";
import { log } from "../log";

const NVIDIA = 0x10de;
const AMD = 0x1002;
const INTEL = 0x8086;

export interface HardwareReport {
	facts: HardwareFacts;
	plan: HardwarePlan;
}

let cached: Promise<HardwareReport> | null = null;

async function gpuKind(): Promise<GpuKind> {
	// Every Apple-chip Mac has the same kind of graphics: built in, sharing system memory.
	if (process.platform === "darwin" && process.arch === "arm64") return "apple";
	try {
		const info = (await app.getGPUInfo("basic")) as { gpuDevice?: Array<{ vendorId?: number; active?: boolean }> };
		const devices = info.gpuDevice ?? [];
		if (devices.some((d) => d.vendorId === NVIDIA)) return "discrete";
		// An AMD entry beside an Intel one is a separate card; alone it may be the processor's own.
		if (devices.some((d) => d.vendorId === AMD) && devices.some((d) => d.vendorId === INTEL)) return "discrete";
		return devices.length ? "integrated" : "none";
	} catch {
		return "none";
	}
}

/**
 * The card that decides which Torch a managed ComfyUI gets
 * (lib/desktop/comfy/managed-install.ts torchFor): NVIDIA wins over the
 * others, an AMD card over Intel's built-in graphics.
 */
export async function gpuVendor(): Promise<"nvidia" | "amd" | "intel" | "apple" | "none"> {
	if (process.platform === "darwin" && process.arch === "arm64") return "apple";
	try {
		const info = (await app.getGPUInfo("basic")) as { gpuDevice?: Array<{ vendorId?: number }> };
		const ids = new Set((info.gpuDevice ?? []).map((d) => d.vendorId));
		if (ids.has(NVIDIA)) return "nvidia";
		if (ids.has(AMD)) return "amd";
		if (ids.has(INTEL)) return "intel";
		return "none";
	} catch {
		return "none";
	}
}

/** The report for this computer. The card's own memory is not read yet, so a discrete card is not counted on. */
export function hardwareReport(): Promise<HardwareReport> {
	if (!cached) {
		cached = (async () => {
			const facts: HardwareFacts = {
				ramGb: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
				cores: os.cpus().length,
				gpu: await gpuKind(),
			};
			const plan = planFor(facts);
			log("hardware", `${facts.ramGb} GB, ${facts.cores} cores, graphics ${facts.gpu}: ${JSON.stringify(plan)}`);
			return { facts, plan };
		})();
	}
	return cached;
}
