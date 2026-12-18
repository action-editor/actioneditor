/**
 * Browser bundle entry for the export dialog UI test.
 *
 * Mounts the real ExportDialog. The editor route needs a signed-in
 * session, which a test cannot get, so the dialog is mounted directly — every
 * control below it is the production component.
 *
 * This exists because the export work was verified entirely at the engine
 * level: the encoders were proven to produce correct pixels, which they did,
 * while all three tab bodies rendered empty and no format, resolution or
 * quality control was reachable at all. Nothing in either suite mounted the
 * dialog, so "the export works" and "you can ask for an export" had drifted
 * apart with no test spanning the gap.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import messages from "../../lib/i18n/messages/en";
import { ExportDialog } from "../../packages/actioneditor-editor/editor/ExportDialog";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type { MediaItem, Project } from "../../packages/actioneditor-core/src/types/project";

let root: Root | null = null;

/** Every export request the dialog has handed back, newest last. */
const requests: unknown[] = [];

function unmount(): void {
	root?.unmount();
	root = null;
	document.getElementById("export-dialog-host")?.remove();
	requests.length = 0;
}

/**
 * Mount the dialog on `kind` and resolve once React has committed.
 *
 * The caller drives it with real clicks afterwards, so nothing here reaches
 * into component state.
 */
async function mount(
	kind: "video" | "audio" | "image",
	size: { width: number; height: number; duration: number } = { width: 1080, height: 1920, duration: 10 },
): Promise<void> {
	unmount();

	const host = document.createElement("div");
	host.id = "export-dialog-host";
	document.body.appendChild(host);

	root = createRoot(host);
	// The dialog's text comes from use-intl, as it does under the app's layout.
	root.render(
		React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(ExportDialog, {
				isOpen: true,
				onClose: () => {},
				onExport: (request: unknown) => {
					requests.push(request);
				},
				duration: size.duration,
				projectWidth: size.width,
				projectHeight: size.height,
				playheadTime: 2.5,
				initialKind: kind,
			}),
		),
	);

	// One frame is enough for the commit; the spec polls for the controls it
	// needs, so this only has to get past the initial render.
	await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

/**
 * Put one real video file on the store's timeline, whole and untouched, which
 * is the case Fast export copies. The dialog reads the project from the store.
 */
async function loadVideoProject(spec: {
	url: string;
	width: number;
	height: number;
	duration: number;
	/** A title over the first seconds, which has to be drawn. */
	titleSeconds?: number;
}): Promise<void> {
	const blob = await (await fetch(spec.url)).blob();
	const item = {
		id: "source",
		name: "source.mp4",
		type: "video",
		fileHandle: null,
		blob,
		metadata: {
			duration: spec.duration,
			width: spec.width,
			height: spec.height,
			frameRate: 30,
			codec: "avc",
			sampleRate: 48000,
			channels: 2,
			fileSize: blob.size,
		},
		thumbnailUrl: null,
		waveformData: null,
	} as MediaItem;
	const track = createTrack("video", "Video");
	const clip = { ...createClip(item.id, track.id, 0, spec.duration), inPoint: 0, outPoint: spec.duration };
	const project: Project = {
		id: "fast-export",
		name: "Fast export",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width: spec.width, height: spec.height, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: { items: [item] },
		timeline: { tracks: [{ ...track, clips: [clip] }], subtitles: [], duration: spec.duration, markers: [] },
	};
	useProjectStore.setState({ project });
}

declare global {
	interface Window {
		__exportDialogTest: {
			mount: typeof mount;
			unmount: typeof unmount;
			loadVideoProject: typeof loadVideoProject;
			requests: () => unknown[];
		};
	}
}

window.__exportDialogTest = {
	mount,
	unmount,
	loadVideoProject,
	requests: () => requests,
};
