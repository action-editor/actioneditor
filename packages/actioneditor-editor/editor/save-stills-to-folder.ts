import {
	type UploadedSourceFile,
	uploadToSource,
} from "../services/pipeline-source-upload";
import type { LibraryFolderPick } from "./library-folder-pick";

function filenameBase(prompt: string): string {
	const slug = prompt
		.trim()
		.slice(0, 48)
		.replace(/[^\w\s-]+/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return slug || "generated";
}

function extForType(contentType: string): string {
	const t = (contentType || "").toLowerCase();
	if (t.includes("png")) return "png";
	if (t.includes("webp")) return "webp";
	if (t.includes("gif")) return "gif";
	return "jpg";
}

/** Name a generated image after its prompt, numbering only a multi-image run. */
export function generatedStillFileName(
	prompt: string,
	contentType: string,
	index = 0,
	total = 1,
): string {
	const ext = extForType(contentType);
	const base = filenameBase(prompt);
	return total > 1 ? `${base}-${index + 1}.${ext}` : `${base}.${ext}`;
}

/**
 * The bytes behind a library or CDN image URL.
 *
 * Exported because reading an image back out of the library is not only a
 * saving concern: a model that runs in this tab needs the pixels, not a link,
 * and the two ways that can fail — a CDN that omits CORS, a private object that
 * needs the session cookie — are the same ones handled here.
 */
export async function blobFromStillUrl(url: string): Promise<Blob> {
	try {
		const res = await fetch(url);
		if (res.ok) {
			const blob = await res.blob();
			if (blob.size > 0) return blob;
		}
	} catch {
		/* CDN often omits CORS — fall through to the cookie proxy. */
	}
	const res = await fetch("/api/ai-content/fetch-still", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ url }),
	});
	if (!res.ok) {
		const json = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(
			json.error || `Could not download generated image (${res.status})`,
		);
	}
	const blob = await res.blob();
	if (blob.size === 0) throw new Error("Generated image was empty");
	return blob;
}

/** The same bytes as a `File`, for the APIs that want a name and a type. */
export async function fileFromStillUrl(
	url: string,
	fallbackName = "source",
): Promise<File> {
	const blob = await blobFromStillUrl(url);
	const type = blob.type || "image/png";
	const fromUrl = url.split("?")[0].split("/").pop();
	const name =
		fromUrl && /\.[a-z0-9]{2,5}$/i.test(fromUrl)
			? fromUrl
			: `${fallbackName}.${extForType(type)}`;
	return new File([blob], name, { type });
}

function upload(
	blob: Blob,
	dest: LibraryFolderPick,
	name: string,
): Promise<UploadedSourceFile> {
	return uploadToSource({
		provider: dest.provider,
		sourceId: dest.sourceId,
		parentFolderId: dest.folderId,
		file: new File([blob], name, { type: blob.type || "image/jpeg" }),
	});
}

export async function saveStillsToLibraryFolder(opts: {
	stills: Array<{ url: string }>;
	dest: LibraryFolderPick;
	prompt: string;
}): Promise<void> {
	for (const [i, still] of opts.stills.entries()) {
		const blob = await blobFromStillUrl(still.url);
		const name = generatedStillFileName(
			opts.prompt,
			blob.type,
			i,
			opts.stills.length,
		);
		await upload(blob, opts.dest, name);
	}
}

/**
 * Save an image that was generated in this tab.
 *
 * The cloud paths always have a URL to copy from because the backend already
 * stored the image; a local run has bytes and nothing else. So this uploads
 * unconditionally, and callers must not gate it on `libraryFolderNeedsCopy` —
 * that exemption only holds for images the backend already put in My Files.
 */
export function saveBlobToLibraryFolder(opts: {
	blob: Blob;
	dest: LibraryFolderPick;
	prompt: string;
}): Promise<UploadedSourceFile> {
	return upload(
		opts.blob,
		opts.dest,
		generatedStillFileName(opts.prompt, opts.blob.type),
	);
}
