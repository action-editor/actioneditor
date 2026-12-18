/**
 * GPU architecture floor. VRAM alone is the wrong test — a Tesla M40 has 24GB
 * and is Maxwell, where fp16 is unusable. Unrecognised names are not rented
 * by default.
 */

export const ARCH_RANK: Record<string, number> = {
	maxwell: 1,
	pascal: 2,
	turing: 3,
	ampere: 4,
	ada: 5,
	hopper: 6,
	blackwell: 7,
};

const NAME_ARCH: Array<[RegExp, string]> = [
	// RTX 5000 (Quadro Turing, RTX 5000 Ada) is not a GeForce 50-series card.
	[/blackwell|b200|b100|(?<!quadro )rtx 50[1-9]0\b/i, "blackwell"],
	[/hopper|h100|h200|gh200/i, "hopper"],
	[/ada|l40|l4\b|rtx 40\d{2}|4090|4080|4070|4060/i, "ada"],
	[/ampere|a100|a40|a30|a10|a6000|a5000|a4000|rtx 30\d{2}|3090|3080|3070|3060|3050/i, "ampere"],
	[/turing|rtx 20\d{2}|t4\b|quadro rtx|2080|2070|2060|titan rtx/i, "turing"],
	[/pascal|p40|p100|p4\b|gtx 10\d{2}|1080|1070|1060|titan x/i, "pascal"],
	[/maxwell|m40|m60|gtx 9\d{2}|980|970|960/i, "maxwell"],
];

export function gpuArchitecture(gpuName: string | null | undefined): string | null {
	if (!gpuName) return null;
	for (const [re, arch] of NAME_ARCH) {
		if (re.test(gpuName)) return arch;
	}
	return null;
}

/**
 * Expected seconds-per-job multiplier by architecture, relative to Ampere.
 *
 * This is a *prior*, used only for a GPU we have never timed. It exists because
 * we load fp8 weights everywhere and Ampere has no fp8 tensor cores — the
 * wrapper dequantizes to base precision for the matmul, so fp8 buys VRAM and no
 * speed, and torch.compile fails on sm_86 besides. Ada is the first generation
 * where those two actually pay, which is a throughput difference that nothing
 * else in the offer (price, VRAM, reliability) reveals.
 *
 * Deliberately conservative: a 4090 is widely ~2x a 3090 on this workload, and
 * 0.7 claims far less than that. A prior should lose to evidence quickly, and
 * `expectedSeconds` already shrinks toward measured data as samples arrive.
 */
export const ARCH_SECONDS_PRIOR: Record<string, number> = {
	ampere: 1,
	ada: 0.7,
	hopper: 0.6,
	blackwell: 0.55,
};

export function archSecondsPrior(arch: string | null | undefined): number {
	if (!arch) return 1;
	return ARCH_SECONDS_PRIOR[arch.toLowerCase()] ?? 1;
}

export function archMeetsFloor(arch: string | null, floor: string): boolean {
	if (!arch) return false;
	const got = ARCH_RANK[arch.toLowerCase()];
	const need = ARCH_RANK[floor.toLowerCase()];
	if (got == null || need == null) return false;
	return got >= need;
}
