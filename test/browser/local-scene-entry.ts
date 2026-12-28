/**
 * Browser bundle entry for an AI scene drawn in the page (mode "local"), asked for as an AI app asks:
 * through the page's own tool list, in a page with no graphics card, as on a free Hugging Face machine.
 */
import { readAiRecipes } from "../../packages/actioneditor-editor/editor/ai-scene-ext";
import { defaultMcpRelayHandlers } from "../../packages/actioneditor-editor/services/mcp-relay-handlers";
import { generateI2V } from "../../packages/actioneditor-editor/services/browser-i2v/client";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useSettingsStore } from "../../packages/actioneditor-editor/stores/settings-store";
import { defaultBrowserAiPreference } from "../../lib/browser-ai/browser-ai-preference";
import { GB } from "../../lib/browser-ai/types";
import { waitForEditorReady } from "../../lib/editor/automation";

function clips() {
	const { project } = useProjectStore.getState();
	return project.timeline.tracks.flatMap((track) =>
		track.clips.map((clip) => {
			const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
			return {
				id: clip.id,
				start: clip.startTime,
				duration: clip.duration,
				type: media?.blob?.type ?? null,
				bytes: media?.blob?.size ?? 0,
				width: media?.metadata?.width ?? 0,
				height: media?.metadata?.height ?? 0,
				empty: !media || media.isPlaceholder === true,
			};
		}),
	);
}

/** A video's size, and the colour along the edges of its first and last frame: the darkest pixel's brightest part. */
async function look(video: Blob) {
	const el = document.createElement("video");
	el.muted = true;
	el.src = URL.createObjectURL(video);
	await new Promise((resolve, reject) => {
		el.onloadeddata = resolve;
		el.onerror = () => reject(new Error("unreadable video"));
	});
	const { videoWidth: width, videoHeight: height } = el;
	const canvas = new OffscreenCanvas(width, height);
	const ctx = canvas.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
	const edges: number[] = [];
	for (const at of [0, Math.max(0, el.duration - 0.02)]) {
		await new Promise((resolve) => {
			el.onseeked = resolve;
			el.currentTime = at;
		});
		ctx.drawImage(el, 0, 0);
		let darkest = 255;
		for (const [x, y, w, h] of [[0, 0, width, 2], [0, height - 2, width, 2], [0, 0, 2, height], [width - 2, 0, 2, height]]) {
			const { data } = ctx.getImageData(x, y, w, h);
			for (let i = 0; i < data.length; i += 4) darkest = Math.min(darkest, Math.max(data[i], data[i + 1], data[i + 2]));
		}
		edges.push(darkest);
	}
	return { width, height, edges };
}

const api = {
	async newProject(size?: { width: number; height: number }) {
		await waitForEditorReady();
		useProjectStore.getState().createNewProject("Local scene", size);
	},
	/** What is on the timeline, as it plays. */
	async lookAtClips() {
		const { project } = useProjectStore.getState();
		const media = project.timeline.tracks.flatMap((track) => track.clips.map((clip) => project.mediaLibrary.items.find((m) => m.id === clip.mediaId)));
		return Promise.all(media.map((item) => look(item?.blob as Blob)));
	},
	/** A clip as the Local motion panel makes it: from its still alone. */
	async animate(still: string, params: { motionPrompt?: string; strengthX?: number; strengthY?: number; shape?: number }) {
		const image = await (await fetch(still)).blob();
		const made = await generateI2V({ image, frames: 8, fps: 8, ...params });
		if (!made.ok) throw new Error(made.message);
		return look(made.blob);
	},
	scene: (args: Record<string, unknown>) =>
		defaultMcpRelayHandlers.editor_ai_scene(args, () => {}, new AbortController().signal) as Promise<Record<string, unknown>>,
	turnLocalVideosOff() {
		const preference = defaultBrowserAiPreference({ isMobile: false, ramBudgetBytes: 6 * GB });
		useSettingsStore.getState().setBrowserAi({ ...preference, localVideos: "off" });
	},
	clips,
	segments: () => Object.values(readAiRecipes().aiScenes).flatMap((s) => s.segments.map((seg) => seg.status ?? null)),
};

declare global {
	interface Window {
		__localScene: typeof api;
	}
}

window.__localScene = api;
