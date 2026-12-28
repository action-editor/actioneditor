/**
 * The particle effects in the preview, drawn into the frame below the captions
 * with the export's own drawing (`ParticleEngine.draw`). The simulation is the
 * preview's own: a still or an export made in the same tab brings the shared
 * engine to other times.
 */
import { getParticleEngine, ParticleEngine } from "@actioneditor/core";

const previewEngine = new ParticleEngine();
let loadedVersion = -1;

/** Whether an effect runs at `time`, so that a frame with nothing else in it is drawn too. */
export function hasParticlesAt(time: number): boolean {
	return getParticleEngine()
		.getAllEffects()
		.some((e) => e.enabled && time >= e.startTime && time <= e.startTime + e.duration);
}

/** When the next effect starts, or null: playback goes on to it over a stretch with nothing in it. */
export function nextParticlesAfter(time: number): number | null {
	const starts = getParticleEngine()
		.getAllEffects()
		.filter((e) => e.enabled && e.startTime > time)
		.map((e) => e.startTime);
	return starts.length ? Math.min(...starts) : null;
}

/** False when there is nothing to draw. */
export function drawPreviewParticles(
	ctx: CanvasRenderingContext2D,
	time: number,
	canvasWidth: number,
	canvasHeight: number,
): boolean {
	const effects = getParticleEngine();
	if (loadedVersion !== effects.getChangeVersion()) {
		loadedVersion = effects.getChangeVersion();
		previewEngine.loadEffects(effects.getAllEffects());
	}
	previewEngine.setCanvasSize(canvasWidth, canvasHeight);
	previewEngine.advanceTo(time);
	return previewEngine.draw(ctx);
}
