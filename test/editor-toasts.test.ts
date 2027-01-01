/**
 * The editor's toasts. ToastContainer was never mounted, so every toast.* call
 * in the editor (a file with no sound, a font that did not load, a ripple
 * delete with nothing to delete) went into a store that nothing drew. Mounting
 * it showed the other half: messages raised over and over (a trim drag past
 * the end, the Browser AI monitor, the recorder's close poll) stacked a new
 * toast each time. The store now refreshes a toast that is already up, keys
 * the repeating ones, holds a monitor's to one a minute and caps how many show.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
	MAX_VISIBLE_NOTIFICATIONS,
	toast,
	useNotificationStore,
} from "../packages/actioneditor-editor/stores/notification-store";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const up = () => useNotificationStore.getState().notifications;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The store's timers would hold the run open.
afterEach(() => useNotificationStore.getState().clearAll());

test("the same toast raised again while it is up is one toast, with its countdown restarted", async () => {
	const first = toast.error("No sound in this file", "memo.mp4 has no audio to put on an audio track.");
	const shownAt = up()[0].shownAt ?? 0;
	await sleep(5);
	const again = toast.error("No sound in this file", "memo.mp4 has no audio to put on an audio track.");
	assert.equal(again, first, "the same id");
	assert.equal(up().length, 1);
	assert.ok((up()[0].shownAt ?? 0) > shownAt, "shown again from now");

	// Another file is another toast.
	toast.error("No sound in this file", "screen.mp4 has no audio to put on an audio track.");
	assert.equal(up().length, 2);
});

test("a keyed toast is replaced, not stacked, and keeps its action", () => {
	let rebuilt = "";
	for (const seconds of [6, 7, 8]) {
		toast.warning(
			"That's the end of the sharpened clip",
			`Rebuild it as ${seconds}s to keep trimming.`,
			{ label: "Rebuild wider", onClick: () => { rebuilt = `${seconds}s`; } },
			{ key: "extend-offer:clip-1" },
		);
	}
	assert.equal(up().length, 1);
	assert.equal(up()[0].message, "Rebuild it as 8s to keep trimming.");
	assert.equal(up()[0].duration, 12000, "an offer still waits 12 s to be read");
	up()[0].action?.onClick();
	assert.equal(rebuilt, "8s", "the button does what the newest text says");
});

test("a toast times out, and one closed early is gone", async () => {
	const id = useNotificationStore.getState().addNotification({ type: "info", title: "Brief", duration: 30 });
	assert.equal(up().length, 1);
	await sleep(60);
	assert.equal(up().length, 0, "gone after its duration");

	const closed = toast.success("Added to Video 1", "take.mp4");
	useNotificationStore.getState().removeNotification(closed);
	assert.equal(up().length, 0);
	assert.notEqual(closed, id);
});

test("a monitor's warning shows at most once per cooldown, even after it has been closed", async () => {
	const once = { key: "browser-ai:pressure", cooldown: 80 };
	const first = toast.warning("Browser AI", "Memory is tight.", undefined, once);
	useNotificationStore.getState().removeNotification(first);
	toast.warning("Browser AI", "Memory is tight.", undefined, once);
	assert.equal(up().length, 0, "raised again inside the cooldown: nothing");
	await sleep(100);
	toast.warning("Browser AI", "Memory is tight.", undefined, once);
	assert.equal(up().length, 1, "after the cooldown it shows again");

	// While it is up, raising it refreshes it rather than being swallowed.
	toast.warning("Browser AI", "Memory is very tight.", undefined, once);
	assert.equal(up().length, 1);
	assert.equal(up()[0].message, "Memory is very tight.");
});

test("no more than five show; confirmations give way before warnings, and a job in progress stays", () => {
	const store = useNotificationStore.getState();
	const job = store.addNotification({ type: "info", title: "Rebuilding take.mp4", duration: 0 });
	const failed = toast.error("Replace failed", "The file could not be read.");
	for (let n = 1; n <= 8; n++) toast.success(`Added to Video ${n}`, `file-${n}.mp4`);
	const ids = up().map((n) => n.id);
	assert.equal(up().length, MAX_VISIBLE_NOTIFICATIONS);
	assert.ok(ids.includes(job), "the job's toast stays until its work is done");
	assert.ok(ids.includes(failed), "the error outlives the confirmations");
	assert.deepEqual(
		up().filter((n) => n.type === "success").map((n) => n.title),
		["Added to Video 6", "Added to Video 7", "Added to Video 8"],
	);
});

test("the editor draws the toasts once, above its dialogs, in its own colours, and lets clicks through around them", () => {
	const editor = read("packages/actioneditor-editor/editor/EditorInterface.tsx");
	assert.match(editor, /import \{ ToastContainer \} from "\.\.\/Toast";/);
	// The loading screen and the editor each have one; the container itself
	// lets only the first one mounted draw.
	assert.equal(editor.match(/<ToastContainer \/>/g)?.length, 2);

	const container = read("packages/actioneditor-editor/Toast.tsx");
	assert.match(container, /createPortal\(/, "on document.body, out of the editor's stacking context");
	const region = container.slice(container.indexOf('role="region"') - 400, container.indexOf('role="region"') + 400);
	assert.match(region, /openreel-editor/, "the editor's colour tokens reach the portal");
	assert.match(region, /pointer-events-none/, "the strip around the toasts takes no clicks");
	assert.match(region, /aria-live="polite"/);
	const layer = region.match(/z-\(--(layer-[a-z-]+)\)/)?.[1];
	assert.equal(layer, "layer-toast", "the toasts sit on the toast layer");
	const tokens = readFileSync("app/theme/tokens.css", "utf8");
	const z = (name: string) => Number(tokens.match(new RegExp(`--${name}: (\\d+);`))?.[1]);
	for (const below of ["layer-modal", "layer-picker", "layer-ai-panel", "layer-menu"]) {
		assert.ok(z("layer-toast") > z(below), `the toast layer is above --${below}`);
	}
	assert.match(container, /pointer-events-auto/, "each toast takes its own clicks");
	assert.match(container, /if \(!isOwner \|\| !target\) return null;/, "one container draws, however many are mounted");
});

test("toasts open below the save-conflict banner, not over its text", () => {
	// On production the "Could not save" toast covered the end of the banner's
	// sentence: both open at the top right at the same moment.
	const banner = read("app/(workspace)/workspace/media/editor/[templateId]/template-conflict-banner.tsx");
	assert.match(banner, /export const TOP_BANNER_HEIGHT_VAR = "--editor-top-banner-bottom";/);
	assert.match(banner, /style\.setProperty\(TOP_BANNER_HEIGHT_VAR,/);
	assert.match(banner, /if \(banners\.size === 0\) \{\s*style\.removeProperty\(TOP_BANNER_HEIGHT_VAR\);/, "gone with the last banner");
	const unsaved = read("app/(workspace)/workspace/media/editor/[templateId]/unsaved-copy-banner.tsx");
	for (const source of [banner, unsaved]) {
		assert.match(source, /useTopBannerHeight\(bannerRef\);/);
		assert.match(source, /ref=\{bannerRef\}/);
	}
	const toast = read("packages/actioneditor-editor/Toast.tsx");
	assert.match(toast, /top: "calc\(max\(1rem, env\(safe-area-inset-top\)\) \+ var\(--editor-top-banner-bottom, 0px\)\)"/);
});
