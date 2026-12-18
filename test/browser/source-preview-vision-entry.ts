/**
 * Browser bundle entry for the source previewer's vision workspace.
 *
 * Mounts the real SourceFilePreviewDialog on a Local file, whose index lives in
 * IndexedDB, or on a cloud file with the details route answered by the test. The
 * editor route needs a signed-in session a test cannot get, so the dialog is
 * mounted directly and every control below it is the production component.
 */

import React from "react";
import { IntlProvider } from "use-intl";
import messages from "../../lib/i18n/messages/en";
import { createRoot, type Root } from "react-dom/client";
import {
	buildVisionOverview,
	type VisionSource,
} from "../../lib/source/vision/details-shape";
import { SourceFileItem } from "../../packages/actioneditor-editor/editor/PipelineSourcesTab";
import { SourceFilePreviewDialog } from "../../packages/actioneditor-editor/editor/SourceFilePreviewDialog";
import {
	FileCoverageBadge,
	FileMatchFilter,
	MomentCountBadge,
	useSourceSearch,
} from "../../packages/actioneditor-editor/editor/SourceSearch";
import {
	addLocalFiles,
	localSourceUrl,
	setLocalSourceTranscript,
	setLocalSourceVision,
} from "../../packages/actioneditor-editor/services/local-sources";

const BOX = { x: 10, y: 10, width: 40, height: 40 };
const STEP = 4;

const SPEAKING = "A woman speaks to the camera in a bright studio.";
const FACTORY = "A factory floor with workers assembling a large house panel.";

/**
 * A minute of video: someone talking for 20 s, then a factory with no faces.
 * Words run in sentences from 1 s, stop, and "factory" comes back at 30 s.
 */
const rows = {
	appearance: Array.from({ length: 5 }, (_, i) => ({ tSec: i * STEP, box: BOX, embedding: [] })),
	faces: Array.from({ length: 5 }, (_, i) => ({
		tSec: i * STEP,
		box: { ...BOX, x: BOX.x + i * 6 },
		embedding: [],
		frameWidth: 160,
		frameHeight: 90,
	})),
	objects: Array.from({ length: 15 }, (_, i) => ({
		tSec: i * STEP,
		label: i === 8 ? "cup" : "person",
		score: 0.8,
		box: BOX,
	})),
	text: [
		{ tSec: 30, tEndSec: 35, score: 0.95, box: BOX, frameWidth: 160, frameHeight: 90, text: "Grand Opening", textScore: 0.95 },
	],
	moments: [
		...Array.from({ length: 5 }, (_, i) => ({
			tSec: i * STEP,
			tEndSec: (i + 1) * STEP,
			kind: "caption" as const,
			caption: SPEAKING,
			setting: "Indoor studio",
		})),
		...Array.from({ length: 10 }, (_, i) => ({
			tSec: 20 + i * STEP,
			tEndSec: 24 + i * STEP,
			kind: "caption" as const,
			caption: FACTORY,
			setting: "Large industrial building",
		})),
	],
};

const WORD_TEXT = "Welcome to the factory. This is where we build homes.".split(" ");
const words = [
	...WORD_TEXT.map((text, i) => ({ text, start: 1 + i * 0.5, end: 1.45 + i * 0.5 })),
	{ text: "Another", start: 30, end: 30.4 },
	{ text: "factory", start: 30.4, end: 30.9 },
	{ text: "shot.", start: 30.9, end: 31.3 },
];

let root: Root | null = null;

function render(element: React.ReactElement): void {
	root?.unmount();
	document.getElementById("vision-preview-host")?.remove();
	const host = document.createElement("div");
	host.id = "vision-preview-host";
	document.body.appendChild(host);
	root = createRoot(host);
	root.render(React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			element,
		));
}

async function seedLocal(indexed: boolean, transcriptWords = words): Promise<string> {
	const res = await fetch("/fixture/vision-preview-60s.webm");
	const blob = await res.blob();
	const { added, skipped } = await addLocalFiles([new File([blob], "factory.webm", { type: "video/webm" })]);
	const row = added[0];
	if (!row) throw new Error(`the file was not added: ${skipped.join("; ")}`);
	await setLocalSourceTranscript(row.id, {
		text: transcriptWords.map((w) => w.text).join(" "),
		words: transcriptWords,
		language: "en",
		model: "test",
		duration_sec: 60,
	} as unknown as Record<string, unknown>);
	await setLocalSourceVision(
		row.id,
		indexed
			? {
					status: "done",
					updatedAt: Date.now(),
					durationSec: 60,
					...rows,
					moments: rows.moments,
					momentsStatus: "done",
				}
			: null,
	);
	return row.id;
}

/** A minute of speech, long enough that the pane has to scroll to follow it. */
const longWords = Array.from({ length: 240 }, (_, i) => ({ text: `word${i}`, start: i * 0.25, end: i * 0.25 + 0.2 }));

async function mountLocal(opts: { indexed?: boolean; pipelineId?: string; longTranscript?: boolean } = {}): Promise<void> {
	const seedWords = opts.longTranscript ? longWords : words;
	// The previewer shows a file on this computer with the transcript its record
	// holds, over the seed (SourceFilePreviewDialog's Local branch), so the record
	// holds the long one too.
	const id = await seedLocal(opts.indexed !== false, seedWords);
	render(
		React.createElement(SourceFilePreviewDialog, {
			file: {
				name: "factory.webm",
				contentType: "video/webm",
				provider: "Local",
				fileId: id,
				url: (await localSourceUrl(id)) ?? undefined,
			},
			seedTranscript: { text: seedWords.map((w) => w.text).join(" "), words: seedWords },
			onClose: () => {},
			pipelineId: opts.pipelineId,
		}),
	);
}

function mountCloud(): void {
	render(
		React.createElement(SourceFilePreviewDialog, {
			file: {
				name: "cloud.webm",
				contentType: "video/webm",
				provider: "Campaign",
				fileId: "cloud-file",
				url: "/fixture/vision-preview-60s.webm",
			},
			onClose: () => {},
		}),
	);
}

/** What the route would answer for the same rows. */
function cloudOverview() {
	const source: VisionSource = {
		faces: rows.faces.map((f) => ({ tSec: f.tSec, box: f.box })),
		objects: rows.objects,
		text: rows.text.map((t) => ({ tSec: t.tSec, tEndSec: t.tEndSec, text: t.text, score: t.score, box: t.box })),
		moments: rows.moments,
		tags: [{ tSec: 24, kind: "logo", label: "Foldhome", score: 0.6 }],
		durationSec: 60,
		status: { index: "done", moments: "done", segments: "none" },
		frame: { width: 160, height: 90 },
	};
	return buildVisionOverview(source);
}

/** The real search hook and filter over a list of names, with the route answered by the test. */
function FilteredSearch(): React.ReactElement {
	const [fileMatch, setFileMatch] = React.useState<"mostly" | "contains" | null>(null);
	const search = useSourceSearch("Zoom", fileMatch ? { fileMatch } : undefined);
	return React.createElement(
		"div",
		null,
		React.createElement(FileMatchFilter, { value: fileMatch, onChange: setFileMatch, counts: search.coverageCounts }),
		React.createElement(
			"ul",
			{ id: "hits" },
			search.hits.map((hit) => React.createElement("li", { key: hit.key }, hit.item.name)),
		),
	);
}

function mountSearch(): void {
	render(React.createElement(FilteredSearch));
}

/** Two search rows in a list as wide as the Sources panel: one with a badge, one without. */
function mountRows(): void {
	const row = (id: string, badge?: React.ReactNode) =>
		React.createElement(SourceFileItem, {
			key: id,
			viewMode: "list",
			item: { id, type: "file", name: `${id}.mp4`, contentType: "video/mp4" },
			provider: "Campaign",
			sourceId: "campaign:1",
			isSelected: false,
			hasTranscript: true,
			onToggle: () => {},
			onPreview: () => {},
			onShare: () => {},
			onFindSimilar: () => {},
			downloadHref: "https://cdn.test/a.mp4",
			badge,
		} as React.ComponentProps<typeof SourceFileItem>);
	render(
		React.createElement(
			"div",
			{ id: "rows", style: { width: 277 } },
			row(
				"Foldhome - Live with Marco Bellini",
				React.createElement(
					React.Fragment,
					null,
					React.createElement(FileCoverageBadge, { share: 1 }),
					React.createElement(MomentCountBadge, { count: 2, open: false, onToggle: () => {}, controls: "m" }),
				),
			),
			row("plain"),
		),
	);
}

declare global {
	interface Window {
		__visionPreview: {
			mountRows: typeof mountRows;
			mountSearch: typeof mountSearch;
			mountLocal: typeof mountLocal;
			mountCloud: typeof mountCloud;
			cloudOverview: typeof cloudOverview;
		};
	}
}

window.__visionPreview = { mountLocal, mountCloud, cloudOverview, mountRows, mountSearch };
