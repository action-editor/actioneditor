/**
 * Put a file on the person's own disk: a render, a generated still, a library
 * item. With `ask` (from a click) and the File System Access API, a save
 * dialog lets them pick where; otherwise the browser's download does it.
 * Browser-safe; nothing here talks to a server.
 */

const MIME_EXT: Record<string, string> = {
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"audio/wav": "wav",
	"audio/mpeg": "mp3",
	"audio/webm": "webm",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

export function extensionForType(type: string): string | null {
	return MIME_EXT[type.split(";")[0].trim().toLowerCase()] ?? null;
}

/** `name` with an extension that matches the blob, when it has none. */
export function fileNameFor(name: string, blob: Blob): string {
	const trimmed = name.trim() || "file";
	if (/\.[a-z0-9]{2,5}$/i.test(trimmed)) return trimmed;
	const ext = extensionForType(blob.type);
	return ext ? `${trimmed}.${ext}` : trimmed;
}

function canAsk(): boolean {
	try {
		return typeof window !== "undefined" && "showSaveFilePicker" in window && window.self === window.top;
	} catch {
		return false;
	}
}

/**
 * Save `blob` to this computer. Returns how it was saved, or "cancelled" when
 * the person closed the dialog.
 */
export async function saveBlobToComputer(
	blob: Blob,
	name: string,
	opts: { ask?: boolean } = {},
): Promise<"picked" | "downloaded" | "cancelled"> {
	const filename = fileNameFor(name, blob);
	if (opts.ask && canAsk()) {
		const w = window as Window & {
			showSaveFilePicker?: (o: {
				suggestedName?: string;
				types?: { description: string; accept: Record<string, string[]> }[];
			}) => Promise<FileSystemFileHandle>;
		};
		try {
			const ext = extensionForType(blob.type);
			const handle = await w.showSaveFilePicker!({
				suggestedName: filename,
				...(ext && blob.type ? { types: [{ description: blob.type, accept: { [blob.type]: [`.${ext}`] } }] } : {}),
			});
			const writable = await handle.createWritable();
			await writable.write(blob);
			await writable.close();
			return "picked";
		} catch (err) {
			if ((err as Error).name === "AbortError") return "cancelled";
			// Any other failure: the plain download still works.
		}
	}
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
	return "downloaded";
}
