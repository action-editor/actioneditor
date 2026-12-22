/**
 * End-to-end check of lib/source/store/people.ts against the store the local
 * key belongs to, under a file no real file can have. Removes what it wrote.
 *
 *   pnpm exec tsx scripts/people-store-check.ts
 */
import { config } from "dotenv";

config({ path: ".env.local" });

import { randomUUID } from "node:crypto";
import { storeFileKey } from "../lib/source/store/look";
import {
	clearFilePeople,
	countDetections,
	countSpeakers,
	DETECTION_NAMESPACE,
	detectionsLike,
	matchPeople,
	matchSpeakers,
	type PeopleKind,
	PEOPLE_DIM,
	putDetections,
	putPeople,
	putSpeakers,
	readDetections,
	readSpeakers,
	SPEAKER_NAMESPACE,
} from "../lib/source/store/people";
import { moveFileRecords } from "../lib/source/store/rekey";
import { useTrialAccount } from "./store-account";

const unit = (v: number[]) => {
	const n = Math.hypot(...v);
	return v.map((x) => x / n);
};
/** A vector near axis `a`, nudged by `k`. */
const near = (dim: number, a: number, k: number) => unit(Array.from({ length: dim }, (_, i) => (i === a ? 1 : i === (a + 1 + k) % dim ? 0.05 * (k + 1) : 0)));

async function main() {
	useTrialAccount();
	for (const kind of ["face", "appearance"] as PeopleKind[]) {
		const dim = PEOPLE_DIM[kind];
		const a = { provider: "selftest", fileId: `people-check-a-${kind}` };
		const b = { provider: "selftest", fileId: `people-check-b-${kind}` };
		await clearFilePeople(kind, a).catch(() => {});
		await clearFilePeople(kind, b).catch(() => {});
		try {
			// Two people in file a: ten stills of one, five of the other.
			const rows = [
				...Array.from({ length: 10 }, (_, i) => ({ id: randomUUID(), tSec: i, embedding: near(dim, 0, i) })),
				...Array.from({ length: 5 }, (_, i) => ({ id: randomUUID(), tSec: 20 + i, embedding: near(dim, 7, i) })),
			];
			console.log(kind, "write", await putDetections(kind, a, rows, rows.map((r) => r.tSec)));
			console.log(kind, "count", await countDetections(kind, a), "(15 expected)");
			// The still at 3 s made again with a new row: the old record goes.
			const again = { id: randomUUID(), tSec: 3, embedding: near(dim, 0, 3) };
			await putDetections(kind, a, [again], [3]);
			console.log(kind, "count after a rewrite", await countDetections(kind, a), "(15 expected)");
			const read = await readDetections(kind, a, 100);
			console.log(kind, "read", read.length, "has the new row", read.some((r) => r.rowId === again.id), "lost the old", !read.some((r) => r.rowId === rows[3].id));
			const thin = await readDetections(kind, a, 5);
			console.log(kind, "thinned read", thin.length, "(5 expected)");
			const started = Date.now();
			const like = await detectionsLike(kind, a, [near(dim, 0, 0), near(dim, 7, 0)], 0.5, rows.map((r) => r.tSec));
			console.log(kind, "like", like.map((l) => l.length), "(10 and 5 expected)", Date.now() - started, "ms; best", like[0][0]?.score.toFixed(4));
			await putPeople(kind, a, [
				{ cluster: 0, tSec: 0, count: 10, embedding: near(dim, 0, 0) },
				{ cluster: 1, tSec: 20, count: 5, embedding: near(dim, 7, 0) },
			]);
			await putPeople(kind, b, [{ cluster: 0, tSec: 4, count: 3, embedding: near(dim, 7, 2) }]);
			const t = Date.now();
			const matches = await matchPeople(kind, [near(dim, 7, 0), near(dim, 0, 0)], [b], 0.4);
			console.log(kind, "match", JSON.stringify(matches.map((m) => m.map((x) => ({ file: x.fileId, cluster: x.cluster, tSec: x.tSec, score: Number(x.score.toFixed(3)) })))), Date.now() - t, "ms (one match, then none)");
			// A moved file: its records follow the new key, vectors intact.
			const [from, to] = await Promise.all([storeFileKey(a.provider, a.fileId), storeFileKey(b.provider, b.fileId)]);
			const moved = await moveFileRecords(DETECTION_NAMESPACE[kind], from, to);
			const there = await readDetections(kind, b, 100);
			console.log(kind, "moved", moved, "now under the new file", there.length, "left under the old", await countDetections(kind, a), "vector kept", there[0]?.embedding.length);
		} finally {
			await clearFilePeople(kind, a);
			await clearFilePeople(kind, b);
			console.log(kind, "left after cleanup", await countDetections(kind, a));
		}
	}
	await checkSpeakers();
}

/** Who is talking: one record per voice per file, the face whose mouth moved while it talked. */
async function checkSpeakers() {
	const dim = PEOPLE_DIM.face;
	const model = "people-check";
	const a = { provider: "selftest", fileId: "people-check-a-speakers" };
	const b = { provider: "selftest", fileId: "people-check-b-speakers" };
	const c = { provider: "selftest", fileId: "people-check-c-speakers" };
	for (const f of [a, b, c]) await putSpeakers(f, []).catch(() => {});
	try {
		// Three voices, one matched to no face.
		const wrote = await putSpeakers(
			a,
			[
				{ voice: 0, embedding: near(dim, 0, 0) },
				{ voice: 1, embedding: near(dim, 7, 0) },
				{ voice: 2, embedding: null },
			],
			{ model },
		);
		console.log("speakers write", wrote, "count", await countSpeakers(a), "(2 and 2 expected)");
		// Run again: voice 1 is not found any more and voice 3 is new; the removal and the write are one request.
		await putSpeakers(
			a,
			[
				{ voice: 0, embedding: near(dim, 0, 1) },
				{ voice: 3, embedding: near(dim, 9, 0) },
			],
			{ model },
		);
		const read = await readSpeakers(a);
		console.log("speakers after a re-run", JSON.stringify(read.map((s) => [s.voice, s.model, s.embedding.length])), "(voices 0 and 3, 512 each)");
		await putSpeakers(b, [{ voice: 5, embedding: near(dim, 0, 2) }], { model });
		const t = Date.now();
		const found = await matchSpeakers([near(dim, 0, 0), near(dim, 7, 0)], [b], 0.75, { model });
		console.log(
			"speakers match",
			JSON.stringify(found.map((m) => m.map((x) => ({ file: x.fileId, voice: x.voice, score: Number(x.score.toFixed(3)) })))),
			Date.now() - t,
			"ms (voice 5, then none)",
		);
		const other = await matchSpeakers([near(dim, 0, 0)], [b], 0.75, { model: "another-pass" });
		console.log("speakers match under another pass", other[0].length, "(0 expected)");
		// A moved file: its voices follow the new key, numbers and vectors intact.
		const [from, to] = await Promise.all([storeFileKey(a.provider, a.fileId), storeFileKey(c.provider, c.fileId)]);
		const moved = await moveFileRecords(SPEAKER_NAMESPACE, from, to);
		const there = await readSpeakers(c);
		console.log(
			"speakers moved",
			moved,
			"now under the new file",
			JSON.stringify(there.map((s) => s.voice)),
			"left under the old",
			await countSpeakers(a),
			"vector kept",
			there[0]?.embedding.length,
		);
	} finally {
		for (const f of [a, b, c]) await putSpeakers(f, []);
		console.log("speakers left after cleanup", (await Promise.all([a, b, c].map((f) => countSpeakers(f)))).join(", "));
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
