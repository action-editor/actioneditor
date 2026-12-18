import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	expandFrameTimes,
	shotstackFramePriceUsd,
	shotstackV1PriceUsd,
	usd3,
} from "../integrations/agentcash/pricing";

describe("shotstackV1PriceUsd", () => {
	it("prices 60s at $0.10 with 3 dp", () => {
		assert.equal(shotstackV1PriceUsd(60), "0.100");
	});

	it("bills 1s as $0.002 (round up)", () => {
		assert.equal(shotstackV1PriceUsd(1), "0.002");
	});

	it("prices 15s at $0.025", () => {
		assert.equal(shotstackV1PriceUsd(15), "0.025");
	});

	it("prices 90s at $0.15", () => {
		assert.equal(shotstackV1PriceUsd(90), "0.150");
	});
});

describe("shotstackFramePriceUsd", () => {
	it("prices one frame like 1s video", () => {
		assert.equal(shotstackFramePriceUsd(1), "0.002");
	});

	it("multiplies per frame (not creditsFromSeconds(N))", () => {
		assert.equal(shotstackFramePriceUsd(15), "0.030");
	});

	it("prices 60 frames at max batch", () => {
		assert.equal(shotstackFramePriceUsd(60), "0.120");
	});
});

describe("usd3", () => {
	it("formats to 3 decimals", () => {
		assert.equal(usd3(0.025), "0.025");
		assert.equal(usd3(0.1), "0.100");
	});
});

describe("expandFrameTimes", () => {
	it("returns explicit times sorted and deduped", () => {
		assert.deepEqual(
			expandFrameTimes({ times: [3.25, 0, 3.25], durationSeconds: 15 }),
			[0, 3.25],
		);
	});

	it("builds every_second grid", () => {
		assert.deepEqual(
			expandFrameTimes({ every_second: true, durationSeconds: 3 }),
			[0, 1, 2],
		);
	});

	it("merges times and every_second", () => {
		assert.deepEqual(
			expandFrameTimes({
				times: [1.5],
				every_second: true,
				durationSeconds: 3,
			}),
			[0, 1, 1.5, 2],
		);
	});

	it("caps at maxCount", () => {
		const times = expandFrameTimes({
			every_second: true,
			durationSeconds: 120,
			maxCount: 10,
		});
		assert.equal(times.length, 10);
		assert.equal(times[0], 0);
		assert.equal(times[9], 9);
	});

	it("returns empty when neither times nor every_second", () => {
		assert.deepEqual(expandFrameTimes({ durationSeconds: 15 }), []);
	});
});
