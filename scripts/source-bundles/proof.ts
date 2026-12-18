/**
 * The rebuild's proof (plan safeguard F1, "rebuild from bundles proven
 * once"), on the Dev turbopuffer organization with synthetic files only:
 *
 *   1. build the records of N synthetic files (scripts/store-baselines/synthetic.ts)
 *      and seeded vectors in the writers' row shapes, and write both to trial
 *      namespaces A;
 *   2. read back what A holds (ids and digests);
 *   3. write each file's bundle, from its records and A's vectors, to a local
 *      directory (never the bucket); write them all again: nothing is uploaded;
 *   4. delete A;
 *   5. rebuild trial namespaces B from the bundles alone;
 *   6. verify B against the bundles, and B against what A held;
 *   7. change one record and delete another in B: the verify names both;
 *      remove a section file: the bundle is refused as not complete;
 *   8. delete B, whatever happened.
 *
 * Refuses to run unless the organization check tells the key's organization
 * as Dev's. Called by scripts/rebuild-source-store.ts --proof.
 */

import { join } from "node:path";
import {
	BundleError,
	bundleFolder,
	listBundleIds,
	MANIFEST_NAME,
	type ReadRecordsBundle,
	readFileBundle,
	VECTOR_SECTIONS,
	VECTOR_SPECS,
	type VectorNamespaces,
	type VectorSectionName,
	writeFileBundle,
} from "../../lib/source/store/bundle-files";
import {
	compareDigests,
	comparisonOk,
	deleteTrialNamespaces,
	heldTextDigests,
	heldVectorDigests,
	rebuildFile,
	type StoreNamespaces,
	trialNamespaces,
	verifyFile,
} from "../../lib/source/store/bundle-rebuild";
import { lookRecords, storeFileKey } from "../../lib/source/store/look";
import { detectionId, PEOPLE_DIM, PEOPLE_MODEL, speakerId } from "../../lib/source/store/people";
import { recordFile, type SegmentRecord, type SourceRecord } from "../../lib/source/store/records";
import { turbopufferStore } from "../../lib/source/store/store/tpuf";
import { type StoreFetch, type StoreRow, storeUpsert } from "../../lib/source/store/turbopuffer";
import { buildRecords, durationOf, type FileDump } from "../store-baselines/dump";
import { assertDevOrganization } from "../store-baselines/org-guard";
import { syntheticFiles } from "../store-baselines/synthetic";
import { dirBundleStorage } from "./dir-storage";

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

/** The look windows' spacing in the synthetic files: one CLIP window every 2 s. */
const LOOK_EVERY_MS = 2000;

/** A seeded unit vector: the same seed makes the same vector. */
function unitVector(dim: number, seed: number): number[] {
	let s = seed >>> 0 || 1;
	const next = () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
	};
	const v = Array.from({ length: dim }, next);
	const norm = Math.hypot(...v) || 1;
	return v.map((x) => x / norm);
}

/** One synthetic file's rows for the six vector namespaces, in the shapes their writers write (lib/source/store/look.ts, people.ts). */
export async function syntheticVectorRows(dump: FileDump, seed: number): Promise<Record<VectorSectionName, StoreRow[]>> {
	const { provider, fileId } = dump.address;
	const key = await storeFileKey(provider, fileId);
	let n = seed * 1_000_003;
	const v = (dim: number) => unitVector(dim, ++n);
	const lengthMs = Math.round((durationOf(dump) ?? 0) * 1000);
	const windows = [];
	for (let t = 0; t + LOOK_EVERY_MS <= lengthMs; t += LOOK_EVERY_MS) windows.push({ t0: t / 1000, t1: (t + LOOK_EVERY_MS) / 1000, embedding: v(512) });
	const vision = dump.rows.vision ?? {};
	const people = dump.rows.people ?? {};
	const detections = (kind: "face" | "appearance", rows: readonly Row[]) =>
		rows
			.filter((r) => typeof r.id === "string" && r.id)
			.map((r) => ({ id: detectionId(key, String(r.id)), file: key, model: String(r.model || PEOPLE_MODEL[kind]), t_ms: Math.round(Number(r.t_sec ?? 0) * 1000), v: v(PEOPLE_DIM[kind]) }));
	const persons = (kind: "face" | "appearance", rows: readonly Row[]) =>
		rows.map((c) => ({
			id: `${key}:p:${Number(c.cluster)}`,
			file: key,
			model: String(c.model || PEOPLE_MODEL[kind]),
			t_ms: Number(c.t_ms) || 0,
			cluster: Number(c.cluster),
			n: Number(c.n) || 0,
			v: v(PEOPLE_DIM[kind]),
		}));
	return {
		look: await lookRecords(provider, fileId, windows),
		faces: detections("face", (vision.faces ?? []) as unknown as Row[]),
		appearance: detections("appearance", (vision.appearance ?? []) as unknown as Row[]),
		"face-people": persons("face", (people.facePeople ?? []) as unknown as Row[]),
		"appearance-people": persons("appearance", (people.appearancePeople ?? []) as unknown as Row[]),
		speakers: (dump.opts.voicesWithVector ?? []).map((voice) => ({ id: speakerId(key, voice), file: key, model: dump.opts.speakersModel ?? "", speaker: voice, v: v(512) })),
	};
}

const vectorNamespaces = (ns: StoreNamespaces): VectorNamespaces => Object.fromEntries(VECTOR_SECTIONS.map((n) => [n, ns[n]])) as VectorNamespaces;

export interface ProofCall {
	path: string;
	ms: number;
	sent: number;
	written: number;
}

export interface ProofSummary {
	at: string;
	org: string;
	files: number;
	seconds: number;
	records: number;
	vectorRows: Record<VectorSectionName, number>;
	namespaces: { a: string; b: string };
	steps: Record<string, { ms: number; requests?: number; sent?: number; billedWritten?: number }>;
	bundle: { files: number; textGz: number; textRaw: number; vectorRowsGz: number; vectorF32: number; perHour: { textGz: number; vectors: number } };
	second: { unchanged: number; uploaded: number };
	rebuild: { written: number; vectorRows: number; withoutVector: number };
	verify: { ok: number; failed: number; aEqualsB: boolean };
	tamper: { missing: string[]; changed: string[]; caught: boolean };
	halfWritten: { refused: boolean; why: string };
	deleted: string[];
	ok: boolean;
}

/** Run the proof. Throws on the first step that fails; the trial namespaces are deleted either way. */
export async function runProof(opts: { files: number; dir: string; env: Env; log: (line: string) => void; stamp: string }): Promise<ProofSummary> {
	const { env, log } = opts;
	const check = await assertDevOrganization({ env });
	log(`organization: dev (${check.why})`);
	const calls: ProofCall[] = [];
	const fetchLogged: StoreFetch = async (url, init) => {
		const started = performance.now();
		const res = await fetch(url, init);
		const text = await res.clone().text();
		let billed = 0;
		try {
			billed = Number((JSON.parse(text) as { billing?: { billable_logical_bytes_written?: unknown } }).billing?.billable_logical_bytes_written) || 0;
		} catch {
			billed = 0;
		}
		calls.push({ path: new URL(url).pathname, ms: performance.now() - started, sent: typeof init.body === "string" ? Buffer.byteLength(init.body) : 0, written: billed });
		return res;
	};
	const io = { env, fetch: fetchLogged };
	const steps: ProofSummary["steps"] = {};
	const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		const from = calls.length;
		const started = performance.now();
		const out = await run();
		const mine = calls.slice(from);
		steps[name] = {
			ms: Math.round(performance.now() - started),
			requests: mine.length,
			sent: mine.reduce((s, c) => s + c.sent, 0),
			billedWritten: mine.reduce((s, c) => s + c.written, 0),
		};
		log(`${name}: ${steps[name].ms} ms, ${mine.length} store request(s)`);
		return out;
	};

	const A = trialNamespaces(`bproof-${opts.stamp}-a`);
	const B = trialNamespaces(`bproof-${opts.stamp}-b`);
	const storage = dirBundleStorage(join(opts.dir, "bundles"));
	const deleted: string[] = [];
	try {
		const dumps = await syntheticFiles(opts.files);
		const built = await buildRecords(dumps);
		const seconds = dumps.reduce((s, d) => s + (durationOf(d) ?? 0), 0);
		const records = built.reduce((s, b) => s + b.records.length, 0);
		const vectors = await Promise.all(dumps.map((d, i) => syntheticVectorRows(d, i + 1)));
		const vectorRows = Object.fromEntries(VECTOR_SECTIONS.map((n) => [n, vectors.reduce((s, v) => s + v[n].length, 0)])) as Record<VectorSectionName, number>;
		log(`${dumps.length} synthetic file(s), ${(seconds / 3600).toFixed(2)} h, ${records} records, vector rows ${JSON.stringify(vectorRows)}`);

		// 1. Trial namespaces A: the records and the vectors, as the app writes them.
		await step("write A", async () => {
			const store = turbopufferStore({ ...io, textNamespace: A.text, cardNamespace: A.card });
			for (const b of built) await store.putRecords(b.records);
			for (const v of vectors) {
				for (const name of VECTOR_SECTIONS) {
					if (v[name].length) await storeUpsert(A[name], v[name], { distance_metric: "cosine_distance", schema: VECTOR_SPECS[name].schema }, io);
				}
			}
		});

		// 2. What A holds.
		const snapshot = async (ns: StoreNamespaces) => {
			const out = [];
			for (const b of built) {
				const sourceKey = await storeFileKey(b.dump.address.provider, b.dump.address.fileId);
				const file = await recordFile(b.dump.canonical);
				const text = await heldTextDigests(ns.text, file.key, io);
				const vec: Partial<Record<VectorSectionName, Map<string, string>>> = {};
				for (const name of VECTOR_SECTIONS) vec[name] = await heldVectorDigests(name, ns[name], sourceKey, io);
				out.push({ canonical: b.dump.canonical, text, vec });
			}
			return out;
		};
		const heldA = await step("read A", () => snapshot(A));
		const heldRecords = heldA.reduce((s, f) => s + f.text.size, 0);
		if (heldRecords !== records) throw new Error(`A holds ${heldRecords} records of the ${records} written`);
		for (const name of VECTOR_SECTIONS) {
			const n = heldA.reduce((s, f) => s + (f.vec[name]?.size ?? 0), 0);
			if (n !== vectorRows[name]) throw new Error(`A holds ${n} ${name} rows of the ${vectorRows[name]} written`);
		}

		// 3. Bundles, to a local directory; then again, which uploads nothing.
		let bundleFiles = 0;
		await step("write bundles", async () => {
			for (const b of built) {
				const w = await writeFileBundle({ canonicalId: b.dump.canonical, source: b.dump.address }, b.records, { ...io, storage, namespaces: vectorNamespaces(A) });
				if (w.outcome !== "written") throw new Error(`the bundle of ${b.dump.canonical} was ${w.outcome}`);
				bundleFiles += w.uploaded.files;
			}
		});
		const second = { unchanged: 0, uploaded: 0 };
		await step("write bundles again", async () => {
			for (const b of built) {
				const w = await writeFileBundle({ canonicalId: b.dump.canonical, source: b.dump.address }, b.records, { ...io, storage, namespaces: vectorNamespaces(A) });
				if (w.outcome === "unchanged") second.unchanged += 1;
				second.uploaded += w.uploaded.files;
			}
		});
		const sizes = { textGz: 0, textRaw: 0, vectorRowsGz: 0, vectorF32: 0 };
		for (const id of await listBundleIds({ storage })) {
			const m = JSON.parse(new TextDecoder().decode((await storage.get(`${bundleFolder(id)}/${MANIFEST_NAME}`)) as Uint8Array)) as {
				sections: Record<string, { bytes: number; raw: number }>;
				vectors: { sections: Record<string, { rows: { bytes: number }; blocks: Array<{ bytes: number }> }> } | null;
			};
			for (const s of Object.values(m.sections)) {
				sizes.textGz += s.bytes;
				sizes.textRaw += s.raw;
			}
			for (const v of Object.values(m.vectors?.sections ?? {})) {
				sizes.vectorRowsGz += v.rows.bytes;
				sizes.vectorF32 += v.blocks.reduce((s, b) => s + b.bytes, 0);
			}
		}
		const hours = seconds / 3600;

		// 4. A goes: from here on the bundles are the only copy.
		await step("delete A", async () => {
			deleted.push(...(await deleteTrialNamespaces(A, io)));
		});
		const gone = await heldTextDigests(A.text, (await recordFile(built[0].dump.canonical)).key, io);
		if (gone.size) throw new Error(`A still answers with ${gone.size} records after its delete`);

		// 5. B from the bundles alone.
		const ids = await listBundleIds({ storage });
		if (ids.length !== built.length) throw new Error(`${ids.length} bundles for ${built.length} files`);
		const rebuild = { written: 0, vectorRows: 0, withoutVector: 0 };
		const bundles: ReadRecordsBundle[] = [];
		await step("rebuild B", async () => {
			for (const id of ids) {
				const bundle = await readFileBundle(id, { storage });
				if (!bundle) throw new Error(`no bundle for ${id}`);
				if (!bundle.current) throw new Error(`the bundle of ${id} is in older record shapes`);
				bundles.push(bundle);
				const r = await rebuildFile(bundle, B, io);
				rebuild.written += r.written;
				rebuild.vectorRows += Object.values(r.vectors).reduce((s, n) => s + (n ?? 0), 0);
				rebuild.withoutVector += r.withoutVector;
			}
		});

		// 6. B against the bundles, and B against A.
		let ok = 0;
		let failed = 0;
		await step("verify B", async () => {
			for (const bundle of bundles) {
				const v = await verifyFile(bundle, B, io);
				if (v.ok) ok += 1;
				else {
					failed += 1;
					log(`  ${v.canonicalId}: text ${JSON.stringify({ missing: v.text.missing.length, changed: v.text.changed.length, extra: v.text.extra.length })}`);
				}
			}
		});
		const heldB = await step("read B", () => snapshot(B));
		let aEqualsB = heldA.length === heldB.length;
		for (let i = 0; i < heldA.length && aEqualsB; i++) {
			if (!comparisonOk(compareDigests(heldA[i].text, heldB[i].text))) aEqualsB = false;
			for (const name of VECTOR_SECTIONS) {
				if (!comparisonOk(compareDigests(heldA[i].vec[name] ?? new Map(), heldB[i].vec[name] ?? new Map()))) aEqualsB = false;
			}
		}

		// 7. A changed record and a missing one in B are named; a bundle missing a section is refused.
		const first = bundles.find((b) => b.manifest.canonical === built[0].dump.canonical) ?? bundles[0];
		const segments = first.records.filter((r): r is SegmentRecord => r.kind === "segment");
		const [gone1, changed1] = [segments[0], segments[1]];
		const tamperStore = turbopufferStore({ ...io, textNamespace: B.text, cardNamespace: B.card });
		await tamperStore.deleteRecords(first.manifest.canonical, [gone1.id]);
		await tamperStore.putRecords([{ ...changed1, text: `${changed1.text} (changed)` } as SourceRecord]);
		const tampered = await verifyFile(first, B, io);
		const tamper = {
			missing: tampered.text.missing,
			changed: tampered.text.changed,
			caught: !tampered.ok && tampered.text.missing.join() === gone1.id && tampered.text.changed.join() === changed1.id && !tampered.text.extra.length,
		};
		log(`tamper: missing ${tamper.missing.join(", ")}; changed ${tamper.changed.join(", ")}; caught ${tamper.caught}`);
		const frames = first.manifest.sections.frames ?? first.manifest.sections.segments;
		const halfWritten = { refused: false, why: "" };
		if (frames) {
			await storage.remove([`${bundleFolder(first.manifest.canonical)}/${frames.path}`]);
			try {
				await readFileBundle(first.manifest.canonical, { storage });
			} catch (e) {
				halfWritten.refused = e instanceof BundleError;
				halfWritten.why = e instanceof Error ? e.message : String(e);
			}
		}
		log(`half-written bundle refused: ${halfWritten.refused} (${halfWritten.why})`);

		const summary: ProofSummary = {
			at: new Date().toISOString(),
			org: check.org,
			files: built.length,
			seconds,
			records,
			vectorRows,
			namespaces: { a: A.text.replace(/-text$/, ""), b: B.text.replace(/-text$/, "") },
			steps,
			bundle: {
				files: bundleFiles,
				...sizes,
				perHour: { textGz: Math.round(sizes.textGz / hours), vectors: Math.round((sizes.vectorRowsGz + sizes.vectorF32) / hours) },
			},
			second,
			rebuild,
			verify: { ok, failed, aEqualsB },
			tamper,
			halfWritten,
			deleted,
			ok: false,
		};
		summary.ok = failed === 0 && aEqualsB && second.uploaded === 0 && second.unchanged === built.length && tamper.caught && halfWritten.refused;
		return summary;
	} finally {
		for (const ns of [A, B]) {
			try {
				deleted.push(...(await deleteTrialNamespaces(ns, io)));
			} catch (e) {
				log(`could not delete ${ns.text.replace(/-text$/, "")}-*: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}
}
