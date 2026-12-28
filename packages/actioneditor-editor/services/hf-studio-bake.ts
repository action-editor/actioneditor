/**
 * A Blender bake or edit of a library object's model run from the tab on the person's own Hugging
 * Face: "Where work runs" → Set rooms in 3D puts My
 * Hugging Face first and it is connected. Blender runs on the studio Space's CPU (no GPU minutes).
 *
 * 1. Our server checks a folder of the person's own could keep the model, the source is a model of
 *    theirs and no other job is filing the object, and answers the Space's settings (`op: "tab"`).
 * 2. The Space reads the source from its address and runs Blender (`object_bake`).
 * 3. The tab saves the new model to their own folder (services/model-save.ts) and our server files
 *    it on the object (`op: "attach"`).
 *
 * An object kept in this browser (services/local-library.ts) is answered here instead of by our
 * server: its `local://` model is sent to the Space first, and the new model is kept here.
 */

import type { FiledModel } from "@/lib/object/models";
import { openStudioSession, uploadToSpace } from "./hf-studio-runner";
import { isLocalObjectId, libraryFetch, loadLibraryMedia, saveLibraryMedia } from "./local-library";
import { saveModelFromTab } from "./model-save";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function bakeRoute<T>(fetchImpl: FetchLike, body: Record<string, unknown>): Promise<T> {
	const res = await fetchImpl("/api/objects/bake", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(out.error || `The bake could not run (${res.status}).`);
	return out;
}

export interface StudioBakeResult extends FiledModel {
	ok: true;
	status: "done";
	objectId: string;
	glbUrl: string;
	usedBlender: true;
	ranOn: "huggingface";
}

/**
 * `mode: "bake"` is object_bake_blender (a stored .glb into an object, by `objectId` or `name`);
 * `mode: "edit"` is object_edit_mesh (an object's own model, by `objectId`).
 */
export async function runObjectBakeOnHuggingFace(opts: {
	mode: "bake" | "edit";
	args: Record<string, unknown>;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
	fetchImpl?: FetchLike;
}): Promise<StudioBakeResult> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	const routeFetch: FetchLike = opts.fetchImpl ?? libraryFetch;
	const say = (text: string) => opts.onStatus?.(text);
	const a = opts.args;
	const plan = await bakeRoute<{ objectId: string; name: string; sourceUrl: string; ops: string[] }>(routeFetch, {
		op: "tab",
		mode: opts.mode,
		kind: a.kind,
		sourceUrl: a.sourceUrl,
		objectId: a.objectId,
		name: a.name,
		ops: a.ops,
		held: a.held === true,
	});
	const session = await openStudioSession({ signal: opts.signal, fetchImpl, onWaking: () => say("Waking your Hugging Face studio…") });
	let source = plan.sourceUrl;
	if (source.startsWith("local://")) {
		const blob = await loadLibraryMedia(source);
		if (!blob) throw new Error("This object's model is not in this browser.");
		[source] = await uploadToSpace(fetchImpl, [new File([blob], "model.glb", { type: "model/gltf-binary" })], ["model/gltf-binary"]);
		if (!source) throw new Error("Your Hugging Face studio did not take the model.");
	}
	say(`Baking ${plan.name} in Blender (${plan.ops.join(", ")})…`);
	const baked = await session.run({ kind: "object_bake", params: { source, ops: plan.ops } });
	const at = baked.files.find((f) => /\.glb$/i.test(f)) ?? baked.files[0];
	if (!at) throw new Error(baked.status ? `Hugging Face: ${baked.status}` : "Blender made no model.");
	say("Saving the model to your storage…");
	const res = await fetchImpl(at, { signal: opts.signal });
	if (!res.ok) throw new Error(`Couldn't download the result from Hugging Face (${res.status}).`);
	const name = plan.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "model";
	const model = await res.blob();
	const url = isLocalObjectId(plan.objectId)
		? await saveLibraryMedia(new Blob([model], { type: "model/gltf-binary" }))
		: await saveModelFromTab(model, `${name}-baked-${Date.now()}.glb`, { fetchImpl, signal: opts.signal });
	const { objectId, glbUrl, objectUsesThisModel, objectModelUrl, modelNote } = await bakeRoute<{ objectId: string; glbUrl: string } & FiledModel>(routeFetch, { op: "attach", objectId: plan.objectId, glbUrl: url });
	return { ok: true, status: "done", objectId, glbUrl, objectUsesThisModel, objectModelUrl, ...(modelNote ? { modelNote } : {}), usedBlender: true, ranOn: "huggingface" };
}
