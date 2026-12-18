"use client";

/**
 * Files in this browser that a Product Lab offer can use: the open project's
 * media library (pictures and videos generated or imported in the tab) and the
 * files on This computer. An offer keeps a reference, never a copy:
 * `local-media:<blob id>` or `local-source:<file id>`; the zip reads the bytes.
 */
import { useTranslations } from "use-intl";
import { useEffect, useMemo, useState } from "react";
import { localMediaIdOf } from "@/lib/editor/session";
import type { AssetKind } from "@/lib/product-lab";
import { useProjectStore } from "../../stores/project-store";
import { loadMediaRecord } from "../../services/media-storage";
import { getLocalFile, listLocalSources, type LocalSourceSummary } from "../../services/local-sources";

export type LocalPickedFile = {
	ref: string;
	name: string;
	/** image | video | audio | other */
	media: "image" | "video" | "audio" | "other";
	contentType?: string;
};

const MEDIA_REF = "local-media:";
const SOURCE_REF = "local-source:";

export function isLocalFileRef(ref: string | null | undefined): boolean {
	return !!ref && (ref.startsWith(MEDIA_REF) || ref.startsWith(SOURCE_REF));
}

/** The stack item kind a picked file becomes. */
export function assetKindForLocal(file: LocalPickedFile): AssetKind {
	return file.media === "image" ? "images" : "file";
}

function mediaOf(type: string, name: string): LocalPickedFile["media"] {
	const t = type.toLowerCase();
	if (t.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name)) return "image";
	if (t.startsWith("video/") || /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name)) return "video";
	if (t.startsWith("audio/") || /\.(mp3|m4a|wav|aac|flac|ogg)$/i.test(name)) return "audio";
	return "other";
}

const EXT: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
};

/** The bytes behind a local reference, with a file extension for the zip. Null when gone. */
export async function readLocalFileRef(ref: string): Promise<{ blob: Blob; ext: string } | null> {
	let blob: Blob | null = null;
	let name = "";
	if (ref.startsWith(SOURCE_REF)) {
		const file = await getLocalFile(ref.slice(SOURCE_REF.length)).catch(() => null);
		blob = file;
		name = file?.name ?? "";
	} else if (ref.startsWith(MEDIA_REF)) {
		const id = ref.slice(MEDIA_REF.length);
		const record = await loadMediaRecord(id).catch(() => null);
		blob = record?.blob ?? null;
		if (!blob) {
			const items = useProjectStore.getState().project?.mediaLibrary.items ?? [];
			const item = items.find((i) => (localMediaIdOf(i.originalUrl) ?? i.id) === id);
			blob = item?.blob ?? null;
			name = item?.name ?? "";
		}
	}
	if (!blob) return null;
	const fromName = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1];
	return { blob, ext: fromName || EXT[blob.type] || "bin" };
}

export function LocalFilePicker({
	title,
	multiple = true,
	onlyMedia,
	onPick,
	onClose,
}: {
	title: string;
	multiple?: boolean;
	/** Limit to these media kinds (e.g. a cover slot takes images). */
	onlyMedia?: LocalPickedFile["media"][];
	onPick: (files: LocalPickedFile[]) => void;
	onClose: () => void;
}) {
	const t = useTranslations("editorMisc.localFiles");
	const libraryItems = useProjectStore((s) => s.project?.mediaLibrary.items);
	const [sources, setSources] = useState<LocalSourceSummary[]>([]);
	const [picked, setPicked] = useState<Map<string, LocalPickedFile>>(new Map());

	useEffect(() => {
		void listLocalSources()
			.then(setSources)
			.catch(() => setSources([]));
	}, []);

	const library = useMemo<LocalPickedFile[]>(() => {
		const out: LocalPickedFile[] = [];
		const seen = new Set<string>();
		for (const item of libraryItems ?? []) {
			if (item.isPending || item.isPlaceholder || item.generationError || item.type === "model") continue;
			if (!item.blob && !localMediaIdOf(item.originalUrl)) continue;
			const blobId = localMediaIdOf(item.originalUrl) ?? item.id;
			const ref = `${MEDIA_REF}${blobId}`;
			if (seen.has(ref)) continue;
			seen.add(ref);
			out.push({ ref, name: item.name, media: item.type as LocalPickedFile["media"], contentType: item.blob?.type });
		}
		return out;
	}, [libraryItems]);

	const computer = useMemo<LocalPickedFile[]>(
		() =>
			sources.map((s) => ({
				ref: `${SOURCE_REF}${s.id}`,
				name: s.name,
				media: mediaOf(s.type, s.name),
				contentType: s.type || undefined,
			})),
		[sources],
	);

	const allow = (f: LocalPickedFile) => !onlyMedia || onlyMedia.includes(f.media);

	const toggle = (file: LocalPickedFile) => {
		if (!multiple) {
			onPick([file]);
			return;
		}
		setPicked((prev) => {
			const next = new Map(prev);
			if (next.has(file.ref)) next.delete(file.ref);
			else next.set(file.ref, file);
			return next;
		});
	};

	const group = (label: string, files: LocalPickedFile[], empty: string) => {
		const shown = files.filter(allow);
		return (
			<div className="space-y-1">
				<p className="text-11px uppercase text-text-muted">{label}</p>
				{shown.length === 0 ? (
					<p className="text-11px text-text-muted">{empty}</p>
				) : (
					shown.map((file) => (
						<button
							key={file.ref}
							type="button"
							className={`w-full flex items-center gap-2 text-left text-1 px-2 py-1 rounded border ${
								picked.has(file.ref) ? "border-primary" : "border-transparent hover:bg-background"
							}`}
							onClick={() => toggle(file)}
						>
							<span className="text-10px uppercase text-text-muted w-10 shrink-0">{t(`media.${file.media}` as never)}</span>
							<span className="truncate">{file.name}</span>
						</button>
					))
				)}
			</div>
		);
	};

	return (
		<div className="rounded border border-border p-2 space-y-2 max-h-72 overflow-y-auto" data-tour="product-lab-local-files">
			<div className="flex items-center justify-between">
				<p className="text-1 text-text-primary">{title}</p>
				<button type="button" className="text-11px text-text-muted" onClick={onClose}>
					{t("close")}
				</button>
			</div>
			{group(t("inProject"), library, t("projectEmpty"))}
			{group(t("thisComputer"), computer, t("computerEmpty"))}
			{multiple ? (
				<button
					type="button"
					className="text-1 px-2 py-1 rounded bg-primary text-primary-foreground disabled:opacity-50"
					disabled={picked.size === 0}
					onClick={() => onPick([...picked.values()])}
				>
					{picked.size === 0 ? t("addFiles") : t("addCount", { count: picked.size })}
				</button>
			) : null}
		</div>
	);
}
