/**
 * Helpers more than one slice uses.
 * Part of the project store (../project-store.ts).
 */
import type { Project } from "@actioneditor/core";
import { getEffectsBridge } from "../../bridges/effects-bridge";
import { getTransitionBridge } from "../../bridges/transition-bridge";
import { useEngineStore } from "../engine-store";
import { collectEngineProjectState } from "../engine-project-state";
import { EDIT_HISTORY_MERGE_KEY } from "../history-persistence";
import { type ShotstackMetadata, useShotstackMetadataStore } from "../shotstack-metadata-store";
import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { isLocalTemplateId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { stripDeadPlaceholders } from "../../services/media-hygiene";
import { useProjectStore } from "../project-store";

/**
 * Media blobs something besides this project's library still needs: the files
 * under Sources → This computer made of them (a guest's library media kept
 * there, services/guest-library-keep.ts; a file put on a timeline,
 * services/local-source-timeline.ts), and the clips of the projects saved on
 * this device, which name blobs by `local://` src (this one's last save
 * too, which a reload opens), and a brand guide's images and a guest's
 * avatars kept in this browser (services/local-brand-media.ts, local-avatars.ts). One file on This computer can be in several
 * projects, and its blob is filed under the first. Only a guest's project or
 * one saved on this device can have any of these. Changes not saved yet can name
 * a file in an account's template too (services/unsaved-copy.ts): the sweep runs as
 * the template opens, before the person has said whether they want them back.
 * Null when a store cannot be read: then no blob may be freed.
 */
export async function blobsKeptOnThisComputer(projectId: string): Promise<Set<string> | null> {
  const { unsavedCopyBlobIds } = await import("../../services/unsaved-copy");
  const unsaved = await unsavedCopyBlobIds();
  if (getEditorHost().storage.account && !isLocalTemplateId(projectId)) return unsaved;
  const [{ localSourceMediaBlobIds }, { localTemplateBlobIds }, { brandMediaBlobIds }, { avatarMediaBlobIds }, { storylineMediaBlobIds }] = await Promise.all([
    import("../../services/local-sources"),
    import("../../services/local-projects"),
    import("../../services/local-brand-media"),
    import("../../services/local-avatars"),
    import("../../services/local-storylines"),
  ]);
  const [files, projects, brand, avatars, storylines] = await Promise.all([
    localSourceMediaBlobIds(),
    localTemplateBlobIds(),
    // A brand guide's logo or watermark, which a generated template stamps in.
    brandMediaBlobIds(),
    // An avatar's pictures and videos, which a template may have used.
    avatarMediaBlobIds(),
    // A guest's storyline stills and clips, which a scene placed on the timeline names.
    storylineMediaBlobIds(),
  ]);
  if (!files || !projects || !brand || !avatars || !storylines || !unsaved) return null;
  return new Set([...files, ...projects, ...brand, ...avatars, ...storylines, ...unsaved]);
}

/**
 * The project as auto-save should see it: store state plus the engine-owned
 * clips and state that live outside `project` but must survive recovery.
 */
export function getAutoSaveProject(): Project {
  const { project } = useProjectStore.getState();
  const titleEngine = useEngineStore.getState().getTitleEngine();
  const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

  // A failed generation stays visible in the Assets panel for the rest of the
  // session, but it must not ride into the recovery snapshot: it has no blob and
  // no worker, so persisting it means it returns on every reload forever.
  return {
    ...stripDeadPlaceholders(project),
    textClips: titleEngine?.getAllTextClips() || [],
    shapeClips: graphicsEngine?.getAllShapeClips() || [],
    svgClips: graphicsEngine?.getAllSVGClips() || [],
    stickerClips: graphicsEngine?.getAllStickerClips() || [],
    lottieClips: graphicsEngine?.getAllLottieClips() || [],
    pluginClips: graphicsEngine?.getAllPluginClips() || [],
    ...collectEngineProjectState(),
  };
}

/** The store still holds the project it began with, and nothing is in it: no template was opened here, and no video begun. */
export function nothingOpenedYet(): boolean {
  const project = getAutoSaveProject();
  if (project.id !== useProjectStore.getInitialState().project.id) return false;
  const { textClips, shapeClips, svgClips, stickerClips, lottieClips, pluginClips, particles, sceneClips, object3dClips } = project;
  return [
    ...project.timeline.tracks.map((track) => track.clips),
    project.timeline.subtitles,
    textClips, shapeClips, svgClips, stickerClips, lottieClips, pluginClips, particles, sceneClips, object3dClips,
  ].every((list) => !list?.length);
}

/**
 * The template's merge fields as people made them. One can change without the
 * project: a caption's style made a field, another fallback, a fork's value
 * taken back. Without the two a save writes by itself, which hold the undo
 * steps and what the engines have.
 */
export function ownMergeFields(
  metadata: ShotstackMetadata = useShotstackMetadataStore.getState().metadata,
): NonNullable<ShotstackMetadata["merge"]> {
  return (metadata.merge ?? []).filter(
    ({ find }) => find !== EDIT_HISTORY_MERGE_KEY && find !== OPENREEL_EXT_MERGE_KEY,
  );
}

/**
 * Push `clip.effects` back into the effects bridge for every clip.
 *
 * Undo and redo rewrite clips wholesale — a restored snapshot, an `effect/*`
 * inverse — and neither goes through the bridge that preview renders from. Left
 * alone, undoing an effect change reverts the exported video and the saved
 * project while the canvas keeps showing the old chain. Called after any history
 * step rather than per action, since one step can touch several clips.
 */
export function syncEffectsBridgeFromProject(): void {
  const bridge = getEffectsBridge();
  if (!bridge.isInitialized()) return;
  const { project } = useProjectStore.getState();
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      bridge.replaceEffects(clip.id, clip.effects ?? []);
    }
  }
}

/**
 * Same problem as the effects bridge, for transitions: the preview draws the
 * blend from the transition bridge's own map, so an undone or redone
 * `transition/*` action has to be mirrored into it or the canvas keeps showing a
 * transition the project no longer has.
 */
export function syncTransitionBridgeFromProject(): void {
  const bridge = getTransitionBridge();
  if (!bridge.isInitialized()) return;
  bridge.syncFromTracks(useProjectStore.getState().project.timeline.tracks);
}
