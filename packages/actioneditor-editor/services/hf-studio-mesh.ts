/**
 * A product's 3D model from one photo, run from the tab on the person's own Hugging Face: "Where
 * work runs" → Product 3D puts My Hugging Face first and it is connected. The studio Space makes it
 * with TRELLIS as the GPU boxes do (workers/zerogpu-studio/product_mesh.py), on their ZeroGPU
 * minutes: about a minute of GPU time, the texture baked on the Space's CPU.
 *
 * 1. Our server checks a folder of the person's own could keep the model and the photo may be built
 *    from, and makes or opens the object (`op: "tab"`). A call that names no object skips this.
 * 2. The Space reads the photo from its address and makes the model (`product_mesh`).
 * 3. The tab saves the model to their own folder (services/model-save.ts) and our server files it
 *    on the object (`op: "attach"`).
 *
 * An object kept in this browser (services/local-library.ts) is answered here instead of by our
 * server: its `local://` photo is sent to the Space first, and the model is kept here.
 */

import type { FiledModel } from "@/lib/object/models";
import { openStudioSession, uploadToSpace } from "./hf-studio-runner";
import { isLocalObjectId, libraryFetch, loadLibraryMedia, saveLibraryMedia } from "./local-library";
import { saveModelFromTab } from "./model-save";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The most GPU calls one model may take on the Space: the glass stand-in, the backdrop, the mesh and its one retry. */
export const STUDIO_MESH_BUDGET = 5;

async function meshRoute<T>(fetchImpl: FetchLike, body: Record<string, unknown>): Promise<T> {
	const res = await fetchImpl("/api/objects/generate-mesh", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(out.error || `The 3D model could not start (${res.status}).`);
	return out;
}

export interface StudioMeshResult extends Partial<FiledModel> {
	ok: true;
	status: "done";
	glbUrl: string;
	url: string;
	objectId?: string;
	objectName?: string;
	glassStandIn: boolean;
	model: "trellis";
	ranOn: "huggingface";
}

/**
 * Where a model is, for a caller that shows it in the person's language (the object panel): the
 * status texts are English, as the Space's API answers.
 */
export type StudioMeshStage = "waking" | "starting" | "glass" | "sharpening" | "backdrop" | "building" | "retry" | "saving";

/** The stage a status of the Space's `product_mesh` names (workers/zerogpu-studio/app.py), else null. */
export function studioMeshStage(status: string): StudioMeshStage | null {
	if (status.startsWith("Preparing a solid stand-in")) return "glass";
	if (status.startsWith("Sharpening the photo")) return "sharpening";
	if (status.startsWith("Putting the product on a plain backdrop")) return "backdrop";
	if (status.startsWith("Building the 3D model")) return "building";
	if (status.startsWith("The model came out flat")) return "retry";
	return null;
}

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40) || "model"
	);
}

/**
 * `args`: the photo (`image` or `imageUrl`: an http(s) address, or `local://` for one kept in this
 * browser), `objectId` or `name` (the object the model is filed on; neither: the model is only
 * saved), `photoName`, `photos`, `clearGlass`, and `held` when our server held the job for this tab.
 * `photoBytes` reads a photo named another way (a media id of the open project).
 */
export async function runProductMeshOnHuggingFace(opts: {
	args: Record<string, unknown>;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
	onStage?: (stage: StudioMeshStage) => void;
	fetchImpl?: FetchLike;
	photoBytes?: (ref: string) => Promise<Blob | null>;
}): Promise<StudioMeshResult> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	// The object steps: our server, or this browser for an object kept here.
	const routeFetch: FetchLike = opts.fetchImpl ?? libraryFetch;
	const say = (text: string, stage?: StudioMeshStage | null) => {
		opts.onStatus?.(text);
		if (stage) opts.onStage?.(stage);
	};
	const a = opts.args;
	const photo = str(a.image) || str(a.imageUrl);
	if (!photo) throw new Error("A 3D model needs a photo of the product.");
	const clearGlass = a.clearGlass === true;
	const filed = Boolean(str(a.objectId) || str(a.name));
	// A held job whose photo is a media id of the open video: our server already made or opened its
	// object (lib/mcp/relay.ts), and has no address to check again.
	const named = /^https?:\/\//i.test(photo) || photo.startsWith("local://");
	const plan = !filed
		? null
		: !named && a.held === true && str(a.objectId)
			? { objectId: str(a.objectId), name: "", image: photo }
			: await meshRoute<{ objectId: string; name: string; image: string }>(routeFetch, {
				op: "tab",
				imageUrl: photo,
				objectId: a.objectId,
				name: a.name,
				photoName: a.photoName,
				photos: a.photos,
				clearGlass,
				keepLocal: a.keepLocal === true,
				held: a.held === true,
			});
	const session = await openStudioSession({ signal: opts.signal, fetchImpl, onWaking: () => say("Waking your Hugging Face studio…", "waking") });
	// The Space reads an address. A photo kept in this browser, or named by a media id, is sent to it first.
	let source = plan?.image ?? photo;
	if (!/^https?:\/\//i.test(source)) {
		const blob = source.startsWith("local://") ? await loadLibraryMedia(source) : ((await opts.photoBytes?.(source)) ?? null);
		if (!blob) throw new Error(source.startsWith("local://") ? "This photo is not in this browser." : "The photo must be an http(s) address or a file of the open video.");
		const type = blob.type || "image/jpeg";
		[source] = await uploadToSpace(fetchImpl, [new File([blob], "photo", { type })], [type]);
		if (!source) throw new Error("Your Hugging Face studio did not take the photo.");
	}
	// "starting", not "building": the Space's first steps (the glass stand-in, the backdrop) come before the build.
	say(`Making the 3D model${plan?.name ? ` of ${plan.name}` : ""} on your Hugging Face…`, "starting");
	const made = await session.run({ kind: "product_mesh", params: { image: source, clear_glass: clearGlass, budget: STUDIO_MESH_BUDGET } }, (status) => say(status, studioMeshStage(status)));
	const at = made.files.find((f) => /\.glb$/i.test(f));
	if (!at) throw new Error(made.status ? `Hugging Face: ${made.status}` : "Hugging Face made no model.");
	say("Saving the model to your storage…", "saving");
	const res = await fetchImpl(at, { signal: opts.signal });
	if (!res.ok) throw new Error(`Couldn't download the result from Hugging Face (${res.status}).`);
	const model = await res.blob();
	const local = plan ? isLocalObjectId(plan.objectId) : false;
	const url = local
		? await saveLibraryMedia(new Blob([model], { type: "model/gltf-binary" }))
		: await saveModelFromTab(model, `${slug(plan?.name || "product")}-3d-${Date.now()}.glb`, { fetchImpl, signal: opts.signal });
	const out: StudioMeshResult = { ok: true, status: "done", glbUrl: url, url, glassStandIn: clearGlass, model: "trellis", ranOn: "huggingface" };
	if (!plan) return out;
	const { objectId, glbUrl, objectUsesThisModel, objectModelUrl, modelNote } = await meshRoute<{ objectId: string; glbUrl: string } & FiledModel>(routeFetch, { op: "attach", objectId: plan.objectId, glbUrl: url });
	return { ...out, glbUrl, url: glbUrl, objectId, ...(plan.name ? { objectName: plan.name } : {}), objectUsesThisModel, objectModelUrl, ...(modelNote ? { modelNote } : {}) };
}
