/**
 * Browser bundle entry for an AI scene drawn in the page (mode "local"), asked for as an AI app asks:
 * through the page's own tool list, in a page with no graphics card, as on a free Hugging Face machine.
 */
import { readAiRecipes } from "../../packages/actioneditor-editor/editor/ai-scene-ext";
import { defaultMcpRelayHandlers } from "../../packages/actioneditor-editor/services/mcp-relay-handlers";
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
				empty: !media || media.isPlaceholder === true,
			};
		}),
	);
}

const api = {
	async newProject() {
		await waitForEditorReady();
		useProjectStore.getState().createNewProject("Local scene");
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
