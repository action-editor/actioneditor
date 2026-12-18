/**
 * The records test's 30-minute file with vectors in the store, for the
 * bundle files' tests (test/source-bundle-files.test.ts,
 * test/source-store-rebuild.test.ts): its records, and look windows,
 * detections, people and voices written by the app's own writers
 * (lib/source/store/look.ts, people.ts) to a store stand-in, so a bundle
 * reads the rows in the shapes production holds. No network.
 */

import { LOOK_DIM, putLookWindows } from "../../lib/source/store/look";
import { PEOPLE_DIM, putDetections, putPeople, putSpeakers } from "../../lib/source/store/people";
import type { SourceRecord } from "../../lib/source/store/records";
import type { StoreFetch } from "../../lib/source/store/turbopuffer";
import { ADDRESS, CANONICAL, fixtureRecords } from "./source-store-fixture";

export const ENV = { TURBOPUFFER_API_KEY: "test-key" };

/** A seeded unit vector: the same seed makes the same vector. */
export function seededVector(dim: number, seed: number): number[] {
	let s = seed >>> 0 || 1;
	const v = Array.from({ length: dim }, () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296 - 0.5;
	});
	const norm = Math.hypot(...v) || 1;
	return v.map((x) => x / norm);
}

/** How many rows of each vector section the world writes. */
export const VECTOR_COUNTS = { look: 30, faces: 24, appearance: 12, "face-people": 3, "appearance-people": 3, speakers: 2 } as const;

/** Write the file's vectors through the app's writers. */
export async function seedVectors(fetch: StoreFetch, address = ADDRESS, seed = 1): Promise<void> {
	const opts = { env: ENV, fetch };
	let n = seed * 10_000;
	const windows = Array.from({ length: VECTOR_COUNTS.look }, (_, i) => ({ t0: i * 2, t1: i * 2 + 2, embedding: seededVector(LOOK_DIM, ++n) }));
	await putLookWindows(address.provider, address.fileId, windows, opts);
	const detections = (count: number, dim: number, tag: string) =>
		Array.from({ length: count }, (_, i) => ({ id: `${tag}-${String(i).padStart(4, "0")}-4000-8000-000000000000`, tSec: i * 3, embedding: seededVector(dim, ++n) }));
	await putDetections("face", address, detections(VECTOR_COUNTS.faces, PEOPLE_DIM.face, "0000face"), [], opts);
	await putDetections("appearance", address, detections(VECTOR_COUNTS.appearance, PEOPLE_DIM.appearance, "00000a0b"), [], opts);
	const people = (count: number, dim: number) => Array.from({ length: count }, (_, i) => ({ cluster: i, tSec: i * 60, count: 10 + i, embedding: seededVector(dim, ++n) }));
	await putPeople("face", address, people(VECTOR_COUNTS["face-people"], PEOPLE_DIM.face), opts);
	await putPeople("appearance", address, people(VECTOR_COUNTS["appearance-people"], PEOPLE_DIM.appearance), opts);
	await putSpeakers(
		address,
		Array.from({ length: VECTOR_COUNTS.speakers }, (_, voice) => ({ voice, embedding: seededVector(PEOPLE_DIM.face, ++n) })),
		{ ...opts, model: "speakers-test" },
	);
}

/** The fixture's records under its canonical id. */
export async function worldRecords(canonical: string = CANONICAL): Promise<SourceRecord[]> {
	return (await fixtureRecords(canonical)).records;
}
