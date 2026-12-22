/**
 * mcp-editor-ops.ts — Stateful, one-op-at-a-time editor authoring for the MCP
 * relay.
 *
 * Each exported function performs a SINGLE mutation on the live editor
 * `useProjectStore` singleton (the same store the Inspector drives). Because the
 * store is a browser singleton, state persists across independent MCP relay
 * jobs while the tab stays open — so an MCP client can build a template edit by
 * edit (add track → add media → set transform → add captions → …), render a
 * preview image at any point to verify, then save it as a re-editable template.
 *
 * This intentionally does NOT use build-slides-into-editor.ts. It calls the same
 * low-level store methods the editor UI calls, so results render identically in
 * editor_render_preview, template_render_image, and the generate_* pipelines.
 *
 * Coordinate conventions (matching the render engine):
 *   - text and graphics (svg/shape/sticker) clips: position is NORMALIZED 0..1
 *     (0.5 = center); text scale multiplies its drawn size.
 *   - media clips: position is CANVAS PIXELS, center origin (0,0 = center);
 *     scale multiplies the size the source is first fitted to the canvas at
 *     (mediaCanvasBox gives the resulting box in pixels).
 *   Tools take x/y as 0..1 and convert; raw keyframes are stored as given
 *   unless the call names its `units` (toStoredPosition).
 *
 * The operations live in ./mcp-editor-ops/, one file per area; the helpers they share are in
 * ./mcp-editor-ops/shared.ts. This file re-exports them, so imports of mcp-editor-ops keep working.
 */

export {
	releaseMcpStore,
	editorSetMediaThumbnail,
} from "./mcp-editor-ops/shared";
export type { OpProgress } from "./mcp-editor-ops/shared";
export {
	editorBegin,
	editorOpen,
	editorAddTrack,
	editorState,
	editorGetClip,
} from "./mcp-editor-ops/lifecycle";
export {
	editorAddMedia,
	editorPlaceLibraryMedia,
} from "./mcp-editor-ops/media";
export {
	editorAddText,
	syncGraphicsSideband,
	editorPluginClip,
	editorAddLottie,
	editorAddSvg,
} from "./mcp-editor-ops/graphics";
export {
	IMAGE_GENERATION_NOT_IN_TAB,
	editorGenerateImage,
	editorAnimateImage,
	editorGenerateMesh,
	editorGenerateProductMesh,
	editorAnimateScene,
	upscaleOnThisComputer,
	editorUpscaleVideo,
	editorGeneratePortrait,
} from "./mcp-editor-ops/image-generation";
export {
	editorAddCaptions,
	editorCaptionsFromAudio,
} from "./mcp-editor-ops/captions";
export {
	editorSetProps,
	editorSetKeyframes,
	editorSetMotionPath,
	editorSetTransition,
	editorAnimateText,
	editorAddParticle,
} from "./mcp-editor-ops/properties";
export {
	renderCurrentProjectFrame,
	editorSaveTemplate,
} from "./mcp-editor-ops/render-save";
export {
	editorAddPresenter,
	editorAddVoiceover,
	aiPreviewVoice,
	aiCreateClonedVoice,
} from "./mcp-editor-ops/presenter";
export { editorEditClip, editorEditTrack } from "./mcp-editor-ops/timeline";
export {
	editorSetText,
	editorSetEffects,
	editorSetMask,
	editorSetCrop,
} from "./mcp-editor-ops/styling";
export {
	editorSetAudio,
	editorAddSound,
	editorSetSpeed,
	editorTrackMotion,
	editorAutoEdit,
} from "./mcp-editor-ops/audio-motion";
export {
	editorAddShape,
	editorCaptionsIo,
	editorAddMarker,
	editorHistory,
	editorSetProject,
} from "./mcp-editor-ops/content";
export { editorAddScene3d, editorAddObject3d } from "./mcp-editor-ops/scene3d";
export { editorPhoto } from "./mcp-editor-ops/photo";
export {
	editorAiScene,
	editorAiImage,
	setBuildTour,
} from "./mcp-editor-ops/ai-recipes";
export {
	MACHINE_TOOL_KINDS,
	machineTakesTool,
	editorOpenSavedJob,
	runToolOnMachine,
} from "./mcp-editor-ops/own-machine";
