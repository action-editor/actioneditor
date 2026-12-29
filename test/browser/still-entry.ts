/** Browser bundle entry for still.spec.ts: the still of a finished video (lib/clip/still.ts), and videos made here to take it from. */
import { BufferTarget, CanvasSource, Output, WebMOutputFormat } from "mediabunny";
import { frameOf, keepStill } from "../../lib/clip/still";

const [W, H, SECONDS, FPS] = [1280, 720, 4, 10];

/** Four seconds: red, green, blue and yellow, a second each, with a white square on it; `darkUntil` seconds of black come first. */
async function clip(darkUntil: number): Promise<number[]> {
	const canvas = new OffscreenCanvas(W, H);
	const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	const target = new BufferTarget();
	const output = new Output({ format: new WebMOutputFormat(), target });
	const source = new CanvasSource(canvas, { codec: "vp8", bitrate: 1_500_000 });
	output.addVideoTrack(source, { frameRate: FPS });
	await output.start();
	for (let i = 0; i < SECONDS * FPS; i++) {
		const dark = i / FPS < darkUntil;
		g.fillStyle = dark ? "#000" : ["#d00000", "#00b000", "#0000d0", "#d0d000"][Math.floor(i / FPS)];
		g.fillRect(0, 0, W, H);
		g.fillStyle = "#fff";
		if (!dark) g.fillRect(W / 2, H / 2, W / 4, H / 4);
		await source.add(i / FPS, 1 / FPS);
	}
	await output.finalize();
	return [...new Uint8Array(target.buffer as ArrayBuffer)];
}

/** What a still shows: its type and size, the colour of its corner, and of its white square. */
async function look(blob: Blob) {
	const bitmap = await createImageBitmap(blob);
	const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d") as OffscreenCanvasRenderingContext2D;
	g.drawImage(bitmap, 0, 0);
	const at = (x: number, y: number) => [...g.getImageData(bitmap.width * x, bitmap.height * y, 1, 1).data].slice(0, 3).map((n) => (n > 100 ? 1 : 0)).join("");
	return { type: blob.type, size: [bitmap.width, bitmap.height], corner: at(0.1, 0.1), square: at(0.6, 0.6), bytes: blob.size };
}

const still = async (url: string) => {
	const blob = await frameOf(url);
	return blob && look(blob);
};

declare global {
	interface Window {
		__still: { clip: typeof clip; still: typeof still; keepStill: typeof keepStill };
	}
}
window.__still = { clip, still, keepStill };
