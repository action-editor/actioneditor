/**
 * The editor on phones: guests get the live editor at phone widths (editing
 * and export in the tab), browsers without WebCodecs or WebGL keep the
 * poster, and a model loads in a phone's tab only when its browser can hold
 * it (lib/device/local-ai-fit.ts; the table is test/local-ai-fit.test.ts). A larger
 * one is refused before it downloads with a line naming it and both sizes,
 * and a guest is offered the cloud after that line, never instead of it.
 *
 * canRunLiveEditor and the phone gate run against a stubbed window, document
 * and navigator; the wiring inside React components is checked at the source
 * level, like guest-editor.test.ts.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canRunLiveEditor } from "../components/action-editor-backdrop/can-run-live-editor";
import { setEditorSessionMode } from "../lib/editor/session";
import { CLOUD_OPTION_LINE, DeviceRefusedError } from "../lib/browser-ai/device-refused";
import { _resetSiteGpuOfferForTests } from "../packages/actioneditor-editor/services/site-gpu-offer";
import { phoneNeedsCloud, phoneRefusal, phoneRefusedMessage, refuseOnPhone } from "../lib/device/phone-local-ai";
import { useNotificationStore } from "../packages/actioneditor-editor/stores/notification-store";
import { SIGNUP_COPY, UPGRADE_REQUIRED_EVENT, upgradeFromBody } from "../lib/plan/upgrade-offers";
import { readSource } from "./helpers/read-source";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const ANDROID =
	"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";

interface FakeDevice {
	width: number;
	videoDecoder?: boolean;
	webgl?: boolean;
	reducedMotion?: boolean;
	userAgent?: string;
	/** navigator.deviceMemory, where the browser gives one (Chrome). */
	deviceMemory?: number;
	events?: Event[];
}

/** Run `fn` with a browser-like window, document and navigator, then put the real globals back. */
function withDevice<T>(device: FakeDevice, fn: () => T): T {
	const g = globalThis as unknown as Record<string, unknown>;
	const saved = {
		window: Object.getOwnPropertyDescriptor(globalThis, "window"),
		document: Object.getOwnPropertyDescriptor(globalThis, "document"),
		navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
	};
	const win: Record<string, unknown> = {
		matchMedia: (query: string) => {
			const max = /\(max-width:\s*(\d+)px\)/.exec(query);
			if (max) return { matches: device.width <= Number(max[1]) };
			if (/prefers-reduced-motion:\s*reduce/.test(query)) return { matches: device.reducedMotion === true };
			return { matches: false };
		},
		dispatchEvent: (event: Event) => {
			device.events?.push(event);
			return true;
		},
	};
	if (device.videoDecoder !== false) win.VideoDecoder = class {};
	const doc = {
		createElement: () => ({ getContext: () => (device.webgl === false ? null : {}) }),
	};
	const nav = {
		userAgent: device.userAgent ?? MAC,
		maxTouchPoints: 0,
		...(device.deviceMemory ? { deviceMemory: device.deviceMemory } : {}),
	};
	Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
	Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
	Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
	try {
		return fn();
	} finally {
		for (const key of ["window", "document", "navigator"] as const) {
			const d = saved[key];
			if (d) Object.defineProperty(globalThis, key, d);
			else delete g[key];
		}
	}
}

test("a phone gets the live editor only when the caller allows phones", () => {
	const phone = { width: 390 };
	assert.equal(withDevice(phone, () => canRunLiveEditor()), false, "the sign-up backdrop keeps the poster");
	assert.equal(withDevice(phone, () => canRunLiveEditor({ allowReducedMotion: true })), false);
	assert.equal(withDevice(phone, () => canRunLiveEditor({ allowReducedMotion: true, allowPhones: true })), true);
	assert.equal(withDevice({ width: 1440 }, () => canRunLiveEditor()), true, "a desktop is unchanged");
	// Reduced motion still decides for a caller that does not allow it.
	assert.equal(withDevice({ width: 390, reducedMotion: true }, () => canRunLiveEditor({ allowPhones: true })), false);
	assert.equal(withDevice({ width: 1440 }, () => canRunLiveEditor({ allowPhones: true })), true);
});

test("without video decoding or WebGL a phone keeps the poster, even with allowPhones", () => {
	const opts = { allowReducedMotion: true, allowPhones: true };
	assert.equal(withDevice({ width: 390, videoDecoder: false }, () => canRunLiveEditor(opts)), false);
	assert.equal(withDevice({ width: 390, webgl: false }, () => canRunLiveEditor(opts)), false);
	assert.equal(withDevice({ width: 1440, videoDecoder: false }, () => canRunLiveEditor(opts)), false);
	// And on the server there is no device at all.
	assert.equal(canRunLiveEditor(opts), false);
});

test("the mobile sign-up copy names the phone and what a free account keeps, no cloud credits, and claims no cloud-only phone", () => {
	assert.match(SIGNUP_COPY.mobile, /phone/);
	assert.match(SIGNUP_COPY.mobile, /A free account keeps your work, so you can open it on a computer\./);
	// The Free plan stopped advertising cloud credits on 2026-12-11.
	assert.doesNotMatch(SIGNUP_COPY.mobile, /credit/);
	assert.doesNotMatch(SIGNUP_COPY.mobile, /run on our servers|in the cloud/);
	assert.deepEqual(upgradeFromBody({ upgrade: { feature: "cloud_compute", signup: { reason: "mobile" } } }), {
		feature: "cloud_compute",
		signup: { reason: "mobile" },
	});
	// The guest analytics route accepts every reason the copy has.
	assert.match(src("app/api/guest/events/route.ts"), /body\.reason in SIGNUP_COPY/);
	// The dialog shows the copy for whatever reason it was opened with.
	assert.match(src("components/feature-upgrade-dialog.tsx"), /\$\{signupCopy\(signup\.reason\)\}/);
	// A cloud prompt that brings its own detail shows that alone: the detail already says it needs an account.
	assert.match(src("components/feature-upgrade-dialog.tsx"), /signup\.detail && signup\.reason === "cloud"\s*\? signup\.detail/);
	assert.match(src("components/feature-upgrade-dialog.tsx"), /: SIGNUP_COPY\[reason\];/);
});

test("the phone gate: a guest's phone runs what its browser can hold and is told why before a larger model downloads; an account keeps its routing", async () => {
	const signups = (events: Event[]) =>
		events.map((e) => (e as CustomEvent<{ feature: string; signup?: { reason: string; detail?: string } }>).detail);
	const notices = () => useNotificationStore.getState().notifications;
	const tick = () => new Promise((r) => setTimeout(r, 30));
	useNotificationStore.getState().clearAll();
	setEditorSessionMode("guest");
	try {
		const iphone = { width: 390, userAgent: IPHONE };
		const whisperLine =
			"Speech recognition (Whisper) needs about 700 MB of memory; this phone's browser allows about 200 MB.";
		// A site whose cloud is not open to a free account promises none: the reason alone, with no sign-up button.
		_resetSiteGpuOfferForTests("nobody", "nobody");
		assert.equal(withDevice(iphone, () => phoneRefusedMessage("whisper")), whisperLine);
		assert.equal(withDevice(iphone, () => phoneNeedsCloud("whisper")), true);
		for (let i = 0; i < 100 && !notices().some((n) => n.title === whisperLine); i++) await tick();
		const plain = notices().find((n) => n.title === whisperLine);
		assert.ok(plain, "the reason is still shown");
		assert.equal(plain?.message, undefined);
		assert.equal(plain?.action, undefined);
		useNotificationStore.getState().clearAll();
		// A site that offers it to everyone.
		_resetSiteGpuOfferForTests("everyone", "everyone");
		// An iPhone holds the small translation model, not Whisper.
		assert.equal(withDevice(iphone, () => phoneRefusal("translate")), null);
		assert.equal(withDevice(iphone, () => phoneRefusal("whisper")), whisperLine);
		// A line the caller shows itself ends with the cloud, as an option.
		assert.equal(withDevice(iphone, () => phoneRefusedMessage("whisper")), `${whisperLine} ${CLOUD_OPTION_LINE}`);
		assert.throws(
			() => withDevice(iphone, () => refuseOnPhone("talking-portrait")),
			(err: unknown) =>
				err instanceof DeviceRefusedError &&
				/^The talking-portrait models needs? about 1\.2 GB of memory; this phone's browser allows about 200 MB\. A free account/.test(err.message),
		);

		// An entry point with no line of its own: the reason first, Sign up free as a button
		// after it, and no sign-up prompt.
		const events: Event[] = [];
		assert.equal(withDevice({ ...iphone, events }, () => phoneNeedsCloud("whisper")), true);
		assert.equal(events.length, 0, "the sign-up prompt does not open on its own");
		// The notice arrives after a lazy import: wait for it, not for a fixed time (a busy
		// machine can take longer than one tick).
		for (let i = 0; i < 100 && !notices().some((n) => n.title === whisperLine); i++) await tick();
		const notice = notices().find((n) => n.title === whisperLine);
		assert.ok(notice, "a notice names the model and both sizes");
		assert.equal(notice?.message, CLOUD_OPTION_LINE);
		assert.equal(notice?.action?.label, "Sign up free");
		const clicked: Event[] = [];
		withDevice({ ...iphone, events: clicked }, () => notice?.action?.onClick());
		assert.equal(clicked[0]?.type, UPGRADE_REQUIRED_EVENT);
		assert.deepEqual(signups(clicked), [{ feature: "cloud_compute", signup: { reason: "device", detail: whisperLine } }]);
		useNotificationStore.getState().clearAll();

		// An Android phone with 4 GB holds Whisper, Kokoro, CLIP and the vision index, not the
		// Director's language model.
		const android4 = { width: 412, userAgent: ANDROID, deviceMemory: 4 };
		for (const model of ["whisper", "kokoro", "clip", "vision-index", "translate"] as const) {
			assert.equal(withDevice(android4, () => phoneRefusal(model)), null, model);
		}
		assert.match(
			withDevice(android4, () => phoneRefusal("director-llm")) ?? "",
			/^The AI Director's language model needs about 2\.8 GB of memory; this phone's browser allows about 1 GB\.$/,
		);

		// A computer, and a narrow desktop window, are not limited here.
		const desktop: Event[] = [];
		assert.equal(withDevice({ width: 1440, userAgent: MAC, events: desktop }, () => phoneNeedsCloud("director-llm")), false);
		assert.equal(withDevice({ width: 390, userAgent: MAC }, () => phoneRefusal("vlm")), null, "a narrow desktop window is not a phone");
		await tick();
		assert.equal(desktop.length + notices().length, 0, "a computer runs the model and asks nothing");
	} finally {
		setEditorSessionMode("account");
		useNotificationStore.getState().clearAll();
	}
	// An account's phone keeps its cloud routing: no local model, no prompt, no notice.
	const account: Event[] = [];
	assert.equal(withDevice({ width: 390, userAgent: IPHONE, events: account }, () => phoneNeedsCloud("translate")), true);
	assert.equal(
		withDevice({ width: 390, userAgent: ANDROID, deviceMemory: 8 }, () => phoneRefusal("whisper")),
		"Speech recognition (Whisper) does not run in a phone's browser.",
	);
	await tick();
	assert.equal(account.length + notices().length, 0, "an account's phone work goes to the cloud by its own routing");
	// On the server there is no phone.
	assert.equal(phoneNeedsCloud("whisper"), false);
});

test("the guest page runs the editor on phones, as a guest from the start, with the guard before the device decision", () => {
	const page = src("components/guest-editor/guest-editor-page.tsx");
	assert.match(page, /canRunLiveEditor\(\{ allowReducedMotion: true, allowPhones: true \}\)/);
	// A guest during the first client render (BrowserAiBoot's effect runs before the page's),
	// and again at the top of the mount effect: mode, then guard, then the device decision.
	assert.match(page, /if \(typeof window !== "undefined"\) setEditorSessionMode\("guest"\);/);
	assert.match(
		page,
		/useEffect\(\(\) => \{[\s\S]{0,200}setEditorSessionMode\("guest"\);\s*const uninstall = installGuestFetchGuard\(\);\s*setDevice\(canRunLiveEditor\(/,
	);
	// A dark loader instead of a blank page while the device is unknown.
	assert.match(page, /if \(device === "unknown"\) return <GuestEditorLoading \/>;/);
	assert.match(page, /\{t\("loading"\)\}/);
	assert.match(src("lib/i18n/messages/en/guest.json"), /"loading": "Loading the editor…"/);
	assert.match(page, /backgroundColor: STANDALONE_DARK\.page/);
	// The poster now means a browser without WebCodecs or WebGL, not a phone.
	assert.match(src("lib/i18n/messages/en/guest.json"), /"cannotRun": "This browser cannot run the editor: it needs video decoding and WebGL\."/);
	assert.doesNotMatch(page, /needs a desktop browser/);
	// The phone strip sits above the editor, inside the page's flex column.
	assert.match(page, /<PhoneGuestStrip \/>\s*<GuestEditor templateId=\{templateId\} \/>/);
	// The login backdrop is a demo behind the card: phones keep the poster there.
	assert.match(src("components/action-editor-backdrop/index.tsx"), /if \(!canRunLiveEditor\(\)\) return;/);
});

test("the phone strip says what runs on this device, by its user agent only, and survives storage that throws", () => {
	const strip = src("components/guest-editor/phone-guest-strip.tsx");
	assert.match(strip, /export const PHONE_GUEST_STRIP_KEY = "ec_phone_guest_strip_dismissed";/);
	// The device's own line (lib/device/local-ai-fit.ts), never the window's width.
	assert.match(strip, /localDeviceParts\(currentLocalDevice\(\), \{ videoEncoder: typeof VideoEncoder !== "undefined" \}\)/);
	assert.doesNotMatch(strip, /matchMedia|max-width/);
	assert.doesNotMatch(strip, /run in the cloud —|Rendering and AI run/);
	// Sign up free only after the models that are too large, as an option.
	assert.match(strip, /\{line\.tooLarge\.length \? \(/);
	assert.match(strip, /href=\{guestSignInHref\(\)\}/);
	assert.match(strip, /aria-label=\{t\("dismiss"\)\}/);
	// Every storage touch is wrapped: Safari private mode throws.
	const touches = strip.match(/window\.localStorage\.(get|set)Item/g) ?? [];
	assert.equal(touches.length, 2);
	assert.equal((strip.match(/try \{\s*(return Boolean\()?window\.localStorage\./g) ?? []).length, 2);
});

test("a phone skips the 4K encode probe on page load", () => {
	const probe = src("lib/browser-ai/device-probe.ts");
	assert.match(probe, /const isMobile = isMobileBrowser\(\);/);
	assert.match(probe, /if \(!isMobile\) \{\s*try \{\s*const ceiling = await core\.getEncodeCeiling\(1920, 1080\);/);
	// Every reader of maxEncodeShortSide treats it as optional.
	assert.match(probe, /maxEncodeShortSide: number \| null;/);
	assert.match(src("app/(workspace)/workspace/media/components/use-page-presence.ts"), /if \(probe\.maxEncodeShortSide\) \{/);
	assert.match(src("lib/mcp/device-capability-routing.ts"), /maxEncodeShortSide\?: number;/);
});

test("every in-tab model entry point a phone can reach asks the phone gate for its own model before loading", () => {
	// Whisper and the voice model, for a guest (an account keeps its path).
	assert.match(src("components/transcribe-button.tsx"), /if \(!getEditorHost\(\)\.compute\.cloud && phoneNeedsCloud\("whisper"\)\) return;/);
	assert.match(
		src("packages/actioneditor-editor/services/caption-generation.ts"),
		/const phoneRefused = !getEditorHost\(\)\.compute\.cloud \? phoneRefusedMessage\("whisper"\) : null;\s*if \(phoneRefused\) throw new DeviceRefusedError\(phoneRefused\);/,
	);
	assert.match(src("packages/actioneditor-editor/services/voiceover-jobs.ts"), /if \(!getEditorHost\(\)\.compute\.cloud && phoneNeedsCloud\("kokoro"\)\) return;/);
	// Dictation asks before the browser's microphone prompt, not after recording.
	assert.match(
		src("packages/actioneditor-editor/hooks/useVoiceDictation.ts"),
		/if \(!getEditorHost\(\)\.compute\.cloud && phoneNeedsCloud\("whisper"\)\) return;[\s\S]*navigator\.mediaDevices\.getUserMedia/,
	);
	// Social copy after an export: Whisper (when the words are not known) and the writing model.
	assert.match(
		src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx"),
		/const refused = !getEditorHost\(\)\.compute\.cloud\s*\? \(\(known \? null : phoneRefusedMessage\("whisper"\)\) \?\? phoneRefusedMessage\("writing-llm"\)\)\s*: null;\s*if \(refused\) \{\s*setLocalError\(refused\);\s*return;/,
	);
	// The language model and talking portraits: each by its own size. Local motion loads no model.
	assert.match(src("lib/ai-director/director-complete.ts"), /const refusal = phoneRefusedMessage\("director-llm"\);/);
	assert.doesNotMatch(src("packages/actioneditor-editor/services/browser-i2v/client.ts"), /phoneRefusedMessage|acquireBrowserAi|new Worker/);
	assert.match(
		src("packages/actioneditor-editor/services/browser-talking-portrait/client.ts"),
		/const phoneRefused = phoneRefusedMessage\("talking-portrait"\);\s*if \(phoneRefused\) return \{ ok: false/,
	);
	// The vision index and the CLIP query embedding.
	assert.match(
		src("packages/actioneditor-editor/editor/use-source-vision.ts"),
		/const phoneRefused = local\.length > 0 && !opts\.speakers \? phoneRefusedMessage\("vision-index"\) : null;/,
	);
	assert.match(src("packages/actioneditor-editor/services/local-vision.ts"), /if \(phoneRefusal\("clip"\)\) return null;/);
	// Translation by the pair's own model; an account on a phone still takes the server's answer.
	assert.match(
		src("lib/translate/text.ts"),
		/phoneRefusedMessage\(\s*\(translationRoute\(input\.source, input\.target\) \?\? \[\]\)\.some\(\s*\(leg\) => planTranslation\(leg\.source, leg\.target\)\?\.kind === "m2m100",\s*\)\s*\? "translate-m2m100"\s*: "translate",\s*\)/,
	);
	assert.match(src("lib/translate/text.ts"), /const tabCan = cloud \? !isMobileBrowser\(\) && \(await canTranslateInTab\(source, target\)\) : await canTranslateInTab\(source, target\);/);
	// An account on a phone gets no tab fallback: the tab is not a step when it cannot translate.
	assert.match(src("lib/translate/text.ts"), /workPlan\("translation", \{ deviceCan: tabCan, cloud \}\)/);
	// No guest-facing line says a phone's rendering or AI runs on our servers.
	for (const file of [
		"lib/device/phone-local-ai.ts",
		"lib/translate/text.ts",
		"lib/ai-director/director-complete.ts",
		"packages/actioneditor-editor/editor/AccountHub.tsx",
		"packages/actioneditor-editor/services/cards-work.ts",
	]) {
		assert.doesNotMatch(src(file), /runs on our servers on a phone|Rendering and AI run on our servers|"mobile" : "device"/, file);
	}
});

test("a phone exports like a computer: no wall, its own encoder's sizes, and a plain line when it has no video encoder", () => {
	const toolbar = src("packages/actioneditor-editor/editor/Toolbar.tsx");
	// The menu opens on every device; the probe and the caps run as on a computer.
	assert.match(toolbar, /onOpenChange=\{setIsExportOpen\}/);
	assert.doesNotMatch(toolbar, /phoneNeedsCloud/);
	assert.match(toolbar, /getEncodeCeiling\(project\.settings\.width, project\.settings\.height\)/);
	assert.match(toolbar, /const oneClickWritten = planVideoExportCap\(\{/);
	// No video encoder: say so and what still exports; a guest gets the cloud as an option.
	assert.match(toolbar, /typeof VideoEncoder === "undefined" \|\| \(ceiling\?\.measured === true && ceiling\.maxShortSide <= 0\)/);
	assert.match(
		toolbar,
		/else if \(request\.kind === "video" && !getEditorHost\(\)\.compute\.cloud && noVideoEncoderHere\(ceiling\)\) \{\s*setExportState\(\(prev\) => \(\{ \.\.\.prev, error: noVideoEncoderLine \}\)\);\s*offerCloudToGuest\(noVideoEncoderLine\);\s*return;/,
	);
	assert.match(toolbar, /const noVideoEncoderLine = t\("exportRun\.noVideoEncoder"\);/);
	assert.match(src("lib/i18n/messages/en/toolbar.json"), /A still image, a GIF and the audio still export here\./);
	// Past the encoder, a guest is told what fits, with the cloud as a button, not the prompt.
	assert.doesNotMatch(toolbar, /requestSignup\(/);
	// The dialog does not tell a guest about a queue or our machines.
	const dialog = src("packages/actioneditor-editor/editor/ExportDialog.tsx");
	assert.match(dialog, /\{local \? t\("size\.tagLocal"\) : onSpace \? t\("size\.tagSpace"\) : noCloud \? t\("size\.tagGuest"\) : t\("size\.tagQueued"\)\}/);
	assert.match(dialog, /t\("size\.guestCeiling", \{ shortSide: ceiling\.maxShortSide \}\)/);
	const exportMessages = src("lib/i18n/messages/en/exportMenu.json");
	assert.match(exportMessages, /"tagLocal": "Faster Generation"/);
	assert.match(exportMessages, /"tagGuest": "Needs an account"/);
	assert.match(exportMessages, /"tagQueued": "Queued render"/);
	assert.match(exportMessages, /"guestCeiling": "This device encodes up to \{shortSide\}p, here in the browser\./);
});

test("the guest Director renders the open project in the tab and never posts to the server", () => {
	const director = src("lib/ai-director/run-mcp-tool.ts");
	assert.match(director, /const yieldsToJob = YIELD_TO_JOB\.has\(tool\) && getEditorHost\(\)\.director\.accountTools;/);
	// The guest's fallback is the reason, before the request is ever built.
	assert.match(
		director,
		/if \(!getEditorHost\(\)\.director\.accountTools\) \{[\s\S]{0,200}const detail = guestToolUnavailable\(tool\);\s*return \{ ok: false, summary: detail, detail \};\s*\}\s*const res = await fetch\("\/api\/mcp\/invoke"/,
	);
	// The render handlers take no experience; a guest's is the guest editor's context.
	const handlers = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /if \(!getEditorHost\(\)\.storage\.account\) return GUEST_EDITOR_CONTEXT;/);
	for (const name of ["editorRenderGif", "editorExportVideo", "editorExportAudio", "editorRenderPreview"]) {
		assert.match(handlers, new RegExp(`const ${name}: McpRelayHandler = async \\(args, onProgress\\) => \\{\\s*const context = await openProjectRenderContext\\(\\);`), name);
	}
	// Its files are saved to this computer, not uploaded; a preview still stays in the page.
	const ops = src("packages/actioneditor-editor/services/mcp-export-ops.ts");
	assert.equal((ops.match(/!getEditorHost\(\)\.storage\.account\s*\?\s*await keepGuestRender\(/g) ?? []).length, 3);
	assert.match(ops, /savedTo: "this computer" as const,/);
	assert.match(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"), /if \(!getEditorHost\(\)\.storage\.account\) \{\s*\/\/ A guest has no account to upload to: the still stays in this page\.\s*imageUrl = URL\.createObjectURL\(blob\);/);
});
