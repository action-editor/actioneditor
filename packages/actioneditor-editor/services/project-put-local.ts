/**
 * `project_put_local`: keep a whole project, and the files it holds by blob,
 * in this browser, as a guest's save does (local-projects.ts). The tab of a
 * person's own Hugging Face Space runs it when their editor sends a project
 * to render; `editor_open` then loads it
 * here and `editor_export_video` renders it.
 *
 * The files are read only from the Space program's own loopback address
 * (workers/browser-editor-space/node-direct/editor-tab.ts, `/input/<sha>?k=`),
 * so an AI agent connected to someone's tab cannot use it to make the
 * browser fetch an address it names.
 *
 * Browser only; nothing here talks to a server of ours.
 */

import type { MediaMetadata } from "@actioneditor/core";
import { isLocalTemplateId } from "@/lib/editor/session";

export const PROJECT_PUT_LOCAL_TOOL = "project_put_local";

export const PROJECT_PUT_LOCAL_DESCRIPTOR = {
	name: PROJECT_PUT_LOCAL_TOOL,
	description:
		"Keep a whole project in this browser, as a guest's save does, so editor_open can load it: a ShotStack-shaped edit whose files are named by local://<blobId> srcs, and each file read from the Space's own input address. Used by a person's own Hugging Face Space to render a project their editor sent. Returns { ok, templateId, files }.",
	inputSchema: {
		type: "object",
		properties: {
			templateId: { type: "string", description: "A local template id (local_…)." },
			name: { type: "string" },
			edit: { type: "object", description: "The ShotStack-shaped edit." },
			media: {
				type: "array",
				items: {
					type: "object",
					properties: {
						blobId: { type: "string" },
						src: { type: "string", description: "nl-blob:<sha256>, which the Space turns into its own input address." },
						name: { type: "string" },
						type: { type: "string", enum: ["video", "audio", "image", "model"] },
						metadata: { type: "object" },
					},
					required: ["blobId", "src", "type"],
				},
			},
		},
		required: ["templateId", "edit", "media"],
	},
	core: false,
};

/** The Space program's input address: loopback, a sha256 and its token. */
const SPACE_INPUT = /^http:\/\/127\.0\.0\.1:\d{2,5}\/input\/[0-9a-f]{64}\?k=[A-Za-z0-9_-]+$/;
const BLOB_ID = /^[A-Za-z0-9_-]{1,120}$/;
const MEDIA_TYPES = new Set(["video", "audio", "image", "model"]);

export interface PutLocalFile {
	blobId: string;
	src: string;
	name: string;
	type: "video" | "audio" | "image" | "model";
	metadata?: MediaMetadata;
}

/** The arguments, checked; throws with what is wrong. */
export function parsePutLocalArgs(args: Record<string, unknown>): { templateId: string; name: string; edit: Record<string, unknown>; media: PutLocalFile[] } {
	const templateId = typeof args.templateId === "string" ? args.templateId : "";
	if (!isLocalTemplateId(templateId)) throw new Error("templateId must be a local template id (local_…).");
	const edit = args.edit;
	if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new Error("edit must be an object.");
	if (!Array.isArray(args.media)) throw new Error("media must be a list.");
	const media = args.media.map((m, i): PutLocalFile => {
		const f = m as Record<string, unknown>;
		if (typeof f?.blobId !== "string" || !BLOB_ID.test(f.blobId)) throw new Error(`media[${i}].blobId is not usable.`);
		if (typeof f.src !== "string" || !SPACE_INPUT.test(f.src)) throw new Error(`media[${i}].src must be the Space's own input address.`);
		if (typeof f.type !== "string" || !MEDIA_TYPES.has(f.type)) throw new Error(`media[${i}].type must be video, audio, image or model.`);
		return {
			blobId: f.blobId,
			src: f.src,
			name: typeof f.name === "string" && f.name ? f.name.slice(0, 300) : f.blobId,
			type: f.type as PutLocalFile["type"],
			...(f.metadata && typeof f.metadata === "object" ? { metadata: f.metadata as MediaMetadata } : {}),
		};
	});
	const name = typeof args.name === "string" && args.name.trim() ? args.name.trim().slice(0, 200) : "Sent project";
	return { templateId, name, edit: edit as Record<string, unknown>, media };
}

export async function projectPutLocal(
	args: Record<string, unknown>,
	onProgress?: (p: { message?: string; progress?: number }) => void,
): Promise<{ ok: true; templateId: string; files: number }> {
	const { templateId, name, edit, media } = parsePutLocalArgs(args);
	const [{ saveMediaBlob }, { writeLocalTemplate }] = await Promise.all([import("./media-storage"), import("./local-projects")]);
	for (const [i, file] of media.entries()) {
		onProgress?.({ message: `Keeping ${file.name} (${i + 1} of ${media.length})`, progress: Math.round((i / Math.max(1, media.length)) * 90) });
		const res = await fetch(file.src);
		if (!res.ok) throw new Error(`${file.name} could not be read (${res.status}).`);
		const blob = await res.blob();
		await saveMediaBlob(templateId, file.blobId, blob, file.metadata ?? ({} as MediaMetadata));
	}
	await writeLocalTemplate({
		id: templateId,
		name,
		edit,
		media: media.map((f) => ({ blobId: f.blobId, name: f.name, type: f.type })),
		background: true,
	});
	onProgress?.({ message: "Project kept", progress: 100 });
	return { ok: true, templateId, files: media.length };
}
