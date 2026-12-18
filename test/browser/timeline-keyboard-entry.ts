/**
 * Browser bundle entry for the keyboard timeline test:
 * the real Timeline over a small
 * project, with the editor's shortcut service listening as it does in the
 * app, so the test can tell clip navigation from playhead stepping.
 */
import React from "react";
import { TooltipProvider } from "@actioneditor/ui";
import { IntlProvider } from "use-intl";
import { createRoot } from "react-dom/client";
import messages from "../../lib/i18n/messages/en";
import { KeyboardShortcutsOverlay } from "../../packages/actioneditor-editor/editor/KeyboardShortcutsOverlay";
import { MediaThumbnail } from "../../packages/actioneditor-editor/editor/inspector/ProjectAssetsSections";
import { Timeline } from "../../packages/actioneditor-editor/editor/Timeline";
import { watchRemoteEdits } from "../../packages/actioneditor-editor/editor/timeline/remote-edits";
import { type PanelDropKind, PANEL_DROP_TYPE, registerPanelDrop } from "../../packages/actioneditor-editor/editor/timeline/timeline-drops";
import { sceneEngine } from "@actioneditor/core";
import { useKeyboardShortcuts } from "../../packages/actioneditor-editor/hooks/useKeyboardShortcuts";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";
import { seedCaptions, seedMarkersAndKeyframes, seedTimeline } from "./timeline-fixture";

// The shortcut service and the overlay `?` opens, as EditorInterface mounts them.
function Shortcuts(): React.ReactElement {
	const { showShortcutsOverlay, setShowShortcutsOverlay } = useKeyboardShortcuts();
	return React.createElement(KeyboardShortcutsOverlay, {
		isOpen: showShortcutsOverlay,
		onClose: () => setShowShortcutsOverlay(false),
	});
}

async function mount(options: { playhead?: number; readOnly?: boolean } = {}): Promise<void> {
	document.documentElement.lang = "en";
	document.documentElement.classList.add("light");
	seedTimeline();
	if (options.playhead !== undefined) useTimelineStore.getState().setPlayheadPosition(options.playhead);
	(useProjectStore.getState() as { setEditorInitialized?: (v: boolean) => void }).setEditorInitialized?.(true);
	const host = document.createElement("main");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				TooltipProvider,
				null,
				React.createElement(
					"div",
					{ className: "openreel-editor bg-background text-text-primary p-4" },
					React.createElement("button", { type: "button", id: "before" }, "Before the timeline"),
					React.createElement(Shortcuts),
					React.createElement("div", { className: "h-96 flex flex-col" }, React.createElement(Timeline, { readOnly: options.readOnly })),
					React.createElement("button", { type: "button", id: "after" }, "After the timeline"),
				),
			),
		),
	);
	await new Promise((r) => setTimeout(r, 300));
}

/**
 * Two library files after the timeline, as the Media Library draws them.
 * Adding one to the timeline is
 * noted in `libraryAdds` instead of placed: the tile's keys are what is tested.
 */
const libraryAdds: string[] = [];
const panelDropsSeen: [string, number][] = [];
registerPanelDrop("presenter", (time) => panelDropsSeen.push(["presenter", time]));
function mountLibrary(): void {
	const host = document.createElement("section");
	host.setAttribute("aria-label", "Library");
	document.body.appendChild(host);
	const items = [
		{ id: "lib-beach", name: "beach.mp4", type: "video", metadata: { duration: 8 } },
		{ id: "lib-logo", name: "logo.png", type: "image", metadata: { width: 512, height: 512 } },
	];
	const noop = () => {};
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				"div",
				{ className: "openreel-editor grid grid-cols-2 gap-2 p-4 w-96" },
				...items.map((item) =>
					React.createElement(MediaThumbnail, {
						key: item.id,
						item: item as never,
						isSelected: false,
						viewMode: "large",
						onSelect: noop,
						onDelete: noop,
						onReplace: noop,
						onDragStart: noop,
						onAddToTimeline: () => libraryAdds.push(item.id),
					}),
				),
			),
		),
	);
}

declare global {
	interface Window {
		__timelineKeys: {
			mount: typeof mount;
			mountLibrary: typeof mountLibrary;
			assistantMoves: (moves: [string, number][]) => Promise<void>;
			drop: (x: number, y: number, what: { file?: { name: string; text: string }; json?: string; panel?: PanelDropKind }) => void;
			addModelItem: () => void;
			objects: () => { name: string; startTime: number; duration: number }[];
			scenes: () => { startTime: number; duration: number }[];
			panelDrops: () => [string, number][];
			libraryAdds: () => string[];
			playhead: () => number;
			selected: () => string[];
			removeClip: (id: string) => Promise<unknown>;
			setPlayhead: (time: number) => void;
			clip: (id: string) => { startTime: number; duration: number; trackId: string; inPoint: number } | null;
			split: (id: string, time: number) => Promise<unknown>;
			undo: () => Promise<unknown>;
			renameIds: (suffix: string) => void;
			addFarClip: (startTime: number) => void;
			addMarkersAndKeyframes: () => void;
			trackOrder: () => string[];
			addCaptions: () => void;
			subtitles: () => { id: string; startTime: number; endTime: number; words: number[] }[];
			selection: () => { type: string; id: string }[];
			markers: () => { label: string; time: number }[];
			keyframes: (clipId: string) => { id: string; time: number }[];
		};
	}
}

window.__timelineKeys = {
	mount,
	mountLibrary,
	libraryAdds: () => [...libraryAdds],
	// A drop as the browser makes it, at a point on the page, carrying a file,
	// a library drag's JSON or a panel's add button.
	drop: (x, y, what) => {
		const data = new DataTransfer();
		if (what.file) data.items.add(new File([what.file.text], what.file.name, { type: "text/plain" }));
		if (what.json) data.setData("application/json", what.json);
		if (what.panel) data.setData(PANEL_DROP_TYPE, what.panel);
		const target = document.elementFromPoint(x, y);
		if (!target) throw new Error(`Nothing at ${x},${y}`);
		for (const type of ["dragenter", "dragover", "drop"]) {
			target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: data }));
		}
	},
	// A 3D model in the library, as an upload of a .glb leaves it.
	addModelItem: () =>
		useProjectStore.setState((state) => ({
			project: {
				...state.project,
				mediaLibrary: {
					...state.project.mediaLibrary,
					items: [...state.project.mediaLibrary.items, { id: "lib-robot", name: "robot.glb", type: "model", metadata: {} } as never],
				},
			},
		})),
	objects: () => sceneEngine.getAllObjectClips().map((c) => ({ name: c.name ?? "", startTime: c.startTime, duration: c.duration })),
	scenes: () => sceneEngine.getAllSceneClips().map((c) => ({ startTime: c.startTime, duration: c.duration })),
	// The presenter panel is not on this page: a stand-in takes its drop.
	panelDrops: () => [...panelDropsSeen],
	// What a tool job from the Director or Claude does (services/mcp-relay-client.ts):
	// the edits run between the watch and its end. Apart by more than the 100 ms
	// in which ActionHistory joins like edits into one step, as separate calls are.
	assistantMoves: async (moves) => {
		const done = watchRemoteEdits();
		for (const [id, time] of moves) {
			await useProjectStore.getState().moveClip(id, time);
			await new Promise((r) => setTimeout(r, 150));
		}
		done();
	},
	playhead: () => useTimelineStore.getState().playheadPosition,
	selected: () => useUIStore.getState().getSelectedClipIds(),
	removeClip: (id) => useProjectStore.getState().removeClip(id),
	setPlayhead: (time) => useTimelineStore.getState().setPlayheadPosition(time),
	clip: (id) => {
		for (const t of useProjectStore.getState().project.timeline.tracks) {
			const c = t.clips.find((x) => x.id === id);
			if (c) return { startTime: c.startTime, duration: c.duration, trackId: t.id, inPoint: c.inPoint };
		}
		return null;
	},
	split: (id, time) => useProjectStore.getState().splitClip(id, time),
	undo: () => useProjectStore.getState().undo(),
	// What waking a parked editor session does: the same edit, every track and clip under a new id.
	renameIds: (suffix) =>
		useProjectStore.setState((state) => ({
			project: {
				...state.project,
				modifiedAt: Date.now(),
				timeline: {
					...state.project.timeline,
					tracks: state.project.timeline.tracks.map((t) => ({
						...t,
						id: `${t.id}${suffix}`,
						clips: t.clips.map((c) => ({ ...c, id: `${c.id}${suffix}`, trackId: `${t.id}${suffix}` })),
					})),
				},
			},
		})),
	addMarkersAndKeyframes: seedMarkersAndKeyframes,
	trackOrder: () => useProjectStore.getState().project.timeline.tracks.map((t) => t.id),
	addCaptions: seedCaptions,
	subtitles: () =>
		(useProjectStore.getState().project.timeline.subtitles ?? []).map((s) => ({
			id: s.id,
			startTime: s.startTime,
			endTime: s.endTime,
			words: (s.words ?? []).map((w) => w.startTime),
		})),
	selection: () => useUIStore.getState().selectedItems.map((s) => ({ type: s.type, id: s.id })),
	markers: () => useProjectStore.getState().project.timeline.markers.map((m) => ({ label: m.label, time: m.time })),
	keyframes: (clipId) =>
		useProjectStore
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.filter((c) => c.id === clipId)
			.flatMap((c) => (c.keyframes ?? []).map((k) => ({ id: k.id, time: k.time }))),
	addFarClip: (startTime) =>
		useProjectStore.setState((state) => ({
			project: {
				...state.project,
				modifiedAt: Date.now(),
				timeline: {
					...state.project.timeline,
					duration: startTime + 4,
					tracks: state.project.timeline.tracks.map((t) =>
						t.id === "v1"
							? { ...t, clips: [...t.clips, { ...t.clips[0], id: "far", mediaId: t.clips[0].mediaId, startTime, duration: 4 }] }
							: t,
					),
				},
			},
		})),
};
