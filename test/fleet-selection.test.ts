/**
 * Marketplace selection: arch floor, MRL, multi-GPU penalty, country denylist.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFleetEnv } from "../lib/fleet/env";
import { gpuArchitecture } from "../lib/fleet/gpu-arch";
import { hardFilterOffer, rankOffers, scoreOffer } from "../lib/fleet/selection";
import type { CloreOffer } from "../lib/fleet/providers/clore";

function offer(partial: Partial<CloreOffer> & { gpu?: string; vram?: number } = {}): CloreOffer {
	return {
		id: 1,
		specs: {
			gpu: partial.gpu ?? "1x NVIDIA GeForce RTX 3090",
			gpuram: partial.vram ?? 24,
			ram: 64,
			cpu: "16 core",
			disk: "NVMe disk 247.3623046875GB",
			net: { down: 200, up: 50, cc: "US" },
		},
		reliability: 0.95,
		mrl: 168,
		cuda_version: "12.4",
		price: { usd: { on_demand_usd: 0.09 } },
		...partial,
	};
}

const cfg = parseFleetEnv({
	FLEET_MIN_VRAM_GB: "12",
	FLEET_MIN_GPU_ARCH: "turing",
	FLEET_MIN_MAX_RENTAL_HOURS: "72",
	FLEET_MIN_DOWN_MBPS: "50",
	FLEET_MIN_RELIABILITY: "0.7",
	FLEET_COUNTRY_DENYLIST: "RU,CN",
	FLEET_PREFERRED_GPU_COUNT: "1",
});

test("Maxwell 24GB is rejected despite VRAM", () => {
	assert.equal(gpuArchitecture("Tesla M40 24GB"), "maxwell");
	assert.ok(hardFilterOffer(offer({ gpu: "1x Tesla M40", vram: 24 }), cfg));
});

test("Turing+ with enough VRAM and MRL passes", () => {
	assert.equal(hardFilterOffer(offer(), cfg), null);
});

test("short MRL is rejected — MRL is a maximum rental length", () => {
	assert.match(hardFilterOffer(offer({ mrl: 12 }), cfg) ?? "", /mrl/);
});

test("denylisted country is rejected", () => {
	const o = offer();
	o.specs = { ...o.specs, net: { down: 200, cc: "CN" } };
	assert.match(hardFilterOffer(o, cfg) ?? "", /denylist/);
});

test("prefer many single-GPU boxes: 2x GPU scores worse than 1x at the same price", () => {
	const one = scoreOffer(offer({ gpu: "1x NVIDIA GeForce RTX 3090" }), cfg);
	const two = scoreOffer(
		offer({
			gpu: "2x NVIDIA GeForce RTX 3090",
			gpu_array: [{ name: "RTX 3090" }, { name: "RTX 3090" }],
		}),
		cfg,
	);
	assert.ok(two.score > one.score, "multi-GPU penalty");
});

test("rankOffers sorts cheapest passing first", () => {
	const cheap = offer({ id: 2 });
	cheap.price = { usd: { on_demand_usd: 0.05 } };
	const { passed } = rankOffers([offer({ id: 1 }), cheap], cfg);
	assert.equal(passed[0]?.offer.id, 2);
});

test("default rent bar rejects weak marketplace offers", () => {
	const prod = parseFleetEnv({});
	assert.equal(prod.minVramGb, 23);
	assert.equal(prod.minComfyVramGb, 23);
	assert.equal(prod.maxOfferUsdPerHour, 0.1);
	assert.equal(prod.minDiskGb, 200);
	assert.equal(prod.minRamGb, 31);
	assert.equal(prod.minCuda, 12);
	assert.equal(prod.minUpMbps, 20);
	assert.ok(prod.countryDenylist.includes("HK"));
	assert.ok(prod.countryDenylist.includes("RU"));
	assert.equal(prod.countryDenylist.includes("CN"), false);
	assert.equal(prod.countryDenylist.includes("UA"), false);
	assert.ok(prod.serverDenylist.includes("106262"));
	assert.ok(prod.serverDenylist.includes("106605"));
	assert.ok(prod.serverDenylist.includes("114321"));

	assert.match(hardFilterOffer(offer({ vram: 22 }), prod) ?? "", /vram/);
	const priced = offer();
	priced.price = { usd: { on_demand_usd: 0.1 } };
	assert.match(hardFilterOffer(priced, prod) ?? "", /usd\/h/);
	const smallDisk = offer();
	smallDisk.specs = { ...smallDisk.specs, disk: "SSD 150GB" };
	assert.match(hardFilterOffer(smallDisk, prod) ?? "", /disk/);
	const smallRam = offer();
	smallRam.specs = { ...smallRam.specs, ram: 16 };
	assert.match(hardFilterOffer(smallRam, prod) ?? "", /ram/);
	const cuda11 = offer();
	cuda11.cuda_version = "11.8";
	assert.match(hardFilterOffer(cuda11, prod) ?? "", /cuda/);
	const slowUp = offer();
	slowUp.specs = { ...slowUp.specs, net: { down: 200, up: 10, cc: "US" } };
	assert.match(hardFilterOffer(slowUp, prod) ?? "", /up /);
	const ru = offer();
	ru.specs = { ...ru.specs, net: { down: 200, up: 50, cc: "RU" } };
	assert.match(hardFilterOffer(ru, prod) ?? "", /denylist/);
});

test("denylisted marketplace server ids are rejected even when they pass the rest of the bar", () => {
	const prod = parseFleetEnv({});
	const banned = offer({ id: 106262, vram: 24 });
	banned.specs = {
		...banned.specs,
		ram: 64,
		disk: "NVMe 740GB",
		net: { down: 200, up: 50, cc: "AR" },
	};
	banned.cuda_version = "12.4";
	banned.price = { usd: { on_demand_usd: 0.03 } };
	banned.mrl = 720;
	assert.match(hardFilterOffer(banned, prod) ?? "", /106262/);
	const extra = parseFleetEnv({ FLEET_SERVER_DENYLIST: "111259" });
	assert.ok(extra.serverDenylist.includes("106605"));
	assert.ok(extra.serverDenylist.includes("111259"));
});

test("23.5GB / 250GB-disk / 31GB-RAM / CUDA 12.4 US box at $0.09 with 20Mbps up passes", () => {
	const prod = parseFleetEnv({});
	const o = offer({ vram: 23.5 });
	o.specs = {
		...o.specs,
		ram: 31,
		disk: "SAMSUNG SSD SM841 2000GB",
		net: { down: 200, up: 20, cc: "US" },
	};
	o.cuda_version = "12.4";
	o.price = { usd: { on_demand_usd: 0.09 } };
	assert.equal(hardFilterOffer(o, prod), null);
});

test("an untimed Ada offer outranks an untimed Ampere offer at the same price", () => {
	// We load fp8 weights everywhere and Ampere has no fp8 tensor cores, so the
	// same price buys fewer finished videos on a 3090. Nothing else in the offer
	// exposes that, and with no perf samples both shapes fall back to the same
	// global median, so without a prior the two score identically.
	const ampere = scoreOffer(offer({ gpu: "1x NVIDIA GeForce RTX 3090" }), cfg);
	const ada = scoreOffer(offer({ gpu: "1x NVIDIA GeForce RTX 4090" }), cfg);
	assert.equal(ampere.arch, "ampere");
	assert.equal(ada.arch, "ada");
	assert.ok(ada.score < ampere.score, "Ada should win on cost per finished job");
});

test("measured samples override the architecture prior", () => {
	// The prior is a guess about hardware we have not timed. Once an Ada card has
	// actually been measured as slow, the guess must stop defending it — a prior
	// that outlives its evidence is just a permanent thumb on the scale.
	// These numbers are chosen so the prior is load-bearing: 400s measured on Ada
	// against 300s on Ampere. An unfaded 0.7 prior would score Ada at 280 and
	// hand it the win; the faded prior leaves it at ~397 and Ampere keeps it. A
	// wider gap would pass either way and prove nothing.
	const jobMix = { editor_animate_scene: 1 };
	const perf = [
		{
			shapeKey: "gpu:1x nvidia geforce rtx 4090",
			tool: "editor_animate_scene",
			medianSecondsPerUnit: 400,
			sampleCount: 400,
		},
		{
			shapeKey: "gpu:1x nvidia geforce rtx 3090",
			tool: "editor_animate_scene",
			medianSecondsPerUnit: 300,
			sampleCount: 400,
		},
	];
	const ada = scoreOffer(offer({ gpu: "1x NVIDIA GeForce RTX 4090" }), cfg, {
		perf,
		jobMix,
	});
	const ampere = scoreOffer(offer({ gpu: "1x NVIDIA GeForce RTX 3090" }), cfg, {
		perf,
		jobMix,
	});
	assert.ok(
		ampere.score < ada.score,
		"a measured-slow Ada must lose to a measured-fast Ampere",
	);
});
