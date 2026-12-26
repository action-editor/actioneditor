/**
 * Browser bundle entry for the crop tool's automatic reframe: the editor's own tool, engine and
 * face finder on a video made here, of one drawn person standing to the right.
 */
import { BufferTarget, CanvasSource, Output, WebMOutputFormat } from "mediabunny";
import { createFaceDetector } from "../../packages/actioneditor-core/src/ai/face-detector-provider";
import { editorSetCrop } from "../../packages/actioneditor-editor/services/mcp-editor-ops/styling";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { waitForEditorReady } from "../../lib/editor/automation";

const WIDTH = 1280;
const HEIGHT = 720;

type Draw = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** A street at midday with one person in it; `head` is how wide their head is, in pixels. */
function drawPerson(g: Draw, cx: number, cy: number, head: number) {
	const s = head / 0.84;
	const sky = g.createLinearGradient(0, 0, 0, HEIGHT);
	sky.addColorStop(0, "#9fb4c4");
	sky.addColorStop(1, "#6e7a72");
	g.fillStyle = sky;
	g.fillRect(0, 0, WIDTH, HEIGHT);
	const oval = (x: number, y: number, rx: number, ry: number, fill: string | CanvasGradient) => {
		g.fillStyle = fill;
		g.beginPath();
		g.ellipse(cx + x * s, cy + y * s, rx * s, ry * s, 0, 0, Math.PI * 2);
		g.fill();
	};
	oval(0, 1.35, 0.95, 0.6, "#2d4a63");
	oval(0, 0.6, 0.22, 0.4, "#c08f70");
	oval(0, -0.12, 0.52, 0.66, "#2b1d14");
	const skin = g.createRadialGradient(cx - 0.1 * s, cy - 0.1 * s, 0.1 * s, cx, cy, 0.7 * s);
	skin.addColorStop(0, "#ecc3a4");
	skin.addColorStop(1, "#b98766");
	oval(0, 0.05, 0.42, 0.56, skin);
	for (const eye of [-0.17, 0.17]) {
		oval(eye, -0.1, 0.095, 0.035, "#4a2f22");
		oval(eye, -0.02, 0.085, 0.045, "#f6f1ec");
		oval(eye, -0.02, 0.042, 0.045, "#2a1a12");
	}
	oval(0, 0.17, 0.06, 0.05, "#a87558");
	oval(0, 0.33, 0.14, 0.045, "#a34b48");
}

async function video(seconds: number, cx: number, cy: number, head: number): Promise<File> {
	const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
	const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	const target = new BufferTarget();
	const output = new Output({ format: new WebMOutputFormat(), target });
	const source = new CanvasSource(canvas, { codec: "vp8", bitrate: 2_000_000 });
	output.addVideoTrack(source, { frameRate: 10 });
	await output.start();
	for (let i = 0; i < seconds * 10; i++) {
		drawPerson(g, cx, cy, head);
		await source.add(i / 10, 1 / 10);
	}
	await output.finalize();
	return new File([target.buffer as ArrayBuffer], "street.webm", { type: "video/webm" });
}

/** A new landscape project with that video on it; answers the clip's id. */
async function streetProject(head: number) {
	await waitForEditorReady();
	const store = useProjectStore.getState();
	store.createNewProject("Street", { width: WIDTH, height: HEIGHT, frameRate: 30 });
	const imported = await store.importMedia(await video(1.5, 900, 330, head));
	if (!imported.success) throw new Error(imported.error?.message ?? "The video was not imported");
	const { project } = useProjectStore.getState();
	const media = project.mediaLibrary.items[project.mediaLibrary.items.length - 1];
	await useProjectStore.getState().addTrack("video");
	const track = useProjectStore.getState().project.timeline.tracks[0];
	const added = await useProjectStore.getState().addClip(track.id, media.id, 0);
	if (!added.success) throw new Error(added.error?.message ?? "The clip was not added");
	const clip = useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips)[0];
	return clip.id;
}

/** The canvas, and the window the clip shows on its first frame. */
function state() {
	const { project } = useProjectStore.getState();
	const clip = project.timeline.tracks.flatMap((t) => t.clips)[0];
	const at = (property: string) => clip.keyframes.filter((k) => k.property === property).map((k) => k.value as number);
	return {
		width: project.settings.width,
		height: project.settings.height,
		crop: clip.transform.crop ?? null,
		keyframes: { x: at("crop.x"), y: at("crop.y"), width: at("crop.width"), height: at("crop.height") },
	};
}

/** The faces the editor's face finder reports on one still of that street. */
async function faces(head: number) {
	const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
	drawPerson(canvas.getContext("2d") as OffscreenCanvasRenderingContext2D, 900, 330, head);
	const finder = await createFaceDetector();
	const found = await finder.detect(canvas.transferToImageBitmap());
	return { finder: finder.name, found };
}

/** The video as a guest's reopened project has it: the file, under an address only this browser knows. */
function keptInBrowser() {
	useProjectStore.setState(({ project }) => ({
		project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: project.mediaLibrary.items.map((m) => ({ ...m, originalUrl: `local://${m.id}` })) } },
	}));
}

const api = {
	streetProject,
	keptInBrowser,
	state,
	faces,
	crop: (args: Record<string, unknown>) => editorSetCrop(args) as Promise<Record<string, unknown>>,
	updateSettings: (settings: { width?: number; height?: number }) => useProjectStore.getState().updateSettings(settings),
};

declare global {
	interface Window {
		__reframeTool: typeof api;
	}
}

window.__reframeTool = api;
