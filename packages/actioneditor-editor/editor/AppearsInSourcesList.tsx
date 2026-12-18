"use client";

import { useTranslations } from "use-intl";
import React, { useEffect, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { cocoLabelForObjectName } from "@/lib/source/vision/coco-labels";
import type { AppearsInFile } from "@/lib/source/vision/types";
import {
	FindSimilarButton,
	FindSimilarPanel,
	type FindSimilarTarget,
	momentPreviewFile,
} from "./FindSimilarPanel";
import {
	openSourcePreview,
	SourceFilePreviewDialog,
	type SourcePreviewFile,
} from "./SourceFilePreviewDialog";
import { useObjectLabel } from "./use-object-label";

function toPreview(f: AppearsInFile): SourcePreviewFile {
	return {
		fileId: f.fileId,
		sourceId: f.provider,
		provider: f.provider,
		name: f.name || f.fileId,
		url: f.url,
	};
}

export function AppearsInSourcesList({
	avatarId,
	objectId,
	label,
}: {
	avatarId?: string;
	objectId?: string;
	label?: string;
}) {
	const t = useTranslations("objectLabels.appearsIn");
	const objectLabel = useObjectLabel();
	const [files, setFiles] = useState<AppearsInFile[]>([]);
	const [loading, setLoading] = useState(false);
	const [preview, setPreview] = useState<ReturnType<
		typeof openSourcePreview
	> | null>(null);
	// Find similar for one row: the other files like it at the moment it
	// shows this person or object.
	const [similar, setSimilar] = useState<FindSimilarTarget | null>(null);

	useEffect(() => {
		const q = new URLSearchParams();
		if (avatarId) q.set("avatarId", avatarId);
		if (objectId) q.set("objectId", objectId);
		if (label) q.set("label", label);
		if (!q.toString()) return;
		// A guest has no avatars or objects on the server to look up.
		if (!getEditorHost().libraries.account) return;
		setLoading(true);
		void fetch(`/api/source-vision/files?${q}`, { credentials: "include" })
			.then((r) => r.json())
			.then((j) => setFiles(Array.isArray(j.files) ? j.files : []))
			.catch(() => setFiles([]))
			.finally(() => setLoading(false));
	}, [avatarId, objectId, label]);

	return (
		<div className="rounded-lg border border-border p-2 space-y-1.5">
			<p className="text-11px font-medium text-text-primary">{t("title")}</p>
			{loading ? (
				<p className="text-10px text-text-muted">{t("loading")}</p>
			) : files.length === 0 ? (
				<p className="text-10px text-text-muted">{t("empty")}</p>
			) : (
				<ul className="space-y-1 max-h-40 overflow-auto">
					{files.map((f) => {
						const similarOpen =
							similar?.provider === f.provider && similar.fileId === f.fileId;
						return (
							<li
								key={`${f.provider}:${f.fileId}`}
								className="flex items-center gap-1"
							>
								<button
									type="button"
									onClick={() => {
										const siblings = files.map(toPreview);
										setPreview(
											openSourcePreview(toPreview(f), siblings),
										);
									}}
									className="flex-1 min-w-0 text-left text-11px text-text-primary hover:text-primary truncate"
								>
									{f.name || f.fileId}
									<span className="text-text-muted">
										{" "}
										· {Math.round(f.tSec)}s
										{f.label ? ` · ${objectLabel(f.label)}` : ""}
									</span>
								</button>
								{f.provider !== "Local" ? (
									<FindSimilarButton
										active={similarOpen}
										onClick={() =>
											setSimilar(
												similarOpen
													? null
													: {
															provider: f.provider,
															fileId: f.fileId,
															tSec: f.tSec,
															name: f.name || f.fileId,
														},
											)
										}
									/>
								) : null}
							</li>
						);
					})}
				</ul>
			)}
			{similar ? (
				<FindSimilarPanel
					target={similar}
					onJump={(m) =>
						setPreview({
							...openSourcePreview(momentPreviewFile(m), []),
							startSec: m.t0,
						})
					}
					onClose={() => setSimilar(null)}
				/>
			) : null}
			{preview?.file ? (
				<SourceFilePreviewDialog
					file={preview.file}
					siblings={preview.siblings}
					startSec={preview.startSec}
					onSelect={(file) =>
						setPreview({ file, siblings: preview.siblings })
					}
					onClose={() => setPreview(null)}
				/>
			) : null}
		</div>
	);
}

export function EntityFileCount({
	avatarId,
	objectId,
}: {
	avatarId?: string;
	objectId?: string;
}) {
	const t = useTranslations("objectLabels.appearsIn");
	const [n, setN] = useState<number | null>(null);
	useEffect(() => {
		const q = new URLSearchParams();
		if (avatarId) q.set("avatarId", avatarId);
		if (objectId) q.set("objectId", objectId);
		if (!q.toString()) return;
		if (!getEditorHost().libraries.account) {
			setN(0);
			return;
		}
		void fetch(`/api/source-vision/files?${q}`, { credentials: "include" })
			.then((r) => r.json())
			.then((j) => setN(Array.isArray(j.files) ? j.files.length : 0))
			.catch(() => setN(null));
	}, [avatarId, objectId]);
	if (n == null) return <span>{t("filesUnknown")}</span>;
	return <span>{t("fileCount", { count: n })}</span>;
}

export function useVisionFileCounts(kind: "avatar" | "object"): Map<string, number> {
	const [counts, setCounts] = useState<Map<string, number>>(new Map());
	useEffect(() => {
		if (!getEditorHost().libraries.account) return;
		void fetch("/api/source-vision/files?objects=1", { credentials: "include" })
			.then((r) => r.json())
			.then((j) => {
				if (kind !== "object") return;
				const next = new Map<string, number>();
				for (const row of j.objects ?? []) {
					if (row.label) next.set(String(row.label), Number(row.fileCount) || 0);
				}
				setCounts(next);
			})
			.catch(() => {
				/* ignore */
			});
	}, [kind]);
	return counts;
}

export function DetectedObjectChips({
	savedNames,
	onOpen,
}: {
	savedNames: string[];
	onOpen: (label: string) => void;
}) {
	const counts = useVisionFileCounts("object");
	const objectLabel = useObjectLabel();
	const saved = new Set(
		savedNames
			.map((n) => cocoLabelForObjectName(n) ?? n.trim().toLowerCase())
			.filter(Boolean),
	);
	const chips = [...counts.entries()].filter(([label]) => !saved.has(label));
	if (!chips.length) return null;
	return (
		<div className="flex flex-wrap gap-1 px-1">
			{chips.map(([label, n]) => (
				<button
					key={label}
					type="button"
					onClick={() => onOpen(label)}
					className="text-10px px-1.5 py-0.5 rounded-full border border-border text-text-secondary hover:text-text-primary"
				>
					{objectLabel(label)} · {n}
				</button>
			))}
		</div>
	);
}
