/**
 * Browser bundle entry for the editor's tools on the page (`window.actionEditorTools`), on the real store, engines and
 * tools, with the parts of the editor that the person sees of it: the question, the chip and the panel.
 */
import type { Track } from "@actioneditor/core";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { waitForEditorReady } from "../../lib/editor/automation";
import { setEditorSessionMode } from "../../lib/editor/session";
import messages from "../../lib/i18n/messages/en";
import { PageAgent } from "../../packages/actioneditor-editor/editor/PageAgent";
import { keyboardShortcuts } from "../../packages/actioneditor-editor/services/keyboard-shortcuts";
import { commitPendingClipHistory, useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";

const store = () => useProjectStore.getState();
let root: Root | null = null;

/** An editor with a title and a closing line, as a guest's or an account's. Returns the ids of the two. */
async function open(mode: "guest" | "account" = "guest"): Promise<{ title: string; closing: string }> {
	setEditorSessionMode(mode);
	await waitForEditorReady();
	store().createNewProject("Summer sale", { width: 1080, height: 1920, frameRate: 30 });
	// With this set the page counts as one with a video open (lib/ai-director/open-video.ts).
	(window as unknown as { __mediaEditorHostSave?: unknown }).__mediaEditorHostSave = () => {};
	const { project } = store();
	const track = (id: string, type: Track["type"]): Track => ({ id, type, name: id, clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false }) as unknown as Track;
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, duration: 12, tracks: [track("titles", "text"), track("main", "video")], subtitles: [] } } });
	const title = store().createTextClip("titles", 0, "Summer sale ends Friday", 4)?.id ?? "";
	const closing = store().createTextClip("titles", 8, "Order at the link below", 4)?.id ?? "";
	commitPendingClipHistory();
	store().actionHistory.clear();
	useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] });
	return { title, closing };
}

/** A clip with picture and sound on the video track, without its file. */
function footage(): void {
	const { project } = store();
	const beach = { id: "beach", mediaId: "m-1", trackId: "main", startTime: 0, duration: 6, inPoint: 0, outPoint: 6, effects: [], audioEffects: [], transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, volume: 1, keyframes: [] };
	const item = { id: "m-1", name: "beach.mp4", type: "video", metadata: { width: 1920, height: 1080, duration: 60, frameRate: 30, channels: 2, sampleRate: 48000 }, blob: null, fileHandle: null };
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: [item] } as unknown as typeof project.mediaLibrary,
			timeline: { ...project.timeline, tracks: project.timeline.tracks.map((t) => (t.id === "main" ? ({ ...t, clips: [beach] } as unknown as Track) : t)) },
		},
	});
}

/** Puts on the page what an editor has of it. */
async function mount(): Promise<void> {
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	root.render(React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, React.createElement(PageAgent)));
	while (!("actionEditorTools" in window)) await new Promise((r) => setTimeout(r, 10));
}

/** A window of the editor that is open when the AI calls, with a field in it, and the editor's own shortcuts. */
const shortcutsRun: string[] = [];
function settings(): void {
	keyboardShortcuts.startListening();
	for (const { action } of keyboardShortcuts.getAllShortcuts()) keyboardShortcuts.registerHandler(action, () => shortcutsRun.push(action));
	const host = document.createElement("div");
	document.body.appendChild(host);
	const h = React.createElement;
	createRoot(host).render(h(Dialog, { defaultOpen: true }, h(DialogContent, { "aria-describedby": undefined }, h(DialogTitle, null, "Settings"), h("input", { "aria-label": "Your name" }))));
}

const shown = () => ({
	texts: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => `${t.text} ${t.style.color}`),
	playhead: useTimelineStore.getState().playheadPosition,
});

/** What a browser with a list of the page's tools has of it for an AI (Chrome's documentation, docs/ai/webmcp). */
interface WebMcp {
	getTools(): Promise<Array<{ name: string; inputSchema: unknown }>>;
	executeTool(tool: unknown, args: unknown): Promise<string>;
}

declare global {
	/** Chrome moved it from navigator to document. */
	function webMcp(): WebMcp;
	interface Window {
		__pageTools: { open: typeof open; footage: typeof footage; mount: typeof mount; unmount: () => void; settings: typeof settings; shortcutsRun: string[]; shown: typeof shown; undo: () => Promise<unknown>; redo: () => Promise<unknown> };
		actionEditorTools: import("../../lib/agent-bridge/page-tools").PageTools;
	}
}

window.webMcp = () => ((document as { modelContext?: WebMcp }).modelContext ?? (navigator as { modelContext?: WebMcp }).modelContext) as WebMcp;
window.__pageTools = { open, footage, mount, unmount: () => root?.unmount(), settings, shortcutsRun, shown, undo: async () => store().undo(), redo: async () => store().redo() };
