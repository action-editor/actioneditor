/**
 * scene3d-preview.ts — composite `scene3d` tracks into the preview canvas.
 *
 * Deliberately thin: it resolves which scenes are live, calls the same
 * `Scene3DRenderer` the export uses, and stamps the result with the same
 * `viewportRect` maths. Nothing here approximates 3D in 2D — that shortcut is
 * why the particle overlay and `rotate3d` already look different on export.
 */

import {
	drawViewportImage,
	sceneEngine,
	viewportPoint,
	viewportRect,
	type Timeline,
} from "@actioneditor/core";

export async function renderScene3DTrackToCanvas(
	ctx: CanvasRenderingContext2D,
	trackId: string,
	timeline: Pick<Timeline, "tracks">,
	time: number,
	canvasWidth: number,
	canvasHeight: number,
): Promise<boolean> {
	const clips = sceneEngine
		.getSceneClipsForTrack(trackId)
		.filter(
			(clip) => time >= clip.startTime && time < clip.startTime + clip.duration,
		);
	if (clips.length === 0) return false;

	const { getScene3DRenderer } = await import("./scene3d-renderer");
	const renderer = getScene3DRenderer();

	let drew = false;
	for (const clip of clips) {
		const rect = viewportRect(clip.viewport, canvasWidth, canvasHeight);
		const objects = sceneEngine.getActiveObjectsForScene(
			timeline as Timeline,
			clip.id,
			time,
		);
		const frame = await renderer.render(
			clip,
			objects,
			time,
			rect.width,
			rect.height,
		);
		if (!frame) continue;
		drawViewportImage(ctx, frame, rect);
		drew = true;
	}
	return drew;
}

/**
 * The 3D object drawn under a canvas point (canvas pixels) at `time`, or null.
 * Scenes are asked topmost first, as `getActiveScenes` orders them; within a
 * scene the object nearest the camera wins. Only the object's own drawn
 * surface counts: a scene's viewport is often the whole canvas, and taking
 * every click inside it would leave nothing beneath selectable.
 */
export async function pickSceneObjectAt(
	timeline: Pick<Timeline, "tracks">,
	time: number,
	canvasX: number,
	canvasY: number,
	canvasWidth: number,
	canvasHeight: number,
): Promise<{ id: string; trackId: string } | null> {
	const scenes = sceneEngine.getActiveScenes(timeline, time);
	if (scenes.length === 0) return null;
	const { peekScene3DRenderer } = await import("./scene3d-renderer");
	const renderer = peekScene3DRenderer();
	if (!renderer) return null;
	for (const scene of scenes) {
		const point = viewportPoint(viewportRect(scene.viewport, canvasWidth, canvasHeight), canvasX, canvasY);
		if (!point) continue;
		const objects = sceneEngine.getActiveObjectsForScene(timeline as Timeline, scene.id, time);
		const id = renderer.pick(scene.id, point.u, point.v, objects.map((o) => o.id));
		const hit = id ? objects.find((o) => o.id === id) : undefined;
		if (hit) return { id: hit.id, trackId: hit.trackId };
	}
	return null;
}
