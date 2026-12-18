/**
 * Marketplace offer scoring. Hard filters first, then cost-per-work with
 * learned perf, reliability, and a multi-GPU penalty.
 */

import type { FleetEnv } from "./env";
import { archMeetsFloor, archSecondsPrior, gpuArchitecture } from "./gpu-arch";
import { parseCudaVersion, parseDiskGb } from "./dedicated";
import type { CloreOffer } from "./providers/clore";
import { expectedSeconds, measuredWeight, type PerfTable } from "./perf";

export interface ScoredOffer {
	offer: CloreOffer;
	score: number;
	usdPerHour: number;
	arch: string | null;
	gpuCount: number;
	vramGb: number;
	reason?: string;
	explore?: boolean;
}

export interface HostHistory {
	gpuModel: string;
	country?: string;
	batteryPassRate: number;
	earlyDeathRate: number;
	samples: number;
}

function usdPerHour(offer: CloreOffer, spot: boolean): number | null {
	const n = spot
		? offer.price?.usd?.spot_usd
		: offer.price?.usd?.on_demand_usd;
	if (typeof n === "number" && Number.isFinite(n) && n > 0) return n;
	return null;
}

function vramGb(offer: CloreOffer): number {
	const g = offer.specs?.gpuram;
	if (typeof g === "number" && g > 0) {
		return g > 64 ? g / 1024 : g;
	}
	const arr = offer.gpu_array ?? [];
	const sum = arr.reduce((s, x) => s + (Number(x.mem) || 0), 0);
	return sum > 64 ? sum / 1024 : sum;
}

function gpuCount(offer: CloreOffer): number {
	if (offer.gpu_array?.length) return offer.gpu_array.length;
	const m = String(offer.specs?.gpu ?? "").match(/^(\d+)\s*x/i);
	if (m) return Number.parseInt(m[1], 10) || 1;
	return 1;
}

function cores(offer: CloreOffer): number {
	const cpu = String(offer.specs?.cpu ?? "");
	const m = cpu.match(/(\d+)\s*core/i) || cpu.match(/\b(\d+)\s*v?cpu/i);
	return m ? Number.parseInt(m[1], 10) : 4;
}

export function hardFilterOffer(
	offer: CloreOffer,
	cfg: FleetEnv,
	opts: { spot?: boolean; fleetUsdPerHour?: number } = {},
): string | null {
	const vram = vramGb(offer);
	if (vram < cfg.minVramGb) return `vram ${vram} < ${cfg.minVramGb}`;
	const ram = offer.specs?.ram;
	if (typeof ram !== "number" || !(ram > 0)) return "no ram";
	if (ram < cfg.minRamGb) return `ram ${ram} < ${cfg.minRamGb}`;
	const disk = parseDiskGb(offer.specs?.disk ?? null);
	if (disk == null) return "no disk size";
	if (disk < cfg.minDiskGb) return `disk ${disk} < ${cfg.minDiskGb}`;
	const cuda = parseCudaVersion(offer.cuda_version);
	if (cuda == null) return "no cuda version";
	if (cuda < cfg.minCuda) return `cuda ${cuda} < ${cfg.minCuda}`;
	const gpuName = offer.specs?.gpu ?? offer.gpu_array?.[0]?.name ?? "";
	const arch = gpuArchitecture(gpuName);
	if (!archMeetsFloor(arch, cfg.minGpuArch)) {
		return `arch ${arch ?? "unknown"} below ${cfg.minGpuArch}`;
	}
	const sid = String(offer.id);
	if (cfg.serverDenylist.includes(sid)) return `server ${sid} denylisted`;
	const cc = (offer.specs?.net?.cc ?? "").toUpperCase();
	if (cfg.countryAllowlist.length > 0 && !cfg.countryAllowlist.includes(cc)) {
		return `country ${cc} not in allowlist`;
	}
	if (cc && cfg.countryDenylist.includes(cc)) return `country ${cc} denylisted`;
	const down = offer.specs?.net?.down ?? 0;
	if (down && down < cfg.minDownMbps) return `down ${down} < ${cfg.minDownMbps}`;
	const up = offer.specs?.net?.up ?? 0;
	if (up && up < cfg.minUpMbps) return `up ${up} < ${cfg.minUpMbps}`;
	const rel = offer.reliability ?? 1;
	if (rel < cfg.minReliability) return `reliability ${rel} < ${cfg.minReliability}`;
	const mrl = offer.mrl ?? 0;
	if (mrl > 0 && mrl < cfg.minMaxRentalHours) {
		return `mrl ${mrl}h < ${cfg.minMaxRentalHours}h`;
	}
	const price = usdPerHour(offer, opts.spot === true);
	if (price == null) return "no usd price";
	if (price >= cfg.maxOfferUsdPerHour) {
		return `usd/h ${price} >= ${cfg.maxOfferUsdPerHour}`;
	}
	if (cfg.maxUsdPerHour != null) {
		const fleet = (opts.fleetUsdPerHour ?? 0) + price;
		if (fleet > cfg.maxUsdPerHour) return `fleet usd/h ${fleet} > cap`;
	}
	return null;
}

export function scoreOffer(
	offer: CloreOffer,
	cfg: FleetEnv,
	opts: {
		spot?: boolean;
		perf?: PerfTable;
		jobMix?: Record<string, number>;
		history?: HostHistory[];
	} = {},
): ScoredOffer {
	const price = usdPerHour(offer, opts.spot === true) ?? Number.POSITIVE_INFINITY;
	const count = gpuCount(offer);
	const gpuName = offer.specs?.gpu ?? offer.gpu_array?.[0]?.name ?? "";
	const arch = gpuArchitecture(gpuName);
	const usableSlots = 1;
	const gpuPenalty = count > cfg.preferredGpuCount ? count / cfg.preferredGpuCount : 1;
	const rel = offer.reliability ?? 0.8;
	const down = Math.max(offer.specs?.net?.down ?? cfg.minDownMbps, 1);

	let workSeconds = 1;
	// Weight for the architecture prior below: 1 when this GPU has never been
	// timed for the job mix, falling to 0 once its own samples dominate.
	let priorWeight = 1;
	if (opts.perf && opts.jobMix) {
		workSeconds = 0;
		let measured = 0;
		let shares = 0;
		for (const [tool, share] of Object.entries(opts.jobMix)) {
			const shape = {
				tool,
				gpuModel: gpuName,
				cpuModel: offer.specs?.cpu ?? null,
				cores: cores(offer),
			};
			workSeconds += share * expectedSeconds(opts.perf, shape);
			measured += share * measuredWeight(opts.perf, shape);
			shares += share;
		}
		if (workSeconds <= 0) workSeconds = 1;
		if (shares > 0) priorWeight = 1 - measured / shares;
	}
	// Ampere dequantizes our fp8 weights for the matmul and cannot torch.compile,
	// so an untimed Ada offer is expected to finish a job in fewer seconds than an
	// untimed Ampere one at the same price. Nothing else in the offer says that.
	const archFactor = 1 + (archSecondsPrior(arch) - 1) * priorWeight;

	const hist = (opts.history ?? []).find((h) =>
		gpuName.toLowerCase().includes(h.gpuModel.toLowerCase()),
	);
	const histPenalty = hist
		? 1 + (1 - hist.batteryPassRate) + hist.earlyDeathRate
		: 1;

	const costPerJob = (price / 3600) * workSeconds * archFactor;
	const score =
		(costPerJob * gpuPenalty * histPenalty) / (rel * Math.log10(10 + down));

	return {
		offer,
		score,
		usdPerHour: price,
		arch,
		gpuCount: count,
		vramGb: vramGb(offer),
	};
}

export function rankOffers(
	offers: CloreOffer[],
	cfg: FleetEnv,
	opts: {
		spot?: boolean;
		fleetUsdPerHour?: number;
		perf?: PerfTable;
		jobMix?: Record<string, number>;
		history?: HostHistory[];
	} = {},
): { passed: ScoredOffer[]; rejected: Array<{ offer: CloreOffer; reason: string }> } {
	const passed: ScoredOffer[] = [];
	const rejected: Array<{ offer: CloreOffer; reason: string }> = [];
	for (const offer of offers) {
		const reason = hardFilterOffer(offer, cfg, opts);
		if (reason) {
			rejected.push({ offer, reason });
			continue;
		}
		passed.push(scoreOffer(offer, cfg, opts));
	}
	passed.sort((a, b) => a.score - b.score);
	return { passed, rejected };
}

export function pickExploreOffer(
	offers: CloreOffer[],
	cfg: FleetEnv,
	sampledShapes: Set<string>,
	opts: Parameters<typeof rankOffers>[2] = {},
): ScoredOffer | null {
	const { passed } = rankOffers(offers, cfg, opts);
	const under = passed.filter((s) => {
		const name = s.offer.specs?.gpu ?? "";
		return name && !sampledShapes.has(name.toLowerCase());
	});
	return under[0] ?? null;
}
