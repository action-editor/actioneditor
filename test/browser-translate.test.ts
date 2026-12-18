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
