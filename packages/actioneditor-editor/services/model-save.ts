/**
 * Saves a 3D model this tab made (a set room or an object bake on the person's own Hugging Face)
 * to a folder of the person's own, in the server's order (lib/storage/model-upload.ts): the outputs
 * folder (an upload address, then a confirm), else the uploads folder through the My Files upload,
 * which passes a .glb over HighLevel by type. Answers the model's address.
 */

import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { sendDirectUpload, type DirectUploadAddress } from "@/lib/storage/direct-upload";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function modelRoute<T>(fetchImpl: FetchLike, body: Record<string, unknown>): Promise<T> {
	const res = await fetchImpl("/api/storage/model-upload", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(out.error || `The model could not be saved (${res.status}).`);
	return out;
}

export async function saveModelFromTab(
	blob: Blob,
	filename: string,
	opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<string> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	const contentType = "model/gltf-binary";
	const offer = await modelRoute<{ target: "destination"; upload: DirectUploadAddress & { output_token: string } } | { target: "my-files" }>(
		fetchImpl,
		{ op: "offer", filename, contentType },
	);
	if (offer.target === "destination") {
		const sent = await sendDirectUpload(offer.upload, new File([blob], filename, { type: contentType }), { name: filename, signal: opts.signal });
		if (!sent.ok) throw new Error(`Your storage folder did not take the model (${sent.status}).`);
		const { url } = await modelRoute<{ url: string }>(fetchImpl, { op: "confirm", token: offer.upload.output_token, filename, contentType });
		return url;
	}
	const saved = await uploadToAppStorage({ blob, filename, contentType, kind: "generated" });
	if (!saved.url) throw new Error("The model was saved without an address. Try again.");
	return saved.url;
}
