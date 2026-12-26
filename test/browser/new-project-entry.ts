/**
 * Browser bundle entry for a project started in a page where another edit was open: the template an
 * AI app builds from a list of elements, made and saved by the editor's own code.
 */
import { sceneEngine } from "@actioneditor/core";
import { buildFullEditorContext } from "../../packages/actioneditor-editor/editor/generate/controls";
import { collectEngineProjectState } from "../../packages/actioneditor-editor/stores/engine-project-state";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useShotstackMetadataStore } from "../../packages/actioneditor-editor/stores/shotstack-metadata-store";
import { loadSessionTemplate } from "../../packages/actioneditor-editor/services/editor-session-load";
import { editorAddShape } from "../../packages/actioneditor-editor/services/mcp-editor-ops/content";
import { editorAddText } from "../../packages/actioneditor-editor/services/mcp-editor-ops/graphics";
import { editorAddParticle } from "../../packages/actioneditor-editor/services/mcp-editor-ops/properties";
import { editorAddScene3d } from "../../packages/actioneditor-editor/services/mcp-editor-ops/scene3d";
import { type AuthorTemplateSpec, authorTemplateFromSpec } from "../../lib/editor/template-author";
import { waitForEditorReady } from "../../lib/editor/automation";

/** An edit with something in every engine: a shape, a text, a mask, confetti, a 3D scene, a merge field. */
async function openAnotherEdit() {
	await waitForEditorReady();
	useProjectStore.getState().createNewProject("Another edit", { width: 1280, height: 720 });
	const shape = (await editorAddShape({ shape: "rectangle", start: 0, duration: 5 })) as { clipId: string };
	await editorAddText({ text: "From another edit", start: 0, duration: 5 });
	await editorAddParticle({ clipId: shape.clipId, type: "confetti", start: 0, duration: 5 });
	await editorAddScene3d({ start: 0, duration: 5 });
	const masks = await useEngineStore.getState().getMaskEngine();
	masks.createShapeMask(shape.clipId, { type: "rectangle", x: 0.2, y: 0.2, width: 0.5, height: 0.5 });
	useShotstackMetadataStore.getState().addMergeEntry({ find: "OTHER_FIELD", replace: "from another edit" });
	return held();
}

/** How much of each kind the page holds now. */
function held() {
	const state = collectEngineProjectState();
	const { titleEngine, getGraphicsEngine } = useEngineStore.getState();
	return {
		texts: titleEngine?.getAllTextClips().length ?? 0,
		shapes: getGraphicsEngine()?.getAllShapeClips().length ?? 0,
		masks: state.masks?.length ?? 0,
		particles: state.particles?.length ?? 0,
		scenes: sceneEngine.getAllSceneClips().length,
		fields: (useShotstackMetadataStore.getState().getMetadata().merge ?? []).filter((m) => m.find === "OTHER_FIELD").length,
	};
}

/** The backdrop and the end of the open project. */
function backdrop() {
	const { project } = useProjectStore.getState();
	const tracks = project.timeline.tracks;
	const track = tracks.find((t) => t.type === "background");
	const clip = track?.clips[0];
	const media = project.mediaLibrary.items.find((m) => m.id === clip?.mediaId);
	return { behindEverything: tracks.indexOf(track as never) === tracks.length - 1, start: clip?.startTime ?? null, duration: clip?.duration ?? null, url: media?.originalUrl ?? null };
}

const api = {
	openAnotherEdit,
	held,
	backdrop,
	newProject: (name: string) => useProjectStore.getState().createNewProject(name),
	author: (spec: AuthorTemplateSpec) => authorTemplateFromSpec(spec, buildFullEditorContext()),
	open: (templateId: string) => loadSessionTemplate({ sessionId: `session-of-${templateId}`, templateId }),
};

declare global {
	interface Window {
		__newProject: typeof api;
	}
}

window.__newProject = api;
