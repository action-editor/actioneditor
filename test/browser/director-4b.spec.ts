import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, servePublicAssets, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The Director on Qwen3.5-4B, in a real tab.
 *
 * The Node suite checks the schemas, the parsers, and the regex router on
 * recorded strings. It cannot say whether the 4B actually fills an outline
 * schema, picks the right intent for a message no regex reads, or turns "move
 * the stat slide to the front" into a reorder op. Only a real model run can,
 * so this spec loads the GGUF the catalog points at, runs every fixture in
 * `fixtures/director-requests.json`, and reports accuracy and wall-clock.
 *
 * It downloads ~2.7 GB on first run, so it is gated behind `DIRECTOR_EVAL=1`
 * and never runs on CI. Point `DIRECTOR_MODEL_FILE` at a local copy of the
 * GGUF to serve it from disk instead of Hugging Face. Set `DIRECTOR_CPU=1` to
 * measure the CPU profile on a GPU machine.
 *
 *   DIRECTOR_EVAL=1 pnpm test:gpu
 */

const FIXTURES = path.join(import.meta.dirname, "fixtures", "director-requests.json");
const MODEL_ID = process.env.DIRECTOR_MODEL_ID ?? "qwen3.5-4b";
const enabled = process.env.DIRECTOR_EVAL === "1";

interface Fixture {
	id: string;
	request: string;
	files?: Array<{ provider: string; fileId: string; name: string }>;
	texts?: Array<{ title: string; text: string; url?: string }>;
	patchOver?: Array<Record<string, unknown>>;
	expect: {
		intent: string;
		lengthSeconds?: number;
		wantsVoice?: boolean;
		asksLength?: boolean;
		lengthAnswer?: string;
		minShots?: number;
		maxShots?: number;
		formatsAllowed?: string[];
		patchOps?: string[];
	};
}

const fixtures = (JSON.parse(readFileSync(FIXTURES, "utf8")) as { requests: Fixture[] }).requests;

let bundle: SpecBundle;
const scoreboard: Array<{ id: string; step: string; ok: boolean; ms: number; note?: string }> = [];

test.describe.configure({ mode: "serial" });

test.describe("Director on Qwen3.5-4B", () => {
	test.skip(!enabled, "set DIRECTOR_EVAL=1 to run the model evals");
	test.setTimeout(600_000);

	test.beforeAll(async () => {
		const result = await build({
			entryPoints: [path.join(import.meta.dirname, "director-4b-entry.ts")],
			bundle: true,
			write: false,
			format: "iife",
			platform: "browser",
			target: "chrome120",
			...specBundleOutput("director-4b"),
			...specResolve(),
			define: { "process.env.NODE_ENV": '"test"' },
		});
		bundle = specBundle(result.outputFiles);
	});

	test.afterAll(() => {
		if (scoreboard.length === 0) return;
		const steps = new Map<string, { ok: number; total: number; ms: number[] }>();
		for (const row of scoreboard) {
			const s = steps.get(row.step) ?? { ok: 0, total: 0, ms: [] };
			s.total++;
			if (row.ok) s.ok++;
			s.ms.push(row.ms);
			steps.set(row.step, s);
		}
		const lines = [...steps].map(([step, s]) => {
			const sorted = [...s.ms].sort((a, b) => a - b);
			const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
			return `${step.padEnd(10)} ${s.ok}/${s.total} ok  median ${median} ms`;
		});
		console.log(`\nDirector eval (${MODEL_ID})\n${lines.join("\n")}\n`);
		for (const row of scoreboard.filter((r) => !r.ok)) {
			console.log(`  miss ${row.id} ${row.step}: ${row.note ?? ""}`);
		}
	});

	test.beforeEach(async ({ page }) => {
		await gotoHarness(page);
		await servePublicAssets(page, "/wllama");
		const local = process.env.DIRECTOR_MODEL_FILE;
		if (local) {
			// Serve the GGUF from disk. wllama fetches it in its worker, which
			// Chromium routes through the page's interception.
			const body = readFileSync(local);
			await page.route(/huggingface\.co\/.*\.gguf/, (route) =>
				route.fulfill({ status: 200, contentType: "application/octet-stream", body }),
			);
		}
		await addSpecBundle(page, bundle);
		await expect.poll(() => page.evaluate(() => typeof window.__director?.loadModel)).toBe("function");
	});

	test("router reads every fixture the regexes cover", async ({ page }) => {
		const out = await page.evaluate(
			(rows) =>
				rows.map((f) => ({
					id: f.id,
					got: window.__director.detectIntentHeuristic(f.request, {
						hasFiles: (f.files?.length ?? 0) > 0,
						hasTextSources: (f.texts?.length ?? 0) > 0,
					}),
				})),
			fixtures,
		);
		for (const row of out) {
			const f = fixtures.find((x) => x.id === row.id)!;
			if (!row.got) continue; // the model's job; measured below
			expect(row.got.intent, f.id).toBe(f.expect.intent);
			if (f.expect.lengthSeconds && f.expect.intent === "slideshow") {
				expect(row.got.lengthSeconds, f.id).toBe(f.expect.lengthSeconds);
			}
		}
	});

	test("loads the model, then classifies, writes, and patches", async ({ page }) => {
		const model = await page.evaluate(
			async (id) => window.__director.loadModel(id),
			MODEL_ID,
		);
		console.log(`loaded ${model.modelId} on ${model.tier} in ${model.loadMs} ms${model.notice ? ` (${model.notice})` : ""}`);
		const profile: "cpu4b" | "gpu4b" =
			process.env.DIRECTOR_CPU === "1" || model.tier === "cpu" ? "cpu4b" : "gpu4b";

		for (const f of fixtures) {
			// Intent: regex first, model when no regex reads it.
			const started = Date.now();
			const got = await page.evaluate(
				async (fx) =>
					window.__director.intent(fx.request, {
						hasFiles: (fx.files?.length ?? 0) > 0,
						hasTextSources: (fx.texts?.length ?? 0) > 0,
					}),
				f,
			);
			scoreboard.push({
				id: f.id,
				step: "intent",
				ok: got.intent === f.expect.intent,
				ms: Date.now() - started,
				note: `expected ${f.expect.intent}, got ${got.intent}`,
			});

			if (f.expect.intent === "slideshow") {
				const said = await page.evaluate((r) => window.__director.deckTargetSeconds(r), f.request);
				if (f.expect.asksLength) {
					scoreboard.push({ id: f.id, step: "length", ok: said == null, ms: 0, note: `asked for a length: ${said == null}` });
				}
				const target =
					said ??
					(await page.evaluate((a) => window.__director.deckLengthFromAnswer(a), f.expect.lengthAnswer ?? "60 seconds"));
				if (f.expect.lengthSeconds) {
					scoreboard.push({ id: f.id, step: "length", ok: target === f.expect.lengthSeconds, ms: 0, note: `target ${target}` });
				}
				const t0 = Date.now();
				let note = "";
				let ok = false;
				try {
					const written = await page.evaluate(
						async (args) => window.__director.write(args),
						{ request: f.request, targetSeconds: target, texts: f.texts, profile },
					);
					const count = written.deck.slides.length;
					const formats = written.deck.slides.map((s) => s.format);
					const inBudget =
						count >= (f.expect.minShots ?? 1) && count <= (f.expect.maxShots ?? 14);
					const allowed =
						!f.expect.formatsAllowed || formats.every((x) => f.expect.formatsAllowed!.includes(x));
					ok = inBudget && allowed;
					note = `${count} slides [${formats.join(", ")}] in ${written.calls} calls`;
				} catch (err) {
					note = err instanceof Error ? err.message : String(err);
				}
				scoreboard.push({ id: f.id, step: "write", ok, ms: Date.now() - t0, note });
			}

			if (f.patchOver && f.expect.patchOps) {
				const t0 = Date.now();
				let ok = false;
				let note = "";
				try {
					const out = await page.evaluate(
						async (args) => window.__director.patch(args.slides as never, args.request),
						{ slides: f.patchOver, request: f.request },
					);
					const ops = out.patch.ops.map((o) => o.op);
					ok = f.expect.patchOps.every((op) => ops.includes(op as never));
					note = `ops ${ops.join(", ")}; first slide now ${out.applied[0]?.format}`;
				} catch (err) {
					note = err instanceof Error ? err.message : String(err);
				}
				scoreboard.push({ id: f.id, step: "patch", ok, ms: Date.now() - t0, note });
			}
		}

		const intents = scoreboard.filter((r) => r.step === "intent");
		const accuracy = intents.filter((r) => r.ok).length / Math.max(1, intents.length);
		// The 4B must read at least nine of ten fixtures; the regexes alone read most.
		expect(accuracy, "intent accuracy").toBeGreaterThanOrEqual(0.9);
		const writes = scoreboard.filter((r) => r.step === "write");
		expect(writes.filter((r) => r.ok).length, "schema-valid storyboards in budget").toBeGreaterThanOrEqual(
			Math.ceil(writes.length * 0.66),
		);
	});

	test("the harness origin is secure so WebGPU is reachable", async ({ page }) => {
		expect(page.url().startsWith(HARNESS_ORIGIN)).toBe(true);
		const gpu = await page.evaluate(() => ({ gpu: "gpu" in navigator, wasm: window.__director.gpuWasm() }));
		console.log(`navigator.gpu ${gpu.gpu}, JSPI+Memory64 ${gpu.wasm}`);
	});
});
