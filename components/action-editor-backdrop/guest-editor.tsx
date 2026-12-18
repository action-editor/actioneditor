"use client";

import { useEffect, useState } from "react";
import { installGuestFetchGuard } from "./guest-fetch-guard";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";

// Before anything below can fetch: the editor's own effects start on mount.
// Quiet: this demo sits behind the sign-up card, which is the prompt.
installGuestFetchGuard({ quiet: true });

const DEMO_TEMPLATE_URL = "/action-editor-demo/template.json";

/** How often the demo's playhead moves; enough to look like playback. */
const FRAMES_PER_SECOND = 24;

/** End of the last clip in a ShotStack edit, in seconds. */
function demoDuration(edit: Record<string, unknown>): number {
	const tracks = ((edit.timeline as { tracks?: unknown[] } | undefined)?.tracks ?? []) as {
		clips?: { start?: unknown; length?: unknown }[];
	}[];
	let end = 0;
	for (const track of tracks) {
		for (const clip of track.clips ?? []) {
			const start = Number(clip.start) || 0;
			const length = Number(clip.length) || 0;
			end = Math.max(end, start + length);
		}
	}
	return end;
}

/**
 * The demo's context. Its template and render bases name no route: they are
 * under /api/guest/, which the guest guard lets through (a request built from
 * them would get a 404), and the demo builds none. A guest editor reads and
 * writes its projects in this browser, the demo's autosave is paused, and
 * nothing reads browserRenderUrl.
 */
const GUEST_CONTEXT: MediaEditorContext = {
	templatesApiBase: "/api/guest/templates",
	templatesApiQuery: "",
	browserRenderUrl: "/api/guest/render",
	browserRenderFields: {},
	editorUrlPrefix: "/login",
	backUrl: "/login",
};

/**
 * The real editor, signed out, playing a demo template on a loop. Only the
 * backdrop mounts this; it is loaded after first paint and never interactive.
 */
export default function GuestEditor({ onReady }: { onReady?: () => void }) {
	const [edit, setEdit] = useState<Record<string, unknown> | null>(null);
	const [Host, setHost] = useState<typeof import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host").OpenReelEditorHost | null>(null);

	useEffect(() => {
		let cancelled = false;
		void Promise.all([
			fetch(DEMO_TEMPLATE_URL).then((r) => (r.ok ? r.json() : null)),
			import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host"),
		])
			.then(([template, mod]) => {
				if (cancelled || !template) return;
				setEdit(template as Record<string, unknown>);
				setHost(() => mod.OpenReelEditorHost);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	// Play the demo on a loop by moving the playhead ourselves. The editor's
	// own playback runs on an AudioContext, which a browser will not start
	// before the visitor clicks, so the paused preview draws each frame as
	// the playhead moves instead. No audio is involved.
	useEffect(() => {
		if (!Host || !edit) return;
		const duration = demoDuration(edit);
		if (duration <= 0) return;
		let cancelled = false;
		let frame = 0;
		let started = 0;
		let last = 0;
		void Promise.all([
			import("@/packages/actioneditor-editor/stores/project-store"),
			import("@/packages/actioneditor-editor/stores/timeline-store"),
			import("@/packages/actioneditor-editor/services/auto-save"),
		]).then(([{ useProjectStore }, { useTimelineStore }, { autoSaveManager }]) => {
			const tick = (now: number) => {
				if (cancelled) return;
				frame = requestAnimationFrame(tick);
				const project = useProjectStore.getState() as { editorInitialized?: boolean };
				if (!project.editorInitialized) return;
				if (!started) {
					started = now;
					onReady?.();
				}
				// The demo is never the visitor's work: keep it out of crash recovery.
				autoSaveManager.pause();
				if (now - last < 1000 / FRAMES_PER_SECOND) return;
				last = now;
				const timeline = useTimelineStore.getState();
				if (timeline.playbackState === "playing") timeline.pause();
				timeline.setPlayheadPosition(((now - started) / 1000) % duration);
			};
			frame = requestAnimationFrame(tick);
		});
		return () => {
			cancelled = true;
			cancelAnimationFrame(frame);
		};
	}, [Host, edit, onReady]);

	if (!Host || !edit) return null;
	return (
		<div className="h-full w-full">
			<Host
				templateId="action-editor-demo"
				templateName="Action Editor demo"
				isBuiltin
				initialEdit={edit}
				context={GUEST_CONTEXT}
				capabilities={{ features: null, enforced: false }}
				guest
			/>
		</div>
	);
}
