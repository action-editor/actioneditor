import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clothesForWeather,
	forecastSampleForHour,
	isOutdoorHour,
	type ForecastSample,
} from "../lib/places/weather";
import { activityForHour, applyHourRange, objectIdsForHour, placeIdForHour, type CalendarDay } from "../lib/avatar/calendar";

const samples: ForecastSample[] = [
	{ time: "2026-10-02T14:00:00Z", tempC: 8, precipMm: 0, windMps: 2 },
	{ time: "2026-10-02T15:00:00Z", tempC: 26, precipMm: 0, windMps: 1 },
	{ time: "2026-10-02T19:00:00Z", tempC: 4, precipMm: 2, windMps: 3 },
];

test("forecast sample matches that hour in the pipeline timezone", () => {
	assert.equal(forecastSampleForHour(samples, "2026-10-02", 15, "UTC")?.tempC, 26);
	assert.equal(forecastSampleForHour(samples, "2026-10-02", 14, "UTC")?.tempC, 8);
	assert.equal(forecastSampleForHour(samples, "2026-10-02", 15, "America/New_York")?.tempC, 4);
	assert.equal(forecastSampleForHour(samples, "2026-11-01", 15, "UTC"), null);
});

test("outdoor rain adds a coat and an indoor hour does not", () => {
	assert.equal(isOutdoorHour("shopping on the street", "park"), true);
	assert.equal(isOutdoorHour("cooking dinner", "park"), false);
	assert.equal(isOutdoorHour("a normal day", ""), false);
	assert.deepEqual(clothesForWeather(samples[2]!), { top: "coat" });
	assert.deepEqual(clothesForWeather(samples[1]!), { top: "t-shirt" });
	assert.equal(clothesForWeather({ time: "t", tempC: 18, precipMm: 0, windMps: 2 }), null);
});

test("place and objects fall back without replacing a pinned hour", () => {
	const day: CalendarDay = {
		day: "2026-10-02",
		weightTrend: "maintain",
		placeId: "day-place",
		objectIds: ["drink"],
		hours: Array.from({ length: 24 }, () => ({ backgrounds: [], composites: [], videos: [] })),
	};
	day.hours[15] = { backgrounds: [], composites: [], videos: [], placeId: "hour-place", objectIds: ["watch"] };
	assert.equal(placeIdForHour(day, 15, ["pipeline-place"]), "hour-place");
	assert.equal(placeIdForHour(day, 9, ["pipeline-place"]), "day-place");
	assert.deepEqual(objectIdsForHour(day, 15), ["watch"]);
	assert.deepEqual(objectIdsForHour(day, 9), ["drink"]);
	assert.equal(activityForHour("hiking", undefined, "At the park. Promote a watch."), "");
	assert.equal(activityForHour("hiking", undefined, "At the park."), "");
	assert.equal(activityForHour("hiking", "already set", "At the park."), "already set");
	const ranged = applyHourRange(day, 14, 16, { clothes: { top: "jacket" }, placeId: "park" });
	assert.equal(ranged.hours[14]?.clothes?.top, "jacket");
	assert.equal(ranged.hours[16]?.placeId, "park");
	assert.equal(ranged.hours[13]?.clothes?.top, undefined);
});
