import assert from "node:assert/strict";
import test from "node:test";
import { canvasFontFamily, isWebFont, webFontStylesheetUrl } from "../lib/fonts/web-fonts";

test("web font stylesheet URL names each Google family at the wanted weights", () => {
	const url = webFontStylesheetUrl(["Inter", "Open Sans", "Arial", "Inter"], [700, 400]);
	assert.equal(
		url,
		"https://fonts.googleapis.com/css2?family=Inter:wght@400;700&family=Open+Sans:wght@400;700&display=swap",
	);
	assert.equal(webFontStylesheetUrl(["Arial", "serif"]), null);
	assert.equal(isWebFont("Playfair Display"), true);
	assert.equal(isWebFont("Times New Roman"), false);
});

test("canvas font strings carry a sans-serif fallback", () => {
	assert.equal(canvasFontFamily("Inter"), '"Inter", sans-serif');
	assert.equal(canvasFontFamily('"Open Sans"'), '"Open Sans", sans-serif');
	assert.equal(canvasFontFamily("monospace"), "monospace");
	assert.equal(canvasFontFamily(""), "sans-serif");
});

// ── Fonts baked into the browser-editor image ───────────────────────────────
//
// The worker boxes render templates in headless Chrome, where nothing fetched
// the Google stylesheets the preview relies on, so "Inter" captions came out
// in the system serif. workers/ai-image-video/scripts/install-fonts.mjs bakes the whole
// catalog into the image, and exportProjectToBlob now fetches the project's
// families the way the Generate button always did.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FONT_CATEGORIES } from "../lib/fonts/categories";
import { projectFontFamilies } from "../lib/fonts/web-fonts";
import {
	FONT_WEIGHTS,
	GOOGLE_FONT_FAMILIES,
	fontCssUrl,
	fontFileName,
	missingFromFcScan,
	parseFontFaces,
} from "../workers/ai-image-video/scripts/install-fonts.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the image bakes exactly the Google families the editor offers", () => {
	const catalog = Object.entries(FONT_CATEGORIES)
		.filter(([category]) => category !== "System")
		.flatMap(([, families]) => families);
	assert.deepEqual([...GOOGLE_FONT_FAMILIES].sort(), [...catalog].sort());
	assert.deepEqual(FONT_WEIGHTS, [400, 700], "the canvas draws regular and bold");
});

test("the installer asks Google for whole TTF faces and names the files by family and weight", () => {
	assert.equal(fontCssUrl("Open Sans", 400), "https://fonts.googleapis.com/css2?family=Open+Sans");
	assert.equal(fontCssUrl("Open Sans", 700), "https://fonts.googleapis.com/css2?family=Open+Sans:wght@700");
	const css = `
@font-face {
  font-family: 'Press Start 2P';
  font-style: normal;
  font-weight: 400;
  src: url(https://fonts.gstatic.com/s/pressstart2p/v16/abc.ttf) format('truetype');
}
@font-face {
  font-family: 'Inter';
  font-style: italic;
  font-weight: 700;
  src: url(https://fonts.gstatic.com/s/inter/v20/def.woff2) format('woff2');
}`;
	assert.deepEqual(parseFontFaces(css), [
		{ family: "Press Start 2P", weight: 400, style: "normal", url: "https://fonts.gstatic.com/s/pressstart2p/v16/abc.ttf" },
	]);
	assert.equal(fontFileName("Press Start 2P", 400, "normal", 0), "Press-Start-2P-400.ttf");
	assert.equal(fontFileName("Inter", 700, "italic", 1), "Inter-700-italic-1.ttf");
	assert.deepEqual(
		missingFromFcScan("Inter\nPress Start 2P,Press Start 2P Regular\n", ["Inter", "Press Start 2P", "Lato"]),
		["Lato"],
	);
});

test("the Dockerfile runs the installer and the image build watches the script", () => {
	const dockerfile = read("workers/browser-editor/Dockerfile");
	assert.ok(dockerfile.includes("\t\tfontconfig \\\n"), "fontconfig is installed");
	assert.ok(dockerfile.includes("RUN node scripts/install-fonts.mjs"), "the fonts are baked");
	assert.ok(
		dockerfile.indexOf("COPY workers/ai-image-video/scripts ./scripts") < dockerfile.indexOf("RUN node scripts/install-fonts.mjs"),
		"the installer runs after the scripts are copied",
	);
	const workflow = read(".github/workflows/build-browser-editor.yml");
	assert.ok(workflow.includes('- "workers/ai-image-video/scripts/install-fonts.mjs"'), "editing the installer rebuilds the image");
});

test("an export fetches the families its text clips and captions draw with", () => {
	assert.deepEqual(projectFontFamilies(null), []);
	assert.deepEqual(
		projectFontFamilies({
			textClips: [{ style: { fontFamily: "Bebas Neue" } }, { style: {} }],
			timeline: {
				subtitles: [
					{ captionStyle: { font: { family: "Poppins" } }, style: { fontFamily: "Lato" } },
					{ style: { fontFamily: "Lato" } },
					{},
				],
			},
		}),
		["Bebas Neue", "Poppins", "Lato", "Inter"],
		"captionStyle wins over the legacy style, and a caption with neither draws in Inter",
	);
	const automation = read("lib/editor/automation.ts");
	const exportFn = automation.slice(automation.indexOf("export async function exportProjectToBlob("));
	const fonts = exportFn.indexOf("await ensureLiveProjectFonts(project, { timeoutMs: 8000 });");
	const engine = exportFn.indexOf("const engine = getExportEngine();");
	assert.ok(fonts > 0 && fonts < engine, "fonts are awaited before the export engine starts");
	assert.ok(exportFn.includes("fontsMissing.length > 0 ? { fontsMissing }"), "and the ones that failed ride the result");
});

// ── Waiting for a font means waiting for its stylesheet first ───────────────
//
// ensureWebFont appended the <link> and called document.fonts.load in the same
// tick. The browser answers that with nothing while the stylesheet is still on
// its way (measured: 6 ms against a 400 ms stylesheet), so an export or a still
// started in the fallback face, and the false result was cached for the life of
// the page. A hidden editor session, which mounts no preview, never asked for a
// stylesheet at all.

import {
	ensureRenderFonts,
	ensureWebFont,
	fontsMissingWarning,
	readFontFileInfo,
	renderFontFamilies,
} from "../lib/fonts/web-fonts";
import { ensureTemplateFonts } from "../lib/fonts/render-fonts";

interface FakeLink {
	rel: string;
	href: string;
	dataset: Record<string, string>;
	listeners: Record<string, Array<() => void>>;
	removed: boolean;
	addEventListener(type: string, fn: () => void): void;
	remove(): void;
	fire(type: "load" | "error"): void;
}

function installFakeDocument() {
	const links: FakeLink[] = [];
	const declared = new Set<string>();
	const fontLoads: string[] = [];
	const added: unknown[] = [];
	const events: string[] = [];
	const docListeners = new Map<string, Set<() => void>>();
	const fontListeners = new Map<string, Set<() => void>>();
	const listen = (map: Map<string, Set<() => void>>) => ({
		addEventListener: (type: string, fn: () => void) => void map.set(type, new Set([...(map.get(type) ?? []), fn])),
		removeEventListener: (type: string, fn: () => void) => void map.get(type)?.delete(fn),
	});
	const doc = {
		...listen(docListeners),
		dispatchEvent: (event: { type: string }) => {
			events.push(event.type);
			for (const fn of docListeners.get(event.type) ?? []) fn();
			return true;
		},
		createElement: (): FakeLink => ({
			rel: "",
			href: "",
			dataset: {},
			listeners: {},
			removed: false,
			addEventListener(type, fn) {
				this.listeners[type] = [...(this.listeners[type] ?? []), fn];
			},
			remove() {
				this.removed = true;
			},
			fire(type) {
				if (type === "load") {
					const family = this.dataset.webFont;
					if (family) declared.add(family);
				}
				for (const fn of this.listeners[type] ?? []) fn();
			},
		}),
		head: { appendChild: (link: FakeLink) => void links.push(link) },
		fonts: {
			...listen(fontListeners),
			// Like a browser: a face no loaded stylesheet or added face declares loads as nothing.
			load: async (spec: string, text?: string) => {
				fontLoads.push(text === undefined ? spec : `${spec} | ${text}`);
				const family = /"([^"]+)"/.exec(spec)?.[1] ?? "";
				return declared.has(family) ? [{}] : [];
			},
			add: (face: { family?: string }) => {
				added.push(face);
				if (face.family) declared.add(face.family);
			},
			delete: (face: unknown) => {
				const at = added.indexOf(face);
				if (at >= 0) added.splice(at, 1);
			},
		},
	};
	(globalThis as Record<string, unknown>).document = doc;
	// Nothing here reaches the network: a request fails as if offline unless a test says otherwise.
	(globalThis as Record<string, unknown>).fetch = async () => {
		throw new TypeError("offline");
	};
	const fireFonts = (type: string) => {
		for (const fn of fontListeners.get(type) ?? []) fn();
	};
	return { links, fontLoads, added, events, fireFonts };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

/** Wait for something that arrives after work of unknown length (a module's first import), up to `ms`. */
async function until<T>(ready: () => T | undefined, ms = 5000): Promise<T | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const value = ready();
		if (value !== undefined || Date.now() > end) return value;
		await tick();
	}
}

test("a web font is usable only after its stylesheet has loaded", async () => {
	const { links, fontLoads } = installFakeDocument();
	let settled: boolean | null = null;
	const pending = ensureWebFont("Probe One").then((ok) => {
		settled = ok;
		return ok;
	});
	await tick();
	assert.equal(links.length, 1, "the stylesheet is requested");
	assert.equal(settled, null, "nothing is answered while the stylesheet is on its way");
	assert.equal(fontLoads.length, 0, "and the face is not asked for before it");
	links[0].fire("load");
	assert.equal(await pending, true);
	assert.deepEqual(fontLoads, ['400 32px "Probe One"', '700 32px "Probe One"']);
	assert.equal(await ensureWebFont("Probe One"), true, "a loaded font is remembered");
	assert.equal(links.length, 1);
});

test("a font that failed is fetched again on the next call", async () => {
	const { links } = installFakeDocument();
	const first = ensureWebFont("Probe Two");
	await tick();
	links[0].fire("error");
	assert.equal(await first, false);
	await tick();
	assert.equal(links[0].removed, true, "the dead stylesheet link is taken off the page");
	const second = ensureWebFont("Probe Two");
	await tick();
	assert.equal(links.length, 2, "the failure was not cached");
	links[1].fire("load");
	assert.equal(await second, true);

	// A stylesheet that never answers runs into the timeout, and is retried too.
	const slow = ensureWebFont("Probe Three", { timeoutMs: 20 });
	assert.equal(await slow, false);
	await tick();
	const again = ensureWebFont("Probe Three", { timeoutMs: 20 });
	await tick();
	assert.equal(links.filter((l) => l.dataset.webFont === "Probe Three").length, 2);
	links[links.length - 1].fire("load");
	assert.equal(await again, true);
});

test("a render names the fonts it could not load and nothing else", async () => {
	const { links, added } = installFakeDocument();
	class FakeFontFace {
		constructor(
			public family: string,
			public source: string,
		) {}
		async load() {
			if (this.source.includes("broken")) throw new Error("404");
			return this;
		}
	}
	(globalThis as Record<string, unknown>).FontFace = FakeFontFace;

	const source = {
		textClips: [
			{ style: { fontFamily: "Probe Four", fontWeight: 900 } },
			{ style: { fontFamily: "Probe Five" } },
			{ style: { fontFamily: "Arial" } },
			{ style: { fontFamily: "House Sans" } },
			{ style: { fontFamily: "House Broken" } },
		],
		subtitles: [{}],
		customFonts: [
			{ family: "House Sans", src: "https://files.example/house.ttf" },
			{ family: "House Broken", src: "https://files.example/broken.ttf" },
		],
	};
	assert.deepEqual(renderFontFamilies(source), [
		"Probe Four",
		"Probe Five",
		"Arial",
		"House Sans",
		"House Broken",
		"Inter",
	]);
	const pending = ensureRenderFonts(source, { timeoutMs: 200 });
	await tick();
	const byFamily = (family: string) => links.find((l) => l.dataset.webFont === family);
	assert.ok(byFamily("Probe Four")?.href.includes("wght@400;700;900"), "a clip's own weight is requested");
	assert.equal(byFamily("House Sans"), undefined, "a font the template ships is not asked of Google");
	assert.equal(byFamily("Arial"), undefined, "a system font needs no stylesheet");
	byFamily("Probe Four")?.fire("load");
	byFamily("Inter")?.fire("load");
	byFamily("Probe Five")?.fire("error");
	const { missing } = await pending;
	assert.deepEqual(missing, ["Probe Five", "House Broken"]);
	assert.equal(added.length, 1, "the template's own font is registered on the page");
	assert.match(fontsMissingWarning(missing), /Probe Five, House Broken/);
	assert.match(fontsMissingWarning(missing), /render finished/i);
	assert.match(fontsMissingWarning(missing), /fallback font/);
});

// ── Caption weights, and letters outside Latin-1 ────────────────────────────
//
// Captions draw at captionStyle.font.weight (bold when unset), which nothing
// requested. And `document.fonts.load` with no text loads only the face that
// holds a space: Google splits a family by script, so a Polish title or a
// Russian caption drew its other letters in the fallback until their face
// arrived, part way into the export.

test("captions are fetched at their own weight, and letters beyond Latin-1 load their faces", async () => {
	const { links, fontLoads } = installFakeDocument();
	const pending = ensureRenderFonts(
		{
			textClips: [{ text: "Zażółć gęślą", style: { fontFamily: "Probe Six", fontWeight: 400 } }],
			subtitles: [
				{ text: "Привет", captionStyle: { font: { family: "Probe Seven", weight: 800 } } },
				{ text: "plain words", style: { fontFamily: "Probe Eight" } },
			],
		},
		{ timeoutMs: 200 },
	);
	await tick();
	const byFamily = (family: string) => links.find((l) => l.dataset.webFont === family);
	assert.ok(byFamily("Probe Seven")?.href.includes("wght@400;700;800"), "a caption's own weight is requested");
	assert.ok(byFamily("Probe Eight")?.href.includes("wght@400;700&"), "a caption with no weight draws bold");
	for (const family of ["Probe Six", "Probe Seven", "Probe Eight"]) byFamily(family)?.fire("load");
	const { missing } = await pending;
	assert.deepEqual(missing, []);
	assert.ok(
		fontLoads.some((spec) => spec.startsWith('400 32px "Probe Six" | ') && spec.includes("ż")),
		"the title's own letters are loaded, so their script's face comes in",
	);
	assert.ok(fontLoads.some((spec) => spec.startsWith('800 32px "Probe Seven" | ') && spec.includes("П")));
	assert.ok(
		!fontLoads.some((spec) => spec.includes('"Probe Eight" | ')),
		"Latin-1 text is covered by the first load and asks nothing more",
	);
});

// ── A template's own font files ─────────────────────────────────────────────
//
// ShotStack's `timeline.fonts` entries are `{ src }` only, and the clips name
// the family the file declares inside: a real template ships "HolidayFree" as
// `.../source.otf`. Those were sent to Google by name and drew in the fallback.

/** A minimal TrueType file: a `name` table with these records and an `OS/2` weight. */
function sfnt(records: Array<[platform: number, nameId: number, value: string]>, weight: number): ArrayBuffer {
	const encoded = records.map(([platform, nameId, value]) => ({
		platform,
		nameId,
		bytes:
			platform === 1
				? [...value].map((ch) => ch.charCodeAt(0))
				: [...value].flatMap((ch) => [ch.charCodeAt(0) >> 8, ch.charCodeAt(0) & 0xff]),
	}));
	const headerLength = 12 + 2 * 16;
	const stringsAt = 6 + encoded.length * 12;
	const nameLength = stringsAt + encoded.reduce((n, r) => n + r.bytes.length, 0);
	const os2Length = 64;
	const view = new DataView(new ArrayBuffer(headerLength + nameLength + os2Length));
	const writeTag = (at: number, tag: string) => {
		for (let i = 0; i < 4; i++) view.setUint8(at + i, tag.charCodeAt(i));
	};
	view.setUint32(0, 0x00010000);
	view.setUint16(4, 2);
	writeTag(12, "OS/2");
	view.setUint32(20, headerLength + nameLength);
	view.setUint32(24, os2Length);
	writeTag(28, "name");
	view.setUint32(36, headerLength);
	view.setUint32(40, nameLength);
	view.setUint16(headerLength + 2, encoded.length);
	view.setUint16(headerLength + 4, stringsAt);
	let offset = 0;
	encoded.forEach((record, i) => {
		const at = headerLength + 6 + i * 12;
		view.setUint16(at, record.platform);
		view.setUint16(at + 2, record.platform === 1 ? 0 : 1);
		view.setUint16(at + 6, record.nameId);
		view.setUint16(at + 8, record.bytes.length);
		view.setUint16(at + 10, offset);
		for (const [j, b] of record.bytes.entries()) view.setUint8(headerLength + stringsAt + offset + j, b);
		offset += record.bytes.length;
	});
	view.setUint16(headerLength + nameLength + 4, weight);
	return view.buffer;
}

test("a template's own font file is registered under the name it declares inside", async () => {
	const { links, added } = installFakeDocument();
	const registered: Array<{ family: string; descriptors?: Record<string, string> }> = [];
	(globalThis as Record<string, unknown>).FontFace = class {
		constructor(
			public family: string,
			public source: string | ArrayBuffer,
			public descriptors?: Record<string, string>,
		) {}
		async load() {
			if (typeof this.source === "string") throw new Error("only file bytes here");
			registered.push({ family: this.family, descriptors: this.descriptors });
			return this;
		}
	};
	const otf = "https://templates.example/holiday/source.otf";
	const woff2 = "https://templates.example/Montserrat-ExtraBold.woff2";
	const flaky = "https://templates.example/flaky.ttf";
	const files: Record<string, ArrayBuffer> = {
		[otf]: sfnt(
			[
				[3, 1, "House Display"],
				[3, 4, "House Display Bold"],
				[1, 16, "House Display"],
			],
			700,
		),
		[woff2]: new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 1, 0, 0]).buffer,
		[flaky]: sfnt([[3, 1, "House Flaky"]], 400),
	};
	const fetched: string[] = [];
	let flakyFails = true;
	(globalThis as Record<string, unknown>).fetch = async (url: string) => {
		fetched.push(url);
		if (url === flaky && flakyFails) {
			flakyFails = false;
			return { ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
		}
		return { ok: true, arrayBuffer: async () => files[url] };
	};

	assert.deepEqual(readFontFileInfo(files[otf]), {
		names: ["House Display", "House Display Bold"],
		weight: 700,
		italic: false,
	});
	assert.equal(readFontFileInfo(files[woff2]), null, "a compressed file has no readable names");
	assert.equal(readFontFileInfo(new TextEncoder().encode("<html>404</html>").slice().buffer), null);

	const { missing } = await ensureRenderFonts(
		{
			textClips: [
				{ style: { fontFamily: "House Display" } },
				{ style: { fontFamily: "Montserrat ExtraBold" } },
			],
			customFonts: [{ src: otf }, { src: woff2 }],
		},
		{ timeoutMs: 200 },
	);
	assert.deepEqual(missing, []);
	assert.deepEqual(registered.map((r) => r.family).sort(), ["House Display", "Montserrat ExtraBold"]);
	assert.deepEqual(
		registered.find((r) => r.family === "House Display")?.descriptors,
		{ weight: "700", style: "normal" },
		"the file's own weight, so a bold clip is not bolded twice",
	);
	assert.equal(links.length, 0, "neither family is asked of Google");
	assert.equal(added.length, 2, "both faces are on the page");

	// A file that did not download is fetched again on the next render.
	const flakySource = { textClips: [{ style: { fontFamily: "House Flaky" } }], customFonts: [{ src: flaky }] };
	assert.deepEqual((await ensureRenderFonts(flakySource, { timeoutMs: 50 })).missing, ["House Flaky"]);
	assert.deepEqual((await ensureRenderFonts(flakySource, { timeoutMs: 50 })).missing, []);
	assert.equal(fetched.filter((url) => url === flaky).length, 2);
	await ensureRenderFonts(flakySource, { timeoutMs: 50 });
	assert.equal(fetched.filter((url) => url === flaky).length, 2, "a file that loaded is not fetched again");
});

test("opening a template loads the fonts its saved titles name, before the reflow measures them", async () => {
	const { links } = installFakeDocument();
	const pending = ensureTemplateFonts(
		{
			_shotstack: {
				textClipData: {
					title: { text: "Headline", fontFamily: "Probe Nine", fontWeight: 900 },
					body: { text: "Body", fontFamily: "Arial", fontWeight: "normal" },
				},
			},
			timeline: { subtitles: [] },
		},
		{ timeoutMs: 200 },
	);
	// ensureTemplateFonts imports the extensions module before it asks for a
	// font, and a module's first import takes as long as it takes: a fixed 5 ms
	// was sometimes too short, and the link was not there yet.
	const link = await until(() => links.find((l) => l.dataset.webFont === "Probe Nine"));
	assert.ok(link?.href.includes("wght@400;700;900"), "the title's family at its own weight");
	assert.equal(links.length, 1, "a system family needs nothing");
	link?.fire("load");
	assert.deepEqual(await pending, []);
});

test("every render path waits for the live project's fonts before it draws", () => {
	const live = read("lib/fonts/render-fonts.ts");
	assert.ok(
		live.includes("titleEngine.getAllTextClips()") && !live.includes("open?.textClips"),
		"the families come from the TitleEngine the export engine draws from, not the project's load-time copy",
	);
	assert.ok(
		read("packages/actioneditor-core/src/video/video-engine.ts").includes("titleEngine.getAllTextClips()"),
		"which is the singleton the export engine reads",
	);
	assert.ok(live.includes("_shotstack?.fonts"), "and the template's own fonts are registered");

	const before = (file: string, from: string, wait: string, draw: string) => {
		const src = readSource(file);
		const body = src.slice(src.indexOf(from));
		const w = body.indexOf(wait);
		const d = body.indexOf(draw);
		assert.ok(w > 0 && d > 0 && w < d, `${file}: fonts are awaited before ${draw}`);
	};
	before(
		"packages/actioneditor-editor/services/mcp-editor-ops.ts",
		"export async function renderCurrentProjectFrame(",
		"await ensureLiveProjectFonts(renderProject)",
		"engine.exportFrame(",
	);
	before(
		"packages/actioneditor-editor/services/mcp-relay-handlers.ts",
		"const templateRenderImage: McpRelayHandler",
		"await ensureLiveProjectFonts(renderProject)",
		"engine.exportFrame(",
	);
	before(
		"packages/actioneditor-editor/editor/motion/contact-sheet.ts",
		"const { ensureLiveProjectFonts }",
		"await ensureLiveProjectFonts(project)",
		"engine.exportFrame(",
	);
	before(
		"packages/actioneditor-editor/editor/Toolbar.tsx",
		"const handleCustomExport = useCallback(",
		"await ensureLiveProjectFonts(project)",
		"await runExport(",
	);
	// editor_render_gif and template_render_gif both draw here.
	before(
		"packages/actioneditor-editor/services/mcp-export-ops.ts",
		"export async function renderCurrentProjectGif(",
		"await ensureLiveProjectFonts(renderProject)",
		"engine.exportGif(",
	);
	// Opening a template reflows its titles by measuring them: fonts first.
	before(
		"lib/ai-director/load-template-into-store.ts",
		"export async function loadTemplateIntoStore(",
		"await ensureTemplateFonts(project",
		"await reconstructTemplateGraphics(",
	);
	before(
		"lib/clip/regenerate-video.ts",
		"const project = shotstackToOpenReel(shotstackEdit);",
		"await ensureTemplateFonts(project",
		"await reconstructTemplateGraphics(",
	);
	// The editor starts them as soon as the project exists, so the wait overlaps
	// the media fetch, and holds the titles until they are in.
	before(
		"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
		"const orProject = shotstackToOpenReel(",
		"ensureTemplateFonts(orProject",
		"await templateFontsReady;",
	);
	before(
		"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
		"const orProject = shotstackToOpenReel(",
		"await templateFontsReady;",
		"reconstructTemplateGraphics(orProject",
	);
	for (const file of [
		"packages/actioneditor-editor/services/mcp-editor-ops.ts",
		"packages/actioneditor-editor/services/mcp-relay-handlers.ts",
		"packages/actioneditor-editor/services/mcp-export-ops.ts",
		"packages/actioneditor-editor/editor/motion/contact-sheet.ts",
	]) {
		assert.ok(readSource(file).includes("fontsMissing"), `${file} reports the fonts that did not load`);
	}
	const engine = read("packages/actioneditor-core/src/video/video-engine.ts");
	assert.ok(!/px "\$\{fontFamily\}"`/.test(engine), "caption font strings carry a sans-serif fallback");
});

// ── ShotStack's own font names ──────────────────────────────────────────────
//
// ShotStack names its built-in fonts by the name inside each file: templates
// say "Montserrat ExtraBold" where Google has "Montserrat" at 800. Google
// answers that name with a 400, so those titles drew in the fallback in the
// preview, stills and exports, and the warning said to run it again.

import { canvasFont, fontAlias, fontFamilyStack } from "../packages/actioneditor-core/src/text/font-aliases";
import { fontProblem, onFontsSettled } from "../lib/fonts/web-fonts";

/** Google's css2 answer: a latin and a cyrillic face per weight, the files named by weight and slope. */
function googleCss(family: string, weights: number[], italic = false, oneFile = false): string {
	const slug = family.toLowerCase().replace(/\s+/g, "");
	return weights
		.flatMap((w) =>
			[
				["latin", "U+0000-00FF, U+0131"],
				["cyrillic", "U+0400-045F"],
			].map(
				([script, range]) =>
					`@font-face {\n  font-family: '${family}';\n  font-style: ${italic ? "italic" : "normal"};\n  font-weight: ${w};\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/s/${slug}/${oneFile ? "var" : w}${italic ? "i" : ""}-${script}.woff2) format('woff2');\n  unicode-range: ${range};\n}`,
			),
		)
		.join("\n");
}

/** A fake Google: CSS for the families in `known`, a small woff2 for any file, a 400 for any other family. */
function fakeGoogle(known: Record<string, { oneFile?: boolean }>, calls: string[]) {
	(globalThis as Record<string, unknown>).fetch = async (url: string, init?: { mode?: string }) => {
		calls.push(init?.mode ? `${url} [${init.mode}]` : url);
		if (url.startsWith("https://fonts.googleapis.com/")) {
			if (init?.mode === "no-cors") return { ok: false, status: 0 };
			const spec = decodeURIComponent(new URL(url).searchParams.get("family") ?? "");
			const [family, axis = "wght@400"] = spec.split(":");
			const italic = axis.startsWith("ital");
			const weights = axis
				.split("@")[1]
				.split(";")
				.map((v) => Number(v.includes(",") ? v.split(",")[1] : v));
			const entry = known[family];
			if (!entry) return { ok: false, status: 400, text: async () => "" };
			return { ok: true, text: async () => googleCss(family, weights, italic, entry.oneFile) };
		}
		if (url.startsWith("https://fonts.gstatic.com/")) {
			return { ok: true, arrayBuffer: async () => new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]).buffer };
		}
		throw new TypeError("offline");
	};
}

class RecordingFontFace {
	static made: RecordingFontFace[] = [];
	constructor(
		public family: string,
		public source: string | ArrayBuffer,
		public descriptors?: Record<string, string>,
	) {
		RecordingFontFace.made.push(this);
	}
	async load() {
		return this;
	}
}

test("ShotStack's font names stand for a Google family at a weight and slope", () => {
	assert.deepEqual(fontAlias("Montserrat ExtraBold"), { family: "Montserrat", weight: 800, style: "normal" });
	assert.deepEqual(fontAlias("  'montserrat  extrabold' "), { family: "Montserrat", weight: 800, style: "normal" });
	assert.deepEqual(fontAlias("Roboto Black Italic"), { family: "Roboto", weight: 900, style: "italic" });
	assert.deepEqual(fontAlias("Work Sans Light"), { family: "Work Sans", weight: 300, style: "normal" });
	for (const name of ["Arapey Regular", "Didact Gothic Regular", "Montserrat SemiBold", "Open Sans Bold", "Permanent Marker Regular"]) {
		assert.ok(fontAlias(name), `${name} is in the table`);
	}
	for (const name of ["Clear Sans", "Clear Sans Regular", "MovLette", "Uni Neue", "Uni Neue Bold"]) {
		assert.equal(fontAlias(name), null, `${name} has no copy on Google Fonts`);
	}
	assert.equal(fontAlias("Montserrat"), undefined, "a Google family is not an alias");
	assert.equal(fontAlias("constructor"), undefined, "nothing comes off the prototype");

	assert.equal(fontFamilyStack("Montserrat ExtraBold"), '"Montserrat ExtraBold", "Montserrat", sans-serif');
	assert.equal(fontFamilyStack("Inter"), '"Inter", sans-serif');
	assert.equal(canvasFontFamily("Open Sans Bold"), '"Open Sans Bold", "Open Sans", sans-serif', "the preview's helper names it too");
	// The weight is part of the name: a clip set to normal still draws ExtraBold.
	assert.equal(canvasFont("Montserrat ExtraBold", "normal", "normal", 48), 'normal 800 48px "Montserrat ExtraBold", "Montserrat", sans-serif');
	assert.equal(canvasFont("Roboto Black Italic", 400, "normal", 20), 'italic 900 20px "Roboto Black Italic", "Roboto", sans-serif');
	assert.equal(canvasFont("Inter", 700, "italic", 32), 'italic 700 32px "Inter", sans-serif');

	const engines = [
		["packages/actioneditor-core/src/text/title-engine.ts", "ctx.font = canvasFont(style.fontFamily, fontWeight, style.fontStyle, style.fontSize);"],
		["packages/actioneditor-core/src/text/character-animator.ts", 'ctx.font = canvasFont(fontFamily, fontWeight, "normal", fontSize);'],
		["lib/editor/reflow-text-clips.ts", 'measureCtx.font = canvasFont(clip.style.fontFamily || "Inter", weight, clip.style.fontStyle || "normal", fontSize);'],
		["packages/actioneditor-editor/editor/preview/canvas-renderers.ts", "ctx.font = canvasFont(style.fontFamily, fontWeight, style.fontStyle, style.fontSize);"],
	];
	for (const [file, line] of engines) assert.ok(read(file).includes(line), `${file} draws and measures through the table`);
	// The caption styles are drawn by the export engine, in its own file or in
	// the caption draw modules it hands them to.
	const captionDraw = [
		"packages/actioneditor-core/src/video/video-engine.ts",
		"packages/actioneditor-core/src/text/caption-draw-builtins.ts",
		"packages/actioneditor-core/src/text/caption-draw.ts",
	]
		.filter((file) => existsSync(join(process.cwd(), file)))
		.map(read)
		.join("\n");
	assert.ok(
		(captionDraw.match(/px \$\{fontFamilyStack\(fontFamily\)\}`/g) ?? []).length >= 11,
		"every export caption font string names an alias's family after it",
	);
});

test("a ShotStack name loads its Google family under that name, at its own weight", async () => {
	const { links, added, fontLoads } = installFakeDocument();
	const calls: string[] = [];
	fakeGoogle({ Montserrat: {}, Roboto: {} }, calls);
	RecordingFontFace.made = [];
	(globalThis as Record<string, unknown>).FontFace = RecordingFontFace;

	assert.equal(await ensureWebFont("Montserrat ExtraBold", { weights: [400, 700], timeoutMs: 200 }), true);
	assert.equal(links.length, 0, "Google is never asked for the name itself");
	assert.deepEqual(calls, ["https://fonts.googleapis.com/css2?family=Montserrat:wght@800&display=swap"]);
	assert.deepEqual(
		RecordingFontFace.made.map((face) => [face.family, face.source, face.descriptors]),
		[
			["Montserrat ExtraBold", 'url("https://fonts.gstatic.com/s/montserrat/800-latin.woff2")', { weight: "1 1000", style: "normal", unicodeRange: "U+0000-00FF, U+0131" }],
			["Montserrat ExtraBold", 'url("https://fonts.gstatic.com/s/montserrat/800-cyrillic.woff2")', { weight: "1 1000", style: "normal", unicodeRange: "U+0400-045F" }],
		],
		"every weight draws the 800 file, so bold is not drawn over it, and each script loads on demand",
	);
	assert.equal(added.length, 2, "on the page before they load, so loadingdone reports them");
	assert.ok(fontLoads.includes('800 32px "Montserrat ExtraBold"'));
	assert.equal(await ensureWebFont("Montserrat ExtraBold"), true);
	assert.equal(calls.length, 1, "loaded once per page");

	RecordingFontFace.made = [];
	assert.equal(await ensureWebFont("Roboto Black Italic", { timeoutMs: 200 }), true);
	assert.equal(calls[1], "https://fonts.googleapis.com/css2?family=Roboto:ital,wght@1,900&display=swap");
	assert.deepEqual(
		RecordingFontFace.made.filter((f) => String(f.source).includes("latin")).map((f) => f.descriptors?.style),
		["normal", "italic"],
		"an italic name answers upright requests with its italic file, so it is not slanted twice",
	);

	assert.equal(await ensureWebFont("Clear Sans", { timeoutMs: 200 }), false);
	assert.equal(calls.length, 2, "a ShotStack font with no web copy asks nobody");
	assert.equal(fontProblem("Clear Sans"), "shotstack");
});

test("a name Google refuses is unknown, and its warning does not say to run it again", async () => {
	const { links } = installFakeDocument();
	const calls: string[] = [];
	fakeGoogle({}, calls);
	const refused = ensureWebFont("Probe Refused", { timeoutMs: 500 });
	await tick();
	links[0].fire("error");
	assert.equal(await refused, false);
	assert.ok(
		calls.some((c) => c.includes("family=Probe+Refused") && c.endsWith("[no-cors]")),
		"a no-cors request tells a refusal (any answer) from a lost network (a throw)",
	);
	assert.equal(fontProblem("Probe Refused"), "unknown");

	(globalThis as Record<string, unknown>).fetch = async () => {
		throw new TypeError("offline");
	};
	const lost = ensureWebFont("Probe Lost", { timeoutMs: 500 });
	await tick();
	links[1].fire("error");
	assert.equal(await lost, false);
	assert.equal(fontProblem("Probe Lost"), undefined, "a font that was not reached is worth another try");

	assert.equal(await ensureWebFont("Clear Sans"), false);
	const warning = fontsMissingWarning(["Probe Lost", "Probe Refused", "Clear Sans"]);
	assert.match(warning, /Could not load the font: Probe Lost\. The render finished.*Run it again to retry/);
	assert.match(warning, /Unknown font: Probe Refused\. No font by that name is on Google Fonts/);
	assert.match(warning, /trying again will not change that/);
	assert.match(warning, /Clear Sans: ShotStack's own font, which has no copy on Google Fonts/);
	assert.ok(!/Run it again[^.]*Probe Refused/.test(warning));
	assert.match(fontsMissingWarning(["Probe Lost"], "export"), /The export goes ahead.*Export again to retry/);

	// A refused name that later loads (a typo fixed, a font added) is no longer unknown.
	const back = ensureWebFont("Probe Refused", { weights: [400], timeoutMs: 500 });
	await tick();
	links[links.length - 1].fire("load");
	assert.equal(await back, true);
	assert.equal(fontProblem("Probe Refused"), undefined);
});

test("a paused preview is told once when fonts stop arriving, and not after it unsubscribes", async () => {
	const { fireFonts } = installFakeDocument();
	let calls = 0;
	const off = onFontsSettled(() => {
		calls++;
	}, 20);
	fireFonts("loadingdone");
	fireFonts("loadingdone");
	(globalThis as { document: { dispatchEvent(e: { type: string }): boolean } }).document.dispatchEvent({
		type: FONTS_READY_EVENT,
	});
	assert.equal(calls, 0, "debounced");
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(calls, 1, "one redraw for the burst");
	off();
	fireFonts("loadingdone");
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(calls, 1);

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	const effect = preview.slice(preview.indexOf("onFontsSettled(() => {"));
	assert.ok(
		effect.indexOf("if (!isPlayingRef.current)") > 0 &&
			effect.indexOf("if (!isPlayingRef.current)") < effect.indexOf("renderFrameDirectlyRef.current(playheadPositionRef.current)") &&
			effect.indexOf("renderFrameDirectlyRef.current(playheadPositionRef.current)") < effect.indexOf("[],"),
		"the editor draws the paused frame again, from an effect that unsubscribes when it unmounts",
	);
});

// ── Fonts inside SVG and HTML graphics ──────────────────────────────────────
//
// An SVG image is a document of its own: it sees installed fonts, never the
// page's web fonts. Graphics drew their text in a fallback everywhere, and an
// HTML clip baked the fallback into its PNG.

import {
	bakedMarkupFontsMissing,
	embedMarkupFonts,
	faceCovers,
	htmlClipMarkup,
	htmlRasterFontCss,
	MARKUP_FONT_BYTES_CAP,
	markupFontsVersion,
	markupFontUse,
	parseUnicodeRange,
	prepareMarkupFonts,
} from "../lib/fonts/markup-fonts";
import { ensureCustomFont, FONTS_READY_EVENT } from "../lib/fonts/web-fonts";
import { embedSvgFonts } from "../packages/actioneditor-core/src/graphics/svg-font-embed";

test("a graphic's markup is read for the families, weights, slope and text it draws", () => {
	const svg = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">
		<style><![CDATA[ .t { font-family: "Probe Head", serif; font-weight: 800 } ]]></style>
		<text class="t" font-family="&quot;Probe Attr&quot;, sans-serif">Caf&#233; &amp; Co</text>
		<text style="font: italic 600 24px/1.2 'Probe Short', Arial">Привет</text>
		<text font-family="sans-serif">generic</text>
		<text font-family="var(--x)">var</text>
		<!-- <text font-family="Probe Comment">no</text> -->
	</svg>`;
	const use = markupFontUse(svg);
	assert.deepEqual(use.families, ["Probe Attr", "Probe Head", "Probe Short"]);
	assert.deepEqual(use.weights, [400, 600, 800]);
	assert.equal(use.italic, true);
	assert.ok(use.text.includes("Café & Co") && use.text.includes("Привет"), "entities decoded, tags gone");
	assert.ok(!use.text.includes("font-family") && !use.text.includes("no"), "style and comments are not text");
	const html = markupFontUse("<style>h1{font-family:Probe Html}</style><h1>Big <em>news</em></h1>");
	assert.deepEqual(html.families, ["Probe Html"]);
	assert.deepEqual(html.weights, [400, 700], "a heading is bold without saying so");
	assert.equal(html.italic, true);

	assert.deepEqual(parseUnicodeRange("U+0000-00FF, U+0131, U+4??"), [
		[0, 0xff],
		[0x131, 0x131],
		[0x400, 0x4ff],
	]);
	assert.equal(faceCovers("U+0400-045F", ["H".codePointAt(0) ?? 0]), false);
	assert.equal(faceCovers("U+0400-045F", ["П".codePointAt(0) ?? 0]), true);
	assert.equal(faceCovers(undefined, [1]), true, "a face with no range holds everything");
});

test("a graphic's fonts are inlined as data: URLs, only the slices its text needs, each file fetched once", async () => {
	const { events } = installFakeDocument();
	const calls: string[] = [];
	fakeGoogle({ "Probe Ink": {}, "Probe Var": { oneFile: true }, "Open Sans": {} }, calls);
	RecordingFontFace.made = [];
	(globalThis as Record<string, unknown>).FontFace = RecordingFontFace;

	const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text font-family="Probe Ink" font-weight="bold">Hello</text></svg>';
	assert.equal(embedMarkupFonts(svg), svg, "nothing is inlined before it is ready, and nothing waits");
	const version = markupFontsVersion();
	assert.deepEqual(await prepareMarkupFonts(svg, { timeoutMs: 200 }), []);
	assert.ok(markupFontsVersion() > version, "the preview's images are made again");
	assert.ok(events.includes(FONTS_READY_EVENT), "and the paused preview is told");
	const embedded = embedMarkupFonts(svg);
	assert.ok(embedded.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style><![CDATA[@font-face{'));
	assert.ok(embedded.endsWith("<text font-family=\"Probe Ink\" font-weight=\"bold\">Hello</text></svg>"));
	const rules = embedded.match(/@font-face\{[^}]*\}/g) ?? [];
	assert.deepEqual(
		rules.map((r) => /font-weight:([^;]+)/.exec(r)?.[1]),
		["400", "700"],
		"regular and bold, the Latin slice only: Hello has no Cyrillic",
	);
	assert.ok(rules.every((r) => r.includes('font-family:"Probe Ink";src:url(data:font/woff2;base64,d09GMgECAwQ=)')));
	assert.ok(calls.includes("https://fonts.googleapis.com/css2?family=Probe+Ink:wght@400;700&display=swap"));
	assert.equal(embedSvgFonts(svg), embedded, "the engine's SVG draw inlines the same");

	// Another graphic with the same face reuses the file's data: URL.
	const other = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Probe Ink">Other</text></svg>';
	await prepareMarkupFonts(other, { timeoutMs: 200 });
	assert.equal(calls.filter((c) => c.endsWith("/probeink/400-latin.woff2")).length, 1);

	// A variable family's weights share a file: one rule with a weight range.
	const variable = '<svg xmlns="http://www.w3.org/2000/svg"><text style="font-family: Probe Var; font-weight: 700">Варя W</text></svg>';
	await prepareMarkupFonts(variable, { timeoutMs: 200 });
	const varRules = embedMarkupFonts(variable).match(/@font-face\{[^}]*\}/g) ?? [];
	assert.deepEqual(
		varRules.map((r) => [/font-weight:([^;]+)/.exec(r)?.[1], /unicode-range:([^}]+)/.exec(r)?.[1]]),
		[
			["400 700", "U+0000-00FF, U+0131"],
			["400 700", "U+0400-045F"],
		],
	);

	// A ShotStack name inlines its family's file under the name, at every weight.
	const alias = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Open Sans Bold">TITLE</text></svg>';
	assert.deepEqual(await prepareMarkupFonts(alias, { timeoutMs: 200 }), []);
	assert.match(embedMarkupFonts(alias), /font-family:"Open Sans Bold";src:url\(data:font\/woff2;base64,[^)]+\);font-weight:1 1000;font-style:normal/);
	assert.ok(calls.includes("https://fonts.googleapis.com/css2?family=Open+Sans:wght@700&display=swap"));
	assert.ok(calls.includes("https://fonts.gstatic.com/s/opensans/700-latin.woff2"), "Open Sans's 700 file");

	// A graphic with no web font, or no text, needs nothing.
	const plain = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Arial">Hi</text><rect/></svg>';
	assert.deepEqual(await prepareMarkupFonts(plain, { timeoutMs: 200 }), []);
	assert.equal(embedMarkupFonts(plain), plain);
});

test("a graphic's font that cannot be inlined is named, and why", async () => {
	installFakeDocument();
	const calls: string[] = [];
	fakeGoogle({}, calls);
	RecordingFontFace.made = [];
	(globalThis as Record<string, unknown>).FontFace = RecordingFontFace;
	const big = new Uint8Array(MARKUP_FONT_BYTES_CAP + 1);
	big.set([0x77, 0x4f, 0x46, 0x32]);
	const fetchBefore = (globalThis as { fetch: (url: string, init?: { mode?: string }) => Promise<unknown> }).fetch;
	(globalThis as Record<string, unknown>).fetch = async (url: string, init?: { mode?: string }) =>
		url === "https://templates.example/huge.woff2" ? { ok: true, arrayBuffer: async () => big.buffer } : fetchBefore(url, init);

	assert.equal(await ensureCustomFont({ family: "Probe Huge", src: "https://templates.example/huge.woff2" }, 200), true);
	const huge = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Probe Huge">漢字</text></svg>';
	assert.deepEqual(await prepareMarkupFonts(huge, { timeoutMs: 200 }), ["Probe Huge"]);
	assert.equal(fontProblem("Probe Huge"), "too-large");
	assert.match(fontsMissingWarning(["Probe Huge"]), /Probe Huge: too large to put inside an SVG or HTML graphic/);
	assert.equal(embedMarkupFonts(huge), huge, "drawn in the fallback rather than a frame-sized font file");

	const shotstack = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Uni Neue Bold">Hi</text></svg>';
	assert.deepEqual(await prepareMarkupFonts(shotstack, { timeoutMs: 200 }), ["Uni Neue Bold"]);
	assert.equal(fontProblem("Uni Neue Bold"), "shotstack");

	const nowhere = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Probe Nowhere">Hi</text></svg>';
	assert.deepEqual(await prepareMarkupFonts(nowhere, { timeoutMs: 30 }), ["Probe Nowhere"]);

	// An HTML clip is baked into a PNG as the template opens: what it lacked is
	// named on every render of a project with that clip, and of no other (an
	// editor-box page opens one template after another).
	const bakedCss = "p { font-family: 'Probe Baked' }";
	assert.equal(await htmlRasterFontCss("<p>Hi</p>", bakedCss, 30), "");
	assert.deepEqual(bakedMarkupFontsMissing([htmlClipMarkup("<p>Hi</p>", bakedCss)]), ["Probe Baked"]);
	assert.deepEqual(bakedMarkupFontsMissing([htmlClipMarkup("<p>Other</p>", "")]), [], "another template's render does not name it");
	// Baked again once the font can be had, the clip has it and is no longer named.
	fakeGoogle({ "Probe Baked": {} }, calls);
	assert.match(await htmlRasterFontCss("<p>Hi</p>", bakedCss, 200), /font-family:"Probe Baked";src:url\(data:font\/woff2;base64,/);
	assert.deepEqual(bakedMarkupFontsMissing([htmlClipMarkup("<p>Hi</p>", bakedCss)]), []);
});

test("SVG and HTML graphics are drawn with their fonts inlined, in the preview, renders and baked HTML", () => {
	const engine = read("packages/actioneditor-core/src/graphics/graphics-engine.ts");
	const renderSvg = engine.slice(engine.indexOf("private async renderSVG("), engine.indexOf("private renderSVGDraw("));
	assert.ok(renderSvg.includes("await this.svgImage(embedSvgFonts(svgContent))"), "the engine's SVG draw inlines the fonts");
	assert.ok(!renderSvg.includes("this.loadImage(url)"), "and makes the image once per markup, not once per frame");
	assert.ok(engine.includes("this.svgImages.clear();"), "the kept images go with the rest of the cache");

	const preview = read("packages/actioneditor-editor/editor/preview/canvas-renderers.ts");
	assert.match(
		preview,
		/const cacheKey = `\$\{svgClip\.id\}\|\$\{markupFontsVersion\(\)\}`;/,
		"the preview's image is made again when fonts are ready",
	);
	assert.ok(preview.includes("embedMarkupFonts(svgContent, { prepare: true })"));

	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /await drawHtmlClips\(/, "the editor's open draws them");
	const drawing = read("lib/editor/html-clip-raster.ts");
	const raster = drawing.slice(drawing.indexOf("const plate = solidHtmlPlateColor("));
	assert.ok(
		raster.indexOf("htmlRasterFontCss(htmlStr, cssStr)") > 0 &&
			raster.indexOf("htmlRasterFontCss(htmlStr, cssStr)") < raster.indexOf("rasterizeSvgBlobToPng(url, w, h)") &&
			/<style>\$\{fontCss\}\$\{cssStr\}<\/style>/.test(raster),
		"an HTML clip's PNG is drawn with its fonts inlined",
	);

	const live = read("lib/fonts/render-fonts.ts");
	const fn = live.slice(live.indexOf("export async function ensureLiveProjectFonts("), live.indexOf("export async function ensureTemplateFonts("));
	assert.ok(fn.includes("graphicsEngine") && fn.includes(".getAllSVGClips()"), "a render reads the SVG graphics the engine will draw");
	assert.ok(fn.indexOf("graphicTextClips(markups)") < fn.indexOf("prepareMarkupFonts(markup, opts)"), "loads their families, then inlines them");
	assert.ok(
		fn.includes("bakedMarkupFontsMissing(htmlClipMarkups(open))"),
		"and names what the project's own HTML clips were baked without",
	);
	assert.ok(
		live.includes("const html = htmlClipMarkups(project);") && live.includes("graphicTextClips(html)"),
		"opening a template loads the fonts its HTML clips name, from the markup the bake and the render use",
	);
});

test("a template open loads the families its HTML clips name", async () => {
	const { links } = installFakeDocument();
	const pending = ensureTemplateFonts(
		{
			_shotstack: { htmlClipData: { a: { html: "<p>Hello</p>", css: "p { font-family: 'Probe Html Clip'; font-weight: 300 }" } } },
			timeline: { subtitles: [] },
		},
		{ timeoutMs: 200 },
	);
	const link = await until(() => links.find((l) => l.dataset.webFont === "Probe Html Clip"));
	assert.ok(link?.href.includes("wght@300;400;700"), "at the weights the HTML uses");
	link?.fire("load");
	assert.deepEqual(await pending, []);
});

// ── The Generate panel names the fonts each video went without ──────────────

import * as ReactModule from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GenerateFontNotices } from "../packages/actioneditor-editor/editor/generate/GenerateFontNotices";
import { readSource } from "./helpers/read-source";

const { createElement } = ReactModule;
// tsx compiles files the root tsconfig excludes (packages/actioneditor-editor) with
// the classic JSX transform, which calls the global React; Next uses react-jsx.
(globalThis as Record<string, unknown>).React = ReactModule;

test("a Generate run keeps each video's missing fonts and the panel shows them", () => {
	const run = read("packages/actioneditor-editor/editor/generate/use-generate-run.ts");
	assert.ok(run.includes("fontsMissing: exported.fontsMissing ?? []"), "renderAndUpload keeps what the export named");
	assert.ok(run.includes("...(fontsMissing.length > 0 ? { fontsMissing } : {}),"), "the row's result carries it");
	assert.ok(run.includes("{ fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }"), "and so does the MCP result");
	assert.ok(read("packages/actioneditor-editor/editor/BulkGenerateSection.tsx").includes("<GenerateFontNotices results={results} />"));

	const row = { jobIndex: 1, templateId: "t1", values: {}, videoUrl: "https://v/1.mp4" };
	assert.equal(renderToStaticMarkup(createElement(GenerateFontNotices, { results: [{ ...row, jobLabel: "Row 1 · 9:16" }] })), "");
	const html = renderToStaticMarkup(
		createElement(GenerateFontNotices, {
			results: [
				{ ...row, jobLabel: "Row 1 · 9:16", fontsMissing: ["Probe Lost"] },
				{ ...row, jobIndex: 2, jobLabel: "Row 2 · 9:16" },
			],
		}),
	);
	assert.match(html, /Row 1 · 9:16: Probe Lost drawn in a fallback font/);
	assert.ok(!html.includes("Row 2"));
	assert.match(html, /Could not load the font: Probe Lost/);
});
