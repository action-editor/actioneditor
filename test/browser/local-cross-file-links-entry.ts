/**
 * Browser bundle entry for links across the files on this computer.
 *
 * A guest (the guest editor host, no account) with two files kept in this
 * browser's IndexedDB, each with a transcript that names the same person.
 * Mounts the real SourceFilePreviewDialog on one of them, whose Cards view
 * relates its cards to the other file's, and the real ClipRelated list of a
 * clip idea of that file. Everything below the mount is the production code.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { ClipRelated } from "../../app/(workspace)/workspace/media/components/clip-related";
import { guestEditorHost } from "../../lib/editor/hosts";
import messages from "../../lib/i18n/messages/en";
import { SourceFilePreviewDialog } from "../../packages/actioneditor-editor/editor/SourceFilePreviewDialog";
import type { SourcePreviewFile } from "../../packages/actioneditor-editor/editor/source-file-preview";
import { addLocalFiles, localSourceUrl, setLocalSourceTranscript, setLocalSourceVision } from "../../packages/actioneditor-editor/services/local-sources";
import { setEditorHost } from "../../packages/editor-host";

setEditorHost(guestEditorHost());

/** Lines said one after another from 1 s, with a pause between them. */
function wordsOf(lines: string[]) {
	const words: Array<{ text: string; start: number; end: number }> = [];
	let at = 1;
	for (const line of lines) {
		for (const text of line.split(/\s+/)) {
			words.push({ text, start: at, end: at + 0.35 });
			at += 0.4;
		}
		at += 2.5;
	}
	return words;
}

export const FACTORY = [
	"Welcome to the factory where we build foldable houses.",
	"Marco Bellini started this company to make housing cheaper.",
	"Every foldable house ships flat on a single truck and opens in a day.",
];
export const VISIT = [
	"Today I am visiting a startup in Las Vegas.",
	"I met Marco Bellini who runs the factory floor.",
	"Next week we look at electric bikes.",
];

let root: Root | null = null;

function render(element: React.ReactElement): void {
	root?.unmount();
	document.getElementById("links-host")?.remove();
	const host = document.createElement("div");
	host.id = "links-host";
	document.body.appendChild(host);
	root = createRoot(host);
	root.render(
		React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			element,
		),
	);
}

async function addFile(name: string, lines: string[], indexed: boolean): Promise<string> {
	const blob = await (await fetch("/fixture/vision-preview-60s.webm")).blob();
	const { added, skipped } = await addLocalFiles([new File([blob], name, { type: "video/webm" })]);
	const row = added[0];
	if (!row) throw new Error(`the file was not added: ${skipped.join("; ")}`);
	const words = wordsOf(lines);
	await setLocalSourceTranscript(row.id, {
		text: lines.join(" "),
		words,
		language: "en",
		model: "test",
		duration_sec: 60,
	} as unknown as Record<string, unknown>);
	if (indexed) {
		await setLocalSourceVision(row.id, {
			status: "done",
			updatedAt: Date.now(),
			durationSec: 60,
			faces: [],
			appearance: [],
			objects: [],
			text: [],
			moments: [{ tSec: 0, tEndSec: 20, kind: "caption", caption: "A factory floor with workers assembling a house panel.", setting: "Factory" }],
			momentsStatus: "done",
		});
	}
	return row.id;
}

/** The two files: the one the previewer opens, with a vision index, and the other with a transcript only. */
async function seed(): Promise<{ factory: string; visit: string }> {
	const factory = await addFile("factory.webm", FACTORY, true);
	const visit = await addFile("visit.webm", VISIT, false);
	return { factory, visit };
}

async function previewFile(fileId: string, name: string): Promise<SourcePreviewFile> {
	return { name, contentType: "video/webm", provider: "Local", fileId, url: (await localSourceUrl(fileId)) ?? undefined };
}

/** The previewer on a file; a related card in another file opens that file in it, as the Sources tab does. */
async function mountPreview(fileId: string, name: string, startSec?: number): Promise<void> {
	const file = await previewFile(fileId, name);
	render(
		React.createElement(SourceFilePreviewDialog, {
			key: `${fileId}:${startSec ?? 0}`,
			file,
			startSec,
			onClose: () => {},
			onOpenAt: (next: SourcePreviewFile, sec: number) => {
				if (!next.fileId) return;
				window.__opened = { fileId: next.fileId, name: next.name, sec };
				void mountPreview(next.fileId, next.name, sec);
			},
		}),
	);
}

/** A clip idea's related moments for a stretch of a file on this computer. */
function mountClipRelated(fileId: string, startSec: number, endSec: number): void {
	render(React.createElement(ClipRelated, { context: { provider: "Local", fileId }, startSec, endSec }));
}

declare global {
	interface Window {
		__opened: { fileId: string; name: string; sec: number } | null;
		__links: {
			seed: typeof seed;
			mountPreview: typeof mountPreview;
			mountClipRelated: typeof mountClipRelated;
		};
	}
}

window.__opened = null;
window.__links = { seed, mountPreview, mountClipRelated };
