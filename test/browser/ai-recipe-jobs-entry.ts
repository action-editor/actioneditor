/**
 * Browser bundle entry for pictures and scenes made by a job: started with the editor's own tools,
 * saved and opened again with the editor's own save and open, in a page with no inspector (as on a
 * person's own machine). The spec stands in for the server.
 */
import { buildFullEditorContext } from "../../packages/actioneditor-editor/editor/generate/controls";
import { readAiRecipes } from "../../packages/actioneditor-editor/editor/ai-scene-ext";
import { deleteAiImage, landAiImageMedia } from "../../packages/actioneditor-editor/services/ai-scene-actions";
import { loadSessionTemplate } from "../../packages/actioneditor-editor/services/editor-session-load";
import { sessionHasEdits } from "../../packages/actioneditor-editor/services/editor-session-realm";
import { editorAiImage, editorAiScene } from "../../packages/actioneditor-editor/services/mcp-editor-ops/ai-recipes";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { saveProjectAsTemplate, waitForEditorReady } from "../../lib/editor/automation";

/** What each clip on the timeline would draw. */
function clips() {
	const { project } = useProjectStore.getState();
	return project.timeline.tracks.flatMap((track) =>
		track.clips.map((clip) => {
			const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
			return {
				id: clip.id,
				duration: clip.duration,
				url: media?.originalUrl ?? null,
				bytes: media?.blob?.size ?? 0,
				empty: !media || media.isPlaceholder === true,
			};
		}),
	);
}

async function newProject(name: string) {
	await waitForEditorReady();
	useProjectStore.getState().createNewProject(name);
}

const save = (name: string) => saveProjectAsTemplate(buildFullEditorContext(), name);

const api = {
	newProject,
	clips,
	save,
	open: (templateId: string) => loadSessionTemplate({ sessionId: `session-of-${templateId}`, templateId }),
	image: (args: Record<string, unknown>) => editorAiImage(args) as Promise<Record<string, unknown>>,
	scene: (args: Record<string, unknown>) => editorAiScene(args) as Promise<Record<string, unknown>>,
	landAiImageMedia,
	deleteAiImage,
	readAiRecipes,
	sessionHasEdits,
};

declare global {
	interface Window {
		__aiRecipeJobs: typeof api;
	}
}

window.__aiRecipeJobs = api;
