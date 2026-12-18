/**
 * Which local AI models a phone's browser may load (lib/device/local-ai-fit.ts), for
 * every device class and every model: the decision a guest's phone makes
 * before anything downloads. A computer is never limited here.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	formatModelBytes,
	IOS_MODEL_ALLOWANCE,
	LOCAL_MODELS,
	type LocalDevice,
	type LocalModel,
	localDeviceLine,
	localModelBytes,
	localModelFit,
	mobileModelAllowance,
	UNKNOWN_PHONE_ALLOWANCE,
} from "../lib/device/local-ai-fit";
import { GB, MB } from "../lib/browser-ai/types";
import { isAppleMobileUserAgent, isMobileUserAgent, isTabletUserAgent } from "../lib/device/mobile";

const DEVICES: Record<string, LocalDevice> = {
	iphone: { mobile: true, ios: true, deviceMemoryGb: null },
	ipad: { mobile: true, ios: true, tablet: true, deviceMemoryGb: null },
	android4: { mobile: true, ios: false, deviceMemoryGb: 4 },
	android8: { mobile: true, ios: false, deviceMemoryGb: 8 },
	androidNoFigure: { mobile: true, ios: false, deviceMemoryGb: null },
	desktop: { mobile: false, ios: false, deviceMemoryGb: 8 },
};

test("the allowance: 200 MB on iOS, a quarter of Android's reported memory, none on a computer", () => {
	assert.equal(mobileModelAllowance(DEVICES.iphone), IOS_MODEL_ALLOWANCE);
	assert.equal(IOS_MODEL_ALLOWANCE, 200 * MB);
	assert.equal(mobileModelAllowance(DEVICES.ipad), 200 * MB, "an iPad is WebKit too");
	assert.equal(mobileModelAllowance(DEVICES.android4), 1 * GB, "the 1 GB the browser-AI budget gives a phone");
	assert.equal(mobileModelAllowance(DEVICES.android8), 2 * GB);
	assert.equal(mobileModelAllowance({ ...DEVICES.android8, deviceMemoryGb: 16 }), 2 * GB, "Chrome caps the figure at 8");
	assert.equal(mobileModelAllowance({ ...DEVICES.android4, deviceMemoryGb: 2 }), 512 * MB);
	assert.equal(mobileModelAllowance(DEVICES.androidNoFigure), UNKNOWN_PHONE_ALLOWANCE);
	assert.equal(UNKNOWN_PHONE_ALLOWANCE, 512 * MB);
	assert.equal(mobileModelAllowance(DEVICES.desktop), null);
});

test("each model's size on a phone comes from the model manager's table, GPU memory counted as memory", () => {
	const mb = (m: LocalModel) => Math.round(localModelBytes(m) / MB);
	assert.equal(mb("whisper"), 700, "Whisper small, the model the tab transcribes with");
	assert.equal(mb("kokoro"), 350);
	assert.equal(mb("clip"), 350);
	assert.equal(mb("vision-index"), 650, "OCR + detector + DINO + face embedding");
	assert.equal(mb("translate"), 110);
	assert.equal(mb("translate-m2m100"), 640);
	assert.equal(mb("talking-portrait"), 400 + 800, "the neural models it tries first");
	assert.equal(mb("vlm"), Math.round(3.5 * 1024));
	// The smallest model the Director accepts (3B+, a 4096 context), with its KV cache and runtime.
	assert.equal(formatModelBytes(localModelBytes("director-llm")), "2.8 GB");
	// A phone writes social copy with its default model (Qwen 3 0.6B) and that model's own context.
	assert.equal(formatModelBytes(localModelBytes("writing-llm")), "685 MB");
});

test("the table: what each device class may load", () => {
	// yes = loads in the tab; no = refused before it downloads.
	const expected: Record<LocalModel, Record<keyof typeof DEVICES, boolean>> = {
		whisper: { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: false, desktop: true },
		kokoro: { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: true, desktop: true },
		clip: { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: true, desktop: true },
		"vision-index": { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: false, desktop: true },
		translate: { iphone: true, ipad: true, android4: true, android8: true, androidNoFigure: true, desktop: true },
		"translate-m2m100": { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: false, desktop: true },
		"talking-portrait": { iphone: false, ipad: false, android4: false, android8: true, androidNoFigure: false, desktop: true },
		"director-llm": { iphone: false, ipad: false, android4: false, android8: false, androidNoFigure: false, desktop: true },
		// Qwen 3 0.6B is 685 MB, over the 512 MB a phone with no memory figure is allowed. Gemma 3 270M (449 MB) fit.
		"writing-llm": { iphone: false, ipad: false, android4: true, android8: true, androidNoFigure: false, desktop: true },
		vlm: { iphone: false, ipad: false, android4: false, android8: false, androidNoFigure: false, desktop: true },
	};
	assert.deepEqual(Object.keys(expected).sort(), [...LOCAL_MODELS].sort(), "every model has a row");
	for (const model of LOCAL_MODELS) {
		for (const [name, device] of Object.entries(DEVICES)) {
			assert.equal(localModelFit(device, model).ok, expected[model][name as keyof typeof DEVICES], `${model} on ${name}`);
		}
	}
});

test("a refusal names the model and both sizes", () => {
	const fit = localModelFit(DEVICES.iphone, "whisper");
	assert.equal(fit.ok, false);
	assert.equal(
		!fit.ok && fit.message,
		"Speech recognition (Whisper) needs about 700 MB of memory; this phone's browser allows about 200 MB.",
	);
	const director = localModelFit(DEVICES.android8, "director-llm");
	assert.equal(
		!director.ok && director.message,
		"The AI Director's language model needs about 2.8 GB of memory; this phone's browser allows about 2 GB.",
	);
	const tablet = localModelFit(DEVICES.ipad, "kokoro");
	assert.match(!tablet.ok ? tablet.message : "", /this tablet's browser allows about 200 MB\.$/);
	const unknown = localModelFit(DEVICES.androidNoFigure, "whisper");
	assert.match(!unknown.ok ? unknown.message : "", /allows about 512 MB\.$/);
	// A computer always fits here; its own budget decides elsewhere.
	assert.deepEqual(localModelFit(DEVICES.desktop, "vlm").ok, true);
});

test("the phone strip's line: what runs here, then what is too large", () => {
	assert.deepEqual(localDeviceLine(DEVICES.iphone, { videoEncoder: true }), {
		text: "Editing and export run on this phone. Transcription, voiceover, visual search and the AI Director need more memory than its browser allows.",
		tooLarge: true,
	});
	assert.deepEqual(localDeviceLine(DEVICES.android4, { videoEncoder: true }), {
		text: "Editing, export, transcription, voiceover and visual search run on this phone. The AI Director needs more memory than its browser allows.",
		tooLarge: true,
	});
	assert.match(localDeviceLine(DEVICES.ipad, { videoEncoder: true })?.text ?? "", /run on this tablet\./);
	assert.equal(
		localDeviceLine(DEVICES.iphone, { videoEncoder: false })?.text.startsWith(
			"Editing runs on this phone. This browser cannot encode video: still images, GIFs and audio export here.",
		),
		true,
	);
	// A computer gets no strip.
	assert.equal(localDeviceLine(DEVICES.desktop, { videoEncoder: true }), null);
});

test("the device from its user agent: iOS (iPadOS included) and tablets", () => {
	const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
	const chromeIos = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0 Mobile/15E148 Safari/604.1";
	const ipadOs = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
	const pixel = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";
	const androidTablet = "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
	assert.equal(isAppleMobileUserAgent(iphone), true);
	assert.equal(isAppleMobileUserAgent(chromeIos), true, "Chrome on iOS is WebKit");
	assert.equal(isAppleMobileUserAgent(ipadOs, 5), true, "iPadOS reports a Mac with touch");
	assert.equal(isAppleMobileUserAgent(ipadOs, 0), false, "a Mac");
	assert.equal(isAppleMobileUserAgent(pixel), false);
	assert.equal(isTabletUserAgent(iphone), false);
	assert.equal(isTabletUserAgent(ipadOs, 5), true);
	assert.equal(isTabletUserAgent(pixel), false);
	assert.equal(isTabletUserAgent(androidTablet), true);
	assert.equal(isMobileUserAgent(androidTablet), true);
});

test("a refusal is in the page's language", () => {
	const g = globalThis as { document?: unknown };
	const before = g.document;
	try {
		g.document = { documentElement: { lang: "fr" } };
		const fit = localModelFit(DEVICES.android8, "director-llm");
		assert.equal(
			!fit.ok && fit.message,
			"Le modèle de langage de l’AI Director a besoin d’environ 2,8 Go de mémoire ; le navigateur de ce téléphone en autorise environ 2 Go.",
		);
		g.document = { documentElement: { lang: "ja" } };
		const tablet = localModelFit(DEVICES.ipad, "kokoro");
		assert.equal(!tablet.ok && tablet.message, "Kokoro 音声モデルには約 350 MB のメモリが必要ですが、このタブレットのブラウザで使えるのは約 200 MB です。");
	} finally {
		g.document = before;
	}
});
