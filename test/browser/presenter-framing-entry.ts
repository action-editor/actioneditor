import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { AvatarLayerRenderer } from "../../packages/actioneditor-editor/editor/preview/avatar-layer-renderer";
import { LivePresenterLayer } from "../../packages/actioneditor-editor/editor/preview/live-presenter-layer";

const FILE = "/avatars/david.vrm";
const SIZE = 512;

/** How many rows are empty above the picture. */
function rowsAbove(draw: (ctx: CanvasRenderingContext2D) => void): number {
	const canvas = document.createElement("canvas");
	canvas.width = SIZE;
	canvas.height = SIZE;
	const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
	draw(ctx);
	const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
	for (let i = 3; i < data.length; i += 4) if (data[i] > 128) return Math.floor(i / 4 / SIZE);
	return SIZE;
}

/** Above a clip's presenter in the editor's preview, with `saved` in the block that its project keeps. */
async function previewed(saved: Record<string, unknown>): Promise<number> {
	const avatars = { clip: { source: "custom", customGlbUrl: FILE, visemes: [], ...saved } };
	const merge = [{ find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify({ v: 1, avatars }) }];
	const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, anchor: { x: 0.5, y: 0.5 }, rotation: 0, opacity: 1 };
	const project = { timeline: { tracks: [{ clips: [{ id: "clip", startTime: 0, duration: 5, transform }] }] } };
	const layer = new LivePresenterLayer({ getState: () => ({ getMetadata: () => ({ merge }) }) });
	await layer.sync(project);
	const rows = rowsAbove((ctx) => layer.renderInto(ctx, project, 0, SIZE, SIZE, true));
	layer.dispose();
	return rows;
}

/** Above the presenter as `bakeAvatarVideo` films one now. */
async function filmed(): Promise<number> {
	const renderer = new AvatarLayerRenderer(SIZE, SIZE);
	await renderer.loadAvatar(FILE);
	const rows = rowsAbove((ctx) => ctx.drawImage(renderer.render(), 0, 0));
	renderer.dispose();
	return rows;
}

const api = { previewed, filmed };

declare global {
	interface Window {
		__presenter: typeof api;
	}
}

window.__presenter = api;
