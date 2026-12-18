import { collageGrid, type AiContentTileLayout } from "@/lib/ai-content/stills";
import { blobOfMediaUrl, keepFile } from "../services/local-storylines";

async function loadImage(url: string): Promise<HTMLImageElement> {
	// Read as bytes first, so a guest's `local://` still loads as an account's https one does.
	const src = URL.createObjectURL(await blobOfMediaUrl(url));
	try {
		return await new Promise((resolve, reject) => {
			const img = new Image();
			img.onload = () => resolve(img);
			img.onerror = () => reject(new Error(`Failed to load still ${url}`));
			img.src = src;
		});
	} finally {
		URL.revokeObjectURL(src);
	}
}

export async function collageStillsToUrl(
	stills: string[],
	tileLayout: AiContentTileLayout,
	size = 1024,
): Promise<string> {
	if (stills.length === 0) throw new Error("No stills to collage");
	if (stills.length === 1) return stills[0];
	const images = await Promise.all(stills.map(loadImage));
	const { cols, rows } = collageGrid(stills.length, tileLayout);
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("No canvas");
	ctx.fillStyle = "#d8d8d8";
	ctx.fillRect(0, 0, size, size);
	const gutter = 8;
	const cellW = (size - gutter * (cols + 1)) / cols;
	const cellH = (size - gutter * (rows + 1)) / rows;
	images.forEach((img, i) => {
		const c = i % cols;
		const r = Math.floor(i / cols);
		const x = gutter + c * (cellW + gutter);
		const y = gutter + r * (cellH + gutter);
		const scale = Math.min(cellW / img.width, cellH / img.height);
		const w = img.width * scale;
		const h = img.height * scale;
		ctx.drawImage(img, x + (cellW - w) / 2, y + (cellH - h) / 2, w, h);
	});
	const blob = await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("collage failed"))), "image/jpeg", 0.92);
	});
	// An account's storage, or for a guest this browser.
	return keepFile(blob, `ai-content-collage-${Date.now()}.jpg`, "image/jpeg");
}
