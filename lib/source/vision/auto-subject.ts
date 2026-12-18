/**
 * Where a reframe window goes when nobody has picked a subject: on whoever
 * is talking when the file knows, else on the person it was already on, else
 * the largest face, a person, or the clearest thing in the picture. One
 * subject per still, so the window moves with it and cuts when the subject
 * changes. Pure and client-safe.
 */

import { groupStills, lerpBox, sameSubject } from "./box-motion";
import type { DetailBox, DetailFace, DetailObject } from "./details-shape";
import { cutAt, type SpeakerCut } from "./speaker-shots";

/** The subject at one still. `face` places it above the middle of the window. */
export type SubjectPoint = { t: number; box: DetailBox; face: boolean };

const area = (b: DetailBox) => b.width * b.height;

function largest<T extends { box: DetailBox }>(rows: readonly T[]): T | null {
	let best: T | null = null;
	for (const row of rows) if (!best || area(row.box) > area(best.box)) best = row;
	return best;
}

/** The subject of each still, in time order. */
export function autoSubjectPath(
	rows: { faces: readonly DetailFace[]; objects: readonly DetailObject[] },
	cuts: readonly SpeakerCut[] = [],
): SubjectPoint[] {
	const faces = new Map(groupStills(rows.faces).map((s) => [s.t, s.rows]));
	const things = new Map(groupStills(rows.objects).map((s) => [s.t, s.rows]));
	const times = [...new Set([...faces.keys(), ...things.keys()])].sort((a, b) => a - b);
	const out: SubjectPoint[] = [];
	for (const t of times) {
		const here = faces.get(t) ?? [];
		const seen = things.get(t) ?? [];
		const people = seen.filter((o) => o.label === "person");
		const prev = out[out.length - 1];
		const talking = cuts.length ? (cutAt(cuts, t)?.box ?? null) : null;
		let pick: { box: DetailBox; face: boolean } | null = null;
		if (talking) {
			// The cut holds a shot's first box; the face found on this still is where that person is now.
			const now = here.find((f) => sameSubject(f.box, talking));
			pick = { box: now?.box ?? talking, face: true };
		}
		if (!pick && prev) {
			const pool = prev.face ? here : seen;
			const same = pool.find((row) => sameSubject(row.box, prev.box));
			if (same) pick = { box: same.box, face: prev.face };
		}
		if (!pick) {
			const face = largest(here);
			const person = face ? null : largest(people);
			// With nobody in the picture, the thing the detector is surest of, weighed by its size.
			const thing = face || person ? null : [...seen].sort((a, b) => b.score * area(b.box) - a.score * area(a.box))[0];
			if (face) pick = { box: face.box, face: true };
			else if (person) pick = { box: person.box, face: false };
			else if (thing) pick = { box: thing.box, face: false };
		}
		if (pick) out.push({ t, ...pick });
	}
	return out;
}

/** The subject at a time: it slides between stills while it is the same subject and cuts when it is not. */
export function subjectAt(path: readonly SubjectPoint[], t: number): { box: DetailBox; face: boolean } | null {
	if (path.length === 0) return null;
	if (t <= path[0].t) return path[0];
	for (let i = 1; i < path.length; i++) {
		if (t > path[i].t) continue;
		const a = path[i - 1];
		const b = path[i];
		if (a.face !== b.face || !sameSubject(a.box, b.box)) return a;
		return { box: lerpBox(a.box, b.box, (t - a.t) / (b.t - a.t)), face: a.face };
	}
	return path[path.length - 1];
}
