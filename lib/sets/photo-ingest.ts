/** Normalize listing stills before Blender / Qwen. Browser-safe helpers. */

const HEIC_EXT = /\.(heic|heif|avif|webp)$/i;

export function needsImageNormalize(nameOrUrl: string, contentType?: string | null): boolean {
	const type = (contentType ?? "").toLowerCase();
	if (
		type.includes("heic") ||
		type.includes("heif") ||
		type === "image/avif" ||
		type === "image/webp"
	) {
		return true;
	}
	return HEIC_EXT.test(nameOrUrl.split("?")[0] ?? "");
}

/**
 * Apply EXIF orientation when the runtime exposes it (createImageBitmap).
 * Returns a JPEG blob, or the original file when conversion is unnecessary
 * or unsupported.
 */
export async function normalizeListingPhoto(
	file: Blob,
	opts: { name?: string; contentType?: string | null } = {},
): Promise<Blob> {
	const name = opts.name ?? "";
	const type = opts.contentType ?? file.type;
	const must = needsImageNormalize(name, type);
	if (typeof createImageBitmap !== "function") return file;
	try {
		const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
		if (!must && bitmap.width > 0) {
			bitmap.close();
			return file;
		}
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const ctx = canvas.getContext("2d");
		if (!ctx) {
			bitmap.close();
			return file;
		}
		ctx.drawImage(bitmap, 0, 0);
		bitmap.close();
		const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
		return out;
	} catch {
		return file;
	}
}

export function jpegName(original: string): string {
	const base = original.replace(/\.[^.]+$/, "") || "photo";
	return `${base}.jpg`;
}
