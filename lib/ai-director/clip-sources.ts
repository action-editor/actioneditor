/**
 * Videos the director should clip. A pick in the help panel wins. Otherwise
 * the videos already checked under Sources on the pipeline in use.
 */

import { readActiveRail } from "@/lib/editor/active-rail";
import { getEditorHost } from "@/packages/editor-host";

export interface DirectorClipFile {
	fileId: string;
	provider: string;
	name: string;
	sourceId?: string;
	url?: string;
	contentType?: string;
}

export type DirectorMediaKind = "video" | "audio" | "image" | "other";

const VIDEO_NAME = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;
const AUDIO_NAME = /\.(mp3|wav|m4a|aac|ogg|flac|opus)$/i;
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|heic|avif|svg)$/i;

export function directorMediaKind(file: {
	name?: string;
	contentType?: string;
}): DirectorMediaKind {
	const type = (file.contentType ?? "").toLowerCase();
	const name = file.name ?? "";
	// The content type wins over the name: a mic recording is audio/webm, and
	// .webm is on the video list, so the extension alone called it a video.
	if (type.startsWith("video/")) return "video";
	if (type.startsWith("audio/")) return "audio";
	if (type.startsWith("image/")) return "image";
	if (VIDEO_NAME.test(name)) return "video";
	if (AUDIO_NAME.test(name)) return "audio";
	if (IMAGE_NAME.test(name)) return "image";
	return "other";
}

const NOT_VIDEO_NAME = /\.(png|jpe?g|gif|webp|heic|pdf|docx?|txt|mp3|wav|m4a)$/i;

/** A source row that clip ideas can run on. */
export function isClipSourceFile(file: {
	name?: string;
	contentType?: string;
}): boolean {
	const type = (file.contentType ?? "").toLowerCase();
	if (type.startsWith("video/")) return true;
	if (
		type.startsWith("image/") ||
		type.startsWith("audio/") ||
		type.includes("pdf")
	) {
		return false;
	}
	const name = file.name ?? "";
	if (VIDEO_NAME.test(name)) return true;
	if (NOT_VIDEO_NAME.test(name)) return false;
	return !type;
}

function kitRows(raw: unknown): DirectorClipFile[] {
	const values = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object"
			? Object.values(raw as Record<string, unknown>)
			: [];
	const out: DirectorClipFile[] = [];
	const seen = new Set<string>();
	for (const item of values) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const fileId = typeof row.fileId === "string" ? row.fileId.trim() : "";
		const provider = typeof row.provider === "string" ? row.provider.trim() : "";
		if (!fileId || !provider) continue;
		const key = `${provider}\0${fileId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const name =
			typeof row.name === "string" && row.name.trim() ? row.name.trim() : fileId;
		const contentType =
			typeof row.contentType === "string" ? row.contentType : undefined;
		out.push({
			fileId,
			provider,
			name,
			sourceId: typeof row.sourceId === "string" ? row.sourceId : undefined,
			url: typeof row.url === "string" ? row.url : undefined,
			contentType,
		});
	}
	return out;
}

export function clipFilesFromKit(raw: unknown): DirectorClipFile[] {
	return kitRows(raw).filter((file) => isClipSourceFile(file));
}

/** Videos, audio, and images the chat can offer as buttons. */
export function mediaFilesFromKit(raw: unknown): DirectorClipFile[] {
	return kitRows(raw).filter((file) => directorMediaKind(file) !== "other");
}

export function formatDirectorClipFiles(opts: {
	files: DirectorClipFile[];
	pipelineId?: string | null;
	from: "picked" | "pipeline" | "none";
}): string {
	const pipeline = opts.pipelineId ? `\npipelineId: ${opts.pipelineId}` : "";
	if (opts.from === "none" || opts.files.length === 0) {
		return `FILES: none.${pipeline}\nNo source video is selected. Ask for a file only when the user wants to clip footage they already have. A slideshow or an AI video does not need a provider or fileId. Do not invent one.`;
	}
	const where =
		opts.from === "picked"
			? "The user picked these files."
			: "The user did not pick files. These are the videos selected under Sources on the pipeline they are working in.";
	const lines = opts.files.map((file) => {
		const source = file.sourceId ? ` | sourceId=${file.sourceId}` : "";
		return `- ${file.name} | provider=${file.provider} | fileId=${file.fileId}${source}`;
	});
	const buttons =
		opts.files.length > 1
			? "\nTo clip one of these, ask which file in one sentence. Do not list the names. The chat shows each file as its own button. A slideshow does not need you to pick one."
			: "";
	return `${where}\nFILES:\n${lines.join("\n")}${pipeline}${buttons}`;
}

/** Pipeline last opened in the signed-in editor's rail. */
export function workingPipelineId(): string | null {
	if (typeof window === "undefined" || !getEditorHost().libraries.account) return null;
	try {
		return readActiveRail("pipeline", "account");
	} catch {
		return null;
	}
}

export async function fetchPipelineClipFiles(pipelineId: string): Promise<DirectorClipFile[]> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return [];
	const data = (await res.json().catch(() => null)) as {
		configs?: Array<{
			id: string;
			generation_settings?: { selectedFiles?: unknown };
			source_kit?: { selectedFiles?: unknown };
		}>;
	} | null;
	const config = data?.configs?.find((row) => row.id === pipelineId);
	if (!config) return [];
	return clipFilesFromKit(
		config.source_kit?.selectedFiles ?? config.generation_settings?.selectedFiles,
	);
}

export interface DirectorPipelineSources {
	files: DirectorClipFile[];
	brandText: string;
}

/** Media on the pipeline, plus the brand guide text when one is saved. */
export async function fetchPipelineDirectorSources(
	pipelineId: string,
): Promise<DirectorPipelineSources> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return { files: [], brandText: "" };
	const data = (await res.json().catch(() => null)) as {
		configs?: Array<{
			id: string;
			generation_settings?: { selectedFiles?: unknown; brandGuide?: unknown };
			source_kit?: { selectedFiles?: unknown; brandGuide?: unknown };
		}>;
	} | null;
	const config = data?.configs?.find((row) => row.id === pipelineId);
	if (!config) return { files: [], brandText: "" };
	const raw =
		config.source_kit?.selectedFiles ?? config.generation_settings?.selectedFiles;
	const { formatBrandGuideForPrompt, parseBrandGuide } = await import("@/lib/pipeline/brand-guide");
	const guide = parseBrandGuide(
		config.source_kit?.brandGuide ?? config.generation_settings?.brandGuide,
	);
	return {
		files: mediaFilesFromKit(raw),
		brandText: formatBrandGuideForPrompt(guide),
	};
}
