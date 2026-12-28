/**
 * Which frames of multi-track playback the WebGPU composite may draw. Paused,
 * the preview draws through `drawFrameWithTransform`, as the export does; this
 * keeps playback on the same picture.
 */
import type { CanvasFit } from "@actioneditor/core";
import type { ClipTransform } from "./types";

type Size = { width: number; height: number };

/**
 * Whether the WebGPU composite draws a frame where it belongs. It stretches
 * every layer over the whole canvas and gives all of them one transform, so
 * only footage that fills the canvas as it is may go there.
 */
export function gpuCompositePlacesFrame(
	frame: Size,
	canvas: Size,
	t: ClipTransform,
	canvasFit: CanvasFit,
): boolean {
	const plain =
		t.position.x === 0 &&
		t.position.y === 0 &&
		t.scale.x === 1 &&
		t.scale.y === 1 &&
		t.rotation === 0 &&
		t.opacity === 1 &&
		!t.crop &&
		!t.fitBox &&
		!t.borderRadius &&
		!t.rotate3d?.x &&
		!t.rotate3d?.y &&
		!t.rotate3d?.z;
	return (
		plain &&
		canvasFit !== "none" &&
		Math.abs(frame.width / frame.height - canvas.width / canvas.height) < 0.005
	);
}
