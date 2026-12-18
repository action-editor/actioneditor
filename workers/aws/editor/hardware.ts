/**
 * What this machine is, for the AWS editor server: desktop/src/native/hardware.ts
 * reads the card from Chrome's GPU info, which a server has none of. Here
 * nvidia-smi says whether there is an NVIDIA card and how much memory it has,
 * so a g4dn or g6 instance gets the larger captions and language models and a
 * CPU instance the ones that finish on processors (lib/desktop/hardware-tier.ts).
 * workers/aws/editor/build.mjs puts this module in place of the desktop one.
 */
import { execFileSync } from "node:child_process";
import os from "node:os";
import { type HardwareFacts, type HardwarePlan, planFor } from "../../../lib/desktop/hardware-tier";
import { log } from "../../../desktop/src/log";

export interface HardwareReport {
	facts: HardwareFacts;
	plan: HardwarePlan;
}

let cached: Promise<HardwareReport> | null = null;

/**
 * The first NVIDIA card's memory in GB; null when there is none, undefined when nvidia-smi
 * did not answer (it can take many seconds on the first call after a boot), so the caller
 * asks again rather than settling on "no card".
 */
export function nvidiaVramGb(run: () => string = () => execFileSync("nvidia-smi", ["--query-gpu=memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 30_000 })): number | null | undefined {
	try {
		const mib = Number(run().trim().split("\n")[0]);
		return Number.isFinite(mib) && mib > 0 ? Math.round((mib / 1024) * 10) / 10 : null;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? null : undefined;
	}
}

export function hardwareReport(): Promise<HardwareReport> {
	if (cached) return cached;
	const answer = nvidiaVramGb();
	const vramGb = answer ?? null;
	const facts: HardwareFacts = {
		ramGb: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
		cores: os.cpus().length,
		gpu: vramGb ? "discrete" : "none",
		...(vramGb ? { vramGb } : {}),
	};
	const plan = planFor(facts);
	log("hardware", `${facts.ramGb} GB, ${facts.cores} cores, ${vramGb ? `NVIDIA ${vramGb} GB` : answer === undefined ? "nvidia-smi did not answer (asking again next time)" : "no graphics card"}: ${JSON.stringify(plan)}`);
	const report = Promise.resolve({ facts, plan });
	// Kept only once nvidia-smi has answered; a slow first call after a boot is asked again.
	if (answer !== undefined) cached = report;
	return report;
}
