import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { onnxCardWanted, openOrtSession, ortBackends, pickOrtProvider, releaseCardSessions } from "../workers/ai-image-video/src/ort-session.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

type Providers = Array<string | { name: string }>;

function fakeOrt(opts: { refuseCard?: boolean; cardRunFails?: number } = {}) {
	const created: string[] = [];
	const released: string[] = [];
	let cardFails = opts.cardRunFails ?? 0;
	return {
		created,
		released,
		InferenceSession: {
			create: async (_path: string, o: { executionProviders: Providers }) => {
				const first = o.executionProviders[0];
				const where = typeof first === "string" ? first : first.name;
				if (where === "cuda" && opts.refuseCard) throw new Error("no provider");
				created.push(where);
				return {
					inputNames: ["x"],
					outputNames: ["y"],
					inputMetadata: {},
					run: async () => {
						if (where === "cuda" && cardFails > 0) {
							cardFails -= 1;
							throw new Error("Failed to allocate memory");
						}
						return { y: where };
					},
					release: async () => {
						released.push(where);
					},
				};
			},
		},
	};
}

const open = (label: string, ort: object, free: number | null, wantCard = true) =>
	openOrtSession("/m.onnx", { label, wantCard, needMiB: 1000, ort, freeMiB: () => free });

test("the card needs asking for, a card and enough free VRAM", () => {
	assert.equal(pickOrtProvider({ wantCard: true, freeMiB: 1000, needMiB: 1000 }), "cuda");
	assert.equal(pickOrtProvider({ wantCard: true, freeMiB: 999, needMiB: 1000 }), "cpu");
	assert.equal(pickOrtProvider({ wantCard: true, freeMiB: null, needMiB: 1000 }), "cpu", "no card");
	assert.equal(pickOrtProvider({ wantCard: false, freeMiB: 9000, needMiB: 1000 }), "cpu");
	assert.equal(onnxCardWanted({ VISION_ONNX_CUDA: "1" } as unknown as NodeJS.ProcessEnv), true);
	assert.equal(onnxCardWanted({} as NodeJS.ProcessEnv), false, "a Comfy box keeps its card for generation");
});

test("the status says where a session really runs: never the card without one", async () => {
	const ort = fakeOrt();
	const none = await open("none", ort, null);
	assert.equal(ortBackends().none, "cpu");
	assert.deepEqual(ort.created, ["cpu"]);
	await none.release();
	assert.equal(ortBackends().none, undefined);
	const refused = await open("refused", fakeOrt({ refuseCard: true }), 9000);
	assert.equal(ortBackends().refused, "cpu", "a provider that will not load");
	assert.match(String(ortBackends().error), /no provider/);
	await refused.release();
});

test("a run that fails on the card runs again on the CPU and stays there until the pass ends", async () => {
	const ort = fakeOrt({ cardRunFails: 1 });
	const s = await open("oom", ort, 9000);
	assert.deepEqual(await s.run({}), { y: "cpu" });
	assert.equal(ortBackends().oom, "cpu");
	assert.match(String(ortBackends().error), /allocate/);
	assert.deepEqual(await s.run({}), { y: "cpu" });
	assert.deepEqual(ort.created, ["cuda", "cpu"]);
	assert.deepEqual(ort.released, ["cuda"]);
	await releaseCardSessions();
	assert.deepEqual(await s.run({}), { y: "cuda" }, "the next pass tries the card again");
	await s.release();
});

test("after a pass the arena goes back and the names stay readable; a CPU-only session stays open", async () => {
	const ort = fakeOrt();
	const card = await open("card", ort, 9000);
	const cpu = await open("cpuonly", ort, 9000, false);
	await releaseCardSessions();
	assert.deepEqual(ort.released, ["cuda"]);
	assert.deepEqual(card.inputNames, ["x"]);
	assert.equal(ortBackends().card, undefined);
	assert.equal(ortBackends().cpuonly, "cpu");
	assert.deepEqual(await card.run({}), { y: "cuda" });
	await card.release();
	await cpu.release();
});

test("index, OCR and CLIP open through the helper, and the vision server turns it on and releases it", () => {
	for (const file of ["vision-index.mjs", "text-ocr.mjs", "segment-embed.mjs"]) {
		const src = read(`workers/ai-image-video/src/${file}`);
		assert.match(src, /openOrtSession\(/, file);
		assert.doesNotMatch(src, /InferenceSession\.create/, file);
	}
	assert.match(read("workers/vision/src/boot.mjs"), /VISION_ONNX_CUDA \|\|= "1"/);
	const server = read("workers/vision/src/server.mjs");
	assert.match(server, /finally \{[\s\S]{0,120}releaseCardSessions\(\)/);
	assert.match(server, /onnx: ortBackends\(\)/);
});
