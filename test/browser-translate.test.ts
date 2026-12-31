/**
 * Phase 2.3 of the browser AI plan: translation in the user's tab.
 *
 * The pair table and the chunker are pure (lib/browser-ai/translate-models.ts);
 * the wiring (family, handler, work class, model demand, the server tool's tab
 * path) is checked at source level because those modules touch the browser.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	isTranslateLang,
	joinTranslated,
	M2M_VARIANT,
	planForVariant,
	planTranslation,
	splitForTranslation,
	TRANSLATE_LANGS,
	translationRoute,
} from "../lib/browser-ai/translate-models";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("every Kokoro language pairs with English through one of the two model kinds", () => {
	for (const lang of TRANSLATE_LANGS) {
		if (lang === "en") continue;
		const out = planTranslation("en", lang);
		const back = planTranslation(lang, "en");
		assert.ok(out, `en → ${lang}`);
		assert.ok(back, `${lang} → en`);
		assert.match(out.model, /^Xenova\//);
		assert.match(back.model, /^Xenova\//);
	}
});

test("opus-mt carries the pairs Xenova published; M2M100 takes the rest", () => {
	assert.deepEqual(planTranslation("en", "es"), { variant: "opus-mt-en-es", model: "Xenova/opus-mt-en-es", kind: "opus-mt" });
	assert.equal(planTranslation("ja", "en")?.kind, "opus-mt");
	// The only opus-mt en→ja is bible-trained, so Japanese output goes through M2M100.
	const enJa = planTranslation("en", "ja");
	assert.equal(enJa?.kind, "m2m100");
	assert.equal(enJa?.variant, M2M_VARIANT);
	assert.equal(enJa?.model, "Xenova/m2m100_418M", "MIT; NLLB-200 is CC-BY-NC");
	assert.equal(enJa?.srcLang, "en");
	assert.equal(enJa?.tgtLang, "ja");
	// Two non-English languages opus-mt does not pair.
	assert.equal(planTranslation("hi", "zh")?.kind, "m2m100");
	assert.equal(planTranslation("es", "it")?.kind, "opus-mt");
});

test("English to Portuguese and Hindi, and Hindi and Chinese to English, use M2M100 (measured better)", () => {
	for (const [src, tgt] of [["en", "pt"], ["en", "hi"], ["hi", "en"], ["zh", "en"]]) {
		const plan = planTranslation(src, tgt);
		assert.equal(plan?.kind, "m2m100", `${src} → ${tgt}`);
		assert.equal(plan?.srcLang, src);
		assert.equal(plan?.tgtLang, tgt);
	}
	const ptEn = planTranslation("pt", "en");
	assert.equal(ptEn?.variant, "opus-mt-ROMANCE-en");
	assert.equal(ptEn?.prefix, undefined);
});

test("some pairs go through English, every step a direct pair", () => {
	assert.deepEqual(translationRoute("ja", "es"), [
		{ source: "ja", target: "en" },
		{ source: "en", target: "es" },
	]);
	assert.deepEqual(translationRoute("es", "fr"), [
		{ source: "es", target: "en" },
		{ source: "en", target: "fr" },
	]);
	assert.deepEqual(translationRoute("es", "it"), [{ source: "es", target: "it" }]);
	assert.deepEqual(translationRoute("hi", "zh"), [{ source: "hi", target: "zh" }]);
	assert.equal(translationRoute("en", "en"), null);
	for (const a of TRANSLATE_LANGS) {
		for (const b of TRANSLATE_LANGS) {
			for (const leg of translationRoute(a, b) ?? []) assert.ok(planTranslation(leg.source, leg.target), `${a} → ${b}: ${leg.source} → ${leg.target}`);
		}
	}
});

test("no plan for a language Kokoro does not speak or for the same language twice", () => {
	assert.equal(planTranslation("en", "de"), null);
	assert.equal(planTranslation("en", "en"), null);
	assert.equal(planTranslation("", "es"), null);
	assert.equal(isTranslateLang("pt"), true);
	assert.equal(isTranslateLang("ko"), false);
});

test("a ledger variant maps back to its model, with M2M100 codes from the pair", () => {
	assert.equal(planForVariant("opus-mt-fr-en").model, "Xenova/opus-mt-fr-en");
	assert.equal(planForVariant("opus-mt-en-ROMANCE").prefix, ">>pt<< ");
	const many = planForVariant(M2M_VARIANT, "zh", "fr");
	assert.equal(many.kind, "m2m100");
	assert.equal(many.srcLang, "zh");
	assert.equal(many.tgtLang, "fr");
	assert.equal(planForVariant(M2M_VARIANT).srcLang, undefined);
});

test("the size table knows both kinds by prefix", () => {
	const sizes = read("lib/browser-ai/model-sizes.ts");
	assert.match(sizes, /"opus-mt":/);
	assert.match(sizes, /m2m100:/);
	assert.doesNotMatch(sizes, /nllb/);
	assert.match(sizes, /translate: \["translate"\]/);
});

test("the chunker keeps paragraphs and sentences and never exceeds the limit", () => {
	const text = "First sentence. Second one!\n\nA new paragraph? Yes.";
	const chunks = splitForTranslation(text, 40);
	assert.deepEqual(
		chunks.map((c) => c.text),
		["First sentence.", "Second one!", "A new paragraph?", "Yes."],
	);
	assert.deepEqual(
		chunks.map((c) => c.gap),
		[" ", "\n\n", " ", ""],
	);
	assert.equal(joinTranslated(chunks, ["Primera.", "Segunda!", "Nuevo?", "Sí."]), "Primera. Segunda!\n\nNuevo? Sí.");
});

test("a long run of sentences is split by size and a huge sentence is cut at spaces", () => {
	const sentence = "This is a sentence of some length that we repeat. ";
	const chunks = splitForTranslation(sentence.repeat(20), 120);
	assert.ok(chunks.length > 1);
	for (const c of chunks) assert.ok(c.text.length <= 120, `${c.text.length} > 120`);
	assert.equal(joinTranslated(chunks, chunks.map((c) => c.text)).replace(/\s+/g, " "), sentence.repeat(20).trim().replace(/\s+/g, " "));

	const words = Array.from({ length: 80 }, (_, i) => `w${i}`).join(" ");
	const cut = splitForTranslation(words, 50);
	assert.ok(cut.length >= 6);
	for (const c of cut) assert.ok(c.text.length <= 50);
	assert.equal(joinTranslated(cut, cut.map((c) => c.text)), words);
});

test("one sentence goes to the model at a time: opus-mt dropped a short first sentence sent with the next", () => {
	assert.deepEqual(
		splitForTranslation("Bienvenidos. Hoy hacemos un video corto juntos.").map((c) => c.text),
		["Bienvenidos.", "Hoy hacemos un video corto juntos."],
	);
	// A stop inside a number, an address or after an abbreviation does not end a sentence.
	assert.deepEqual(
		splitForTranslation("Mr. Smith paid $3.50 at actioneditor.com today. Really?! Ver p. ej. la foto.").map((c) => c.text),
		["Mr. Smith paid $3.50 at actioneditor.com today.", "Really?!", "Ver p. ej. la foto."],
	);
	const text = "Line one\nLine two. Él dijo: «Hola.» Luego se fue.";
	const chunks = splitForTranslation(text);
	assert.equal(joinTranslated(chunks, chunks.map((c) => c.text)), text, "the script keeps its shape");
	// Into Chinese or Japanese the space between English sentences goes.
	const two = splitForTranslation("Welcome to Content Rewards. Today we make a short video together.");
	assert.equal(joinTranslated(two, ["コンテンツ賞へようこそ。", "今日は、短い動画を一緒に作ります。"]), "コンテンツ賞へようこそ。今日は、短い動画を一緒に作ります。");
	assert.equal(joinTranslated(two, ["欢迎收看内容奖励", "今天我们一起拍一个短片"]), "欢迎收看内容奖励今天我们一起拍一个短片");
	assert.equal(joinTranslated(two, ["Bienvenido.", "Hoy hacemos un video."]), "Bienvenido. Hoy hacemos un video.");
	// Out of Japanese or Chinese, whose sentences have no space between them, a space comes back.
	const ja = splitForTranslation("こんにちは。今日はいい天気ですね。");
	assert.equal(joinTranslated(ja, ["Bonjour.", "Il fait beau aujourd'hui."]), "Bonjour. Il fait beau aujourd'hui.");
	assert.equal(joinTranslated(ja, ["你好。", "今天天气很好。"]), "你好。今天天气很好。");
});

test("CJK full stops end a sentence and empty text yields no chunks", () => {
	const chunks = splitForTranslation("第一句。第二句！第三句？", 6);
	assert.deepEqual(
		chunks.map((c) => c.text),
		["第一句。", "第二句！", "第三句？"],
	);
	assert.deepEqual(splitForTranslation("   \n\n "), []);
});

test("the translate family is registered and counted by the manager", () => {
	const index = read("lib/browser-ai/families/index.ts");
	assert.match(index, /import\("\.\/translate"\)/);
	assert.match(index, /registerFamily\(translateFamily\)/);
	const family = read("lib/browser-ai/families/translate.ts");
	assert.match(family, /family: "translate"/);
	assert.match(family, /singleVariant: true/);
	assert.match(family, /browser-translate\/client/);
	const client = read("packages/actioneditor-editor/services/browser-translate/client.ts");
	assert.match(client, /acquire\("translate"/, "the handler holds a lease on the family while it runs");
	assert.match(client, /lease\.release\(\)/);
	assert.match(client, /__ecTranslateLoaded = translateLoadedVariant/);
});

test("the worker loads the vendored transformers bundle and follows the realm's thread count", () => {
	const worker = read("packages/actioneditor-editor/services/browser-translate/translate.worker.ts");
	assert.match(worker, /\/lib\/transformers\/transformers\.min\.js/);
	assert.match(worker, /webpackIgnore: true/);
	assert.match(worker, /pipeline\("translation"/);
	assert.match(worker, /dtype: "q8"/);
	assert.match(worker, /crossOriginIsolated/);
	assert.match(worker, /wasmPaths = `\$\{ORIGIN\}\/lib\/transformers\/`/);
});

test("the tab handler, work class and model demand are wired for translate", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /\n\ttranslate: translateInBrowser,/);
	assert.match(handlers, /import\("\.\/browser-translate\/client"\)/);
	const gate = read("lib/browser-ai/work-gate.ts");
	assert.match(gate, /const LLM_TOOLS = new Set\(\[\n\t"translate",/);
	const routing = read("lib/mcp/device-capability-routing.ts");
	assert.match(routing, /LOCAL_MODEL_TOOLS = new Set\(\[[^\]]*"translate",/s);
});

test("the server translate tool tries the tab for a short script and Argos for a long one", () => {
	const tool = read("lib/mcp/tools/ai-models.ts");
	assert.match(tool, /TAB_TRANSLATE_MAX_CHARS = 2000/);
	assert.match(tool, /tabCanRunTool\(userId, "translate"\)/);
	assert.match(tool, /tool: "translate",\n\s*args: \{ text, source, target, preferContainer: false \}/);
	assert.match(tool, /translateOnFleet\(\{ text, source, target, userId \}\)/);
	// The order comes from lib/mcp/where-work-runs.ts (test/where-work-runs.test.ts
	// pins it): short scripts tab first, long ones box first, the preference overrides.
	assert.match(tool, /translateOrder\(\{ preference, tabOk, textLength: text\.length, maxTabChars: TAB_TRANSLATE_MAX_CHARS \}\)/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /export async function tabCanRunTool\(userId: string, tool: string\)/);
	assert.match(relay, /caps\.headless !== true && caps\.isMobile !== true && deviceCanHandle\(toolDemand\(tool\), caps, tool\)/);
});

test("the box copy routes, splits and joins exactly as the tab does", async () => {
	const box = await import("../workers/ai-image-video/src/translate-plan.mjs");
	assert.deepEqual(box.TRANSLATE_LANGS, [...TRANSLATE_LANGS]);
	assert.equal(box.M2M_VARIANT, M2M_VARIANT);
	for (const source of [...TRANSLATE_LANGS, "de", ""]) {
		for (const target of [...TRANSLATE_LANGS, "de"]) {
			assert.deepEqual(box.translationRoute(source, target), translationRoute(source, target), `${source}->${target}`);
			assert.deepEqual(box.planTranslation(source, target), planTranslation(source, target), `${source}->${target}`);
		}
	}
	const scripts = [
		"Welcome, Mr. Smith. Today we make a short video together!\nIt costs 3.50 dollars at actioneditor.com.",
		"今天我们一起做一个短视频。明天见！",
		"Bonjour. J. Dupont est là… Vraiment ? Oui.\n\n\nNouvelle ligne",
		`${"word ".repeat(120)}end.`,
		"",
		"  \n ",
		"«Hola», dijo. (Adiós.) Fin",
	];
	for (const text of scripts) {
		const chunks = splitForTranslation(text);
		assert.deepEqual(box.splitForTranslation(text), chunks, JSON.stringify(text.slice(0, 30)));
		const translated = chunks.map((c, i) => (i % 2 ? `訳${i}。` : `T${i}.`));
		assert.equal(box.joinTranslated(chunks, translated), joinTranslated(chunks, translated));
	}
	// Every model a pair can use, for the machine that keeps them on disk.
	const models = box.translateModels();
	assert.equal(models.length, 14);
	assert.ok(models.includes("Xenova/m2m100_418M"));
	assert.ok(models.every((m: string) => m.startsWith("Xenova/opus-mt-") || m === "Xenova/m2m100_418M"));
});

test("the panel translates with the tab's models on the machine, not Argos", () => {
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /import \{ translateText \} from "\.\.\/ai-image-video\/src\/translate-local\.mjs";/);
	assert.match(panel, /const translated = String\(\(await translateText\(\{ text, source, target \}\)\) \|\| ""\)\.trim\(\);/);
	assert.doesNotMatch(panel, /translate-script\.py/);
	const local = read("workers/ai-image-video/src/translate-local.mjs");
	// The tab's pipeline settings: q8 weights, src/tgt codes for M2M100, the >>pt<< prefix, 512 new tokens.
	assert.match(local, /pipeline\("translation", model, \{ dtype: "q8", device: "cpu" \}\)/);
	assert.match(local, /const opts = \{ max_new_tokens: 512 \};/);
	assert.match(local, /translator\(`\$\{plan\.prefix \?\? ""\}\$\{chunk\.text\}`, opts\)/);
	// The same transformers.js the tab runs.
	const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
	const version = pkg.dependencies?.["@huggingface/transformers"] ?? pkg.devDependencies?.["@huggingface/transformers"] ?? "";
	assert.match(version, /^\d+\.\d+\.\d+$/);
	assert.match(local, new RegExp(`TRANSFORMERS_VERSION = "${version.replace(/\./g, "\\.")}"`));
	assert.ok(read("workers/ai-image-video/scripts/install-translate.sh").includes(`VERSION="${version}"`));
	assert.ok(read("workers/gpu-panel/bootstrap-gpu.sh").includes(`@huggingface/transformers@${version}`));
	// No image installs Argos any more.
	assert.doesNotMatch(read("workers/ai-image-video/scripts/install-comfy.sh"), /bash "\$HERE\/install-argos\.sh"/);
	assert.doesNotMatch(read("workers/vision/Dockerfile"), /install-argos|ARGOS_/);
	assert.doesNotMatch(read("workers/browser-editor/Dockerfile"), /ARGOS_/);
	assert.match(read("workers/vision/Dockerfile"), /RUN bash scripts\/install-translate\.sh/);
});

test("a box answers /control/translate with the tab's models, and an older image with Argos", async () => {
	const { translateOnBox, translateRequest } = await import("../workers/ai-image-video/src/translate-box.mjs");
	assert.equal(translateRequest({ text: "Hi", source: "en" }), null);
	assert.deepEqual(translateRequest({ text: "Hi", source: "en", target: "es" }), { text: "Hi", source: "en", target: "es" });
	assert.equal(translateRequest({ text: "x".repeat(9000), source: "en", target: "es" })?.text.length, 8000);
	const input = { text: "Good morning.", source: "en", target: "es" };
	// transformers.js and the models are there: they translate, Argos is not run.
	let spawned = false;
	const fresh = await translateOnBox(input, {
		legacyScript: "/app/scripts/translate-script.py",
		ready: () => true,
		translate: async () => " Buenos días. ",
		spawnImpl: (() => {
			spawned = true;
		}) as never,
	});
	assert.deepEqual(fresh, { text: "Buenos días.", engine: "transformers" });
	assert.equal(spawned, false);
	// An image from before them: its Argos script answers.
	const { EventEmitter } = await import("node:events");
	const older = await translateOnBox(input, {
		legacyScript: "/app/scripts/translate-script.py",
		ready: () => false,
		exists: (p: string) => p === "/app/scripts/translate-script.py",
		spawnImpl: ((cmd: string, args: string[]) => {
			assert.equal(cmd, "python3");
			assert.deepEqual(args, ["/app/scripts/translate-script.py"]);
			const child = Object.assign(new EventEmitter(), {
				stdout: new EventEmitter(),
				stderr: new EventEmitter(),
				kill: () => {},
				stdin: {
					end: (body: string) => {
						assert.deepEqual(JSON.parse(body), input);
						queueMicrotask(() => {
							child.stdout.emit("data", "Buenos días.\n");
							child.emit("exit", 0);
						});
					},
				},
			});
			return child;
		}) as never,
	});
	assert.deepEqual(older, { text: "Buenos días.", engine: "argos" });
	// Neither: the app tries the next box with this line.
	await assert.rejects(translateOnBox(input, { ready: () => false, exists: () => false }), /cannot translate yet/);
	// The routes use it, and the vision server no longer parses the script's text as JSON.
	assert.match(read("workers/ai-image-video/src/rest.mjs"), /translateOnBox\(input, \{ legacyScript: join\(process\.cwd\(\), "scripts", "translate-script\.py"\) \}\)/);
	const vision = read("workers/vision/src/server.mjs");
	assert.match(vision, /translateOnBox\(input, \{ legacyScript: join\(WORKER_ROOT, "scripts", "translate-script\.py"\) \}\)/);
	assert.doesNotMatch(vision, /translate produced no JSON/);
});

test("a HighLevel workflow's translation is one job of a machine: every language once, in its order, or none", async () => {
	const { runTranslateJob, TRANSLATE_JOB_TOOL } = await import("../workers/ai-image-video/src/translate-box.mjs");
	const { machineTranslateArgs, TRANSLATE_LANGUAGES_ARG, TRANSLATE_TOOL } = await import("../lib/fleet/machine-translate");
	assert.equal(TRANSLATE_JOB_TOOL, TRANSLATE_TOOL);
	// As the site hands over what the step queued.
	const args = machineTranslateArgs({ text: "Good morning. Sit down.", source: "en", target: "es", [TRANSLATE_LANGUAGES_ARG]: ["es", "fr", "es"] });
	assert.deepEqual(args, { text: "Good morning. Sit down.", source: "en", languages: ["es", "fr", "es"] });
	const asked: unknown[] = [];
	const said: unknown[] = [];
	const exists = () => true;
	const out = await runTranslateJob(args, {
		exists,
		translate: async (input: { target: string }, _env: unknown, before?: (part: number) => unknown) => (before?.(0.5), asked.push(input), ` in ${input.target}\n`),
		before: (at) => said.push(at),
	});
	assert.deepEqual(out, { results: [{ language: "es", text: "in es" }, { language: "fr", text: "in fr" }] });
	assert.deepEqual(asked, ["es", "fr"].map((target) => ({ text: "Good morning. Sit down.", source: "en", target })));
	assert.deepEqual(said, [0, 1].flatMap((done) => [0, 0.5].map((part) => ({ done, total: 2, part }))), "before each language, and as far as it has come");
	const half = async ({ target }: { target: string }) => {
		if (target === "fr") throw new Error("Translation came back empty.");
		return "Hola";
	};
	await assert.rejects(runTranslateJob(args, { exists, translate: half }), /came back empty/);
	await assert.rejects(runTranslateJob({ text: "Hi", source: "en" }), /names no language/);
	for (const missing of [{ text: " " }, { source: "" }]) await assert.rejects(runTranslateJob({ ...args, ...missing }, { exists, translate: half }), /missing its text or a language/);
});

test("a machine that was started for a translation waits for its program, and fetches the models that translation needs itself", async () => {
	const { runTranslateJob } = await import("../workers/ai-image-video/src/translate-box.mjs");
	const env = { EC_TRANSFORMERS_DIR: "/js", EC_TRANSLATE_MODELS: "/m", EC_TRANSLATE_OFFLINE: "1" };
	const job = { text: "Good morning.", source: "es", languages: ["en", "fr"] };
	const wait = { forMs: 60, everyMs: 1 };
	const packageFile = "/js/node_modules/@huggingface/transformers/package.json";
	const disk = new Set([packageFile]);
	const exists = (p: string) => disk.has(p);
	const weights = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/encoder_model_quantized.onnx", "onnx/decoder_model_merged_quantized.onnx"];
	const holds = (model: string, files = weights) => {
		for (const file of files) disk.add(`/m/Xenova/${model}/${file}`);
	};
	const offline: Array<[string, string | undefined]> = [];
	const translate = async (input: { target: string }, at: Record<string, string | undefined>) => {
		offline.push([input.target, at.EC_TRANSLATE_OFFLINE]);
		return "text";
	};

	// npm lists what it installed when all of it is there: half an install is not one.
	let waited = 0;
	const settingUp = () => {
		if (++waited === 3) disk.add("/js/node_modules/.package-lock.json");
	};
	assert.equal((await runTranslateJob(job, { env, exists, translate, settingUp, wait })).results.length, 2);
	assert.equal(waited, 3);
	assert.deepEqual(offline.splice(0), [["en", "0"], ["fr", "0"]], "no model is on disk yet");

	// Spanish to French goes through English: both its models have to be whole.
	holds("opus-mt-es-en");
	holds("opus-mt-en-fr", weights.slice(0, 4));
	await runTranslateJob(job, { env, exists, translate, settingUp, wait });
	assert.deepEqual(offline.splice(0), [["en", "1"], ["fr", "0"]]);
	holds("opus-mt-en-fr");
	await runTranslateJob(job, { env, exists, translate, settingUp, wait });
	assert.deepEqual(offline.splice(0), [["en", "1"], ["fr", "1"]]);
	assert.equal(waited, 3, "nothing to wait for");

	// A cancelled job stops waiting, and one whose machine never gets the program ends.
	disk.delete("/js/node_modules/.package-lock.json");
	const cancelled = () => {
		throw new Error("cancelled");
	};
	await assert.rejects(runTranslateJob(job, { env, exists, translate, settingUp: cancelled, wait }), /^Error: cancelled$/);
	await assert.rejects(runTranslateJob(job, { env, exists, translate, wait }), /cannot translate yet/);
	assert.deepEqual(offline, []);
});

test("the machine translates sentence by sentence, through English where it has to, and a cancelled job stops before the next sentence", async (t) => {
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { runTranslateJob } = await import("../workers/ai-image-video/src/translate-box.mjs");
	const { cancelJob, isJobCancelledError, runWithJobCancel, throwIfJobCancelled } = await import("../workers/ai-image-video/src/job-cancel.mjs");
	// A transformers.js of our own in the folder the machine looks in: it tells what each model was asked.
	const dir = mkdtempSync(join(tmpdir(), "translate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pkg = join(dir, "node_modules", "@huggingface", "transformers");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@huggingface/transformers", version: "0.0.0", type: "module", main: "index.js" }));
	writeFileSync(
		join(pkg, "index.js"),
		`export const env = {};
		export const pipeline = async (_task, model) => async (text) => {
			const said = await globalThis.__translated(model, text);
			return [{ translation_text: said ?? "<" + text + ">" }];
		};`,
	);
	const asked: Array<[string, string]> = [];
	let onAsk = () => {};
	(globalThis as Record<string, unknown>).__translated = async (model: string, text: string) => {
		asked.push([model.split("/").pop() as string, text]);
		onAsk();
		return text.startsWith("Hm") ? "" : undefined;
	};
	t.after(() => void delete (globalThis as Record<string, unknown>).__translated);
	const env = { EC_TRANSFORMERS_DIR: dir, EC_TRANSLATE_MODELS: join(dir, "models") };
	const job = { text: "One. Two. Three.", source: "en", languages: ["es", "fr"] };
	const parts: Array<{ done: number; total: number; part: number }> = [];
	const run = () => runWithJobCancel("job-1", () => runTranslateJob(job, { env, before: (at) => (throwIfJobCancelled(), parts.push(at)) }));
	const whole: { results: { language: string; text: string }[] } = await run();
	assert.deepEqual(whole.results.map((r) => r.language), ["es", "fr"]);
	assert.equal(new Set(asked.map(([model]) => model)).size, 2, "a model for each language");
	const sentences = asked.length / 2;
	assert.ok(sentences >= 1 && Number.isInteger(sentences));
	for (const { text } of whole.results) assert.match(text, /One\..*Two\..*Three\./s);
	assert.equal(parts.length, asked.length + 2, "told before each language, and before each sentence");

	// A line without a word stays as it is, and no model is asked about it. So does a sentence that a model has no answer for.
	asked.length = 0;
	const lines: typeof whole = await runTranslateJob({ ...job, text: "One.\n👍\n12:30\nHmm. Two.", languages: ["es"] }, { env });
	assert.deepEqual([lines.results[0].text, asked.map(([, text]) => text)], ["<One.>\n👍\n12:30\nHmm. <Two.>", ["One.", "Hmm.", "Two."]]);
	await assert.rejects(runTranslateJob({ ...job, text: "Hmm. Hm!" }, { env }), /^Error: Translation came back empty\.$/);

	asked.length = 0;
	const long = { ...job, text: Array.from({ length: 12 }, (_, i) => `This is sentence number ${i + 1} of a text that is long enough for several parts.`).join(" ") };
	onAsk = () => {
		if (asked.length === 2) cancelJob("job-2");
	};
	await assert.rejects(runWithJobCancel("job-2", () => runTranslateJob(long, { env, before: throwIfJobCancelled })), (e) => isJobCancelledError(e));
	assert.equal(asked.length, 2, "not one sentence more");
	// The next job is not held up by it.
	onAsk = () => {};
	assert.equal((await run()).results.length, 2);

	// Through English the first half of the way is the text in English.
	const far: number[] = [];
	await runTranslateJob({ ...long, source: "es", languages: ["fr"] }, { env, before: ({ part }) => far.push(part) });
	assert.deepEqual([far[0], far.includes(0.5), far.every((part, i) => part < 1 && (i === 0 || part >= far[i - 1]))], [0, true, true]);
	assert.ok(new Set(far).size > 12, "each sentence moves it");
});

test("a box is ready to translate only with transformers.js and, offline, every model on disk", async () => {
	const { localTranslateReady, translateModelsDir } = await import("../workers/ai-image-video/src/translate-local.mjs");
	const js = "/opt/translate-js/node_modules/@huggingface/transformers/package.json";
	const env = { EC_TRANSLATE_OFFLINE: "1", EC_TRANSLATE_MODELS: "/m" };
	// No transformers.js (an older image): not ready, so the box keeps Argos.
	assert.equal(localTranslateReady(env, () => false), false);
	// transformers.js but a model missing offline: not ready.
	assert.equal(localTranslateReady(env, (p: string) => p === js), false);
	assert.equal(translateModelsDir({}, (p: string) => p === "/opt/translate-models"), "/opt/translate-models");
	assert.equal(translateModelsDir({ HOME: "/home/s" }, () => false), "/home/s/ec-models/translate");
});
