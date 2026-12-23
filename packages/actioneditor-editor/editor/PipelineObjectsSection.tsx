"use client";

import React, { useEffect, useState } from "react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { Pencil, Share2, Trash2, Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import type { PipelineAvatarPresence, PipelineObjectsSettings } from "@/lib/avatar/types";
import { useObjectsStore, type ObjectPublic } from "../stores/objects-store";
import { ObjectEditorDialog } from "./ObjectEditorDialog";
import { ObjectShareModal } from "./ObjectShareModal";
import { useKitMembership } from "./kit-membership";
import type { LibrarySourceHint } from "./LibraryFilePicker";
import {
	AppearsInSourcesList,
	DetectedObjectChips,
	EntityFileCount,
} from "./AppearsInSourcesList";
import { EditorModalPortal } from "./editor-modal-portal";
import { isLocalObjectId, libraryFetch } from "../services/local-library";
import { MediaImg } from "./LocalMediaElements";

export function PipelineObjectsSection({
	sourceFiles,
	objectIds = [],
	onObjectIdsChange,
	settings,
	onChange,
	restrictToSelection = false,
}: {
	sourceFiles?: LibrarySourceHint[];
	/** The object ids this pipeline uses. */
	objectIds?: string[];
	onObjectIdsChange?: (next: string[]) => void;
	settings: PipelineObjectsSettings;
	onChange: (next: PipelineObjectsSettings) => void;
	/** Shared-pipeline viewers only see objects selected on this pipeline. */
	restrictToSelection?: boolean;
}) {
	const t = useTranslations("pipelineGenerate.objects");
	const { objects, fetchObjects, loaded } = useObjectsStore();
	const [editing, setEditing] = useState<ObjectPublic | null | "new">(null);
	const [sharing, setSharing] = useState<ObjectPublic | null>(null);
	const [cocoLabel, setCocoLabel] = useState<string | null>(null);
	const [draftObjectName, setDraftObjectName] = useState("");

	useEffect(() => {
		if (!loaded) void fetchObjects();
	}, [loaded, fetchObjects]);

	const membership = useKitMembership(objectIds, onObjectIdsChange ?? (() => {}));

	const visibleObjects = restrictToSelection
		? objects.filter((o) => membership.isSelected(o.id))
		: objects;
	const requireOn = settings.requireInEveryVideo;
	const presence: PipelineAvatarPresence = settings.requirePresence ?? "appearance";

	return (
		<div data-tour="pipeline-objects" className="space-y-2">
			<div className="flex items-center justify-between">
				<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
					{t("title")}
				</h4>
				{!restrictToSelection && (
				<button
					type="button"
					onClick={() => setEditing("new")}
					className="flex items-center gap-1 text-10px text-primary"
				>
					<Plus size={11} /> {t("add")}
				</button>
				)}
			</div>
			<div className="rounded-lg border border-border bg-background-tertiary divide-y divide-border">
				{visibleObjects.length === 0 ? (
					<p className="px-3 py-3 text-11px text-text-muted">
						{restrictToSelection ? t("noneSelected") : t("none")}
					</p>
				) : (
					visibleObjects.map((o) => {
						const thumb = o.photos.find((p) => p.kind !== "model")?.url;
						return (
							<div key={o.id} className="flex items-center gap-3 px-3 py-2.5">
								<label className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer">
									<input
										type="checkbox"
										checked={membership.isSelected(o.id)}
										onChange={() => membership.toggle(o.id)}
									/>
									{thumb ? (
										<MediaImg src={thumb} alt="" className="w-9 h-9 rounded object-cover" />
									) : (
										<span className="w-9 h-9 rounded bg-background flex items-center justify-center text-1">
											{o.name[0]?.toUpperCase() ?? "?"}
										</span>
									)}
									<span className="min-w-0">
										<span className="block text-12px font-medium text-text-primary truncate">{o.name}</span>
										<span className="block text-10px text-text-muted truncate">
											{t("photoCount", { count: o.photos.filter((p) => p.kind !== "model").length })}
											{o.modelUrl || o.photos.some((p) => p.kind === "model") ? " · 3D" : ""}
											{o.shared ? ` · ${t("sharedWithYou")}` : ""}
											{isLocalObjectId(o.id) ? null : (
												<>
													{" · "}
													<EntityFileCount objectId={o.id} />
												</>
											)}
										</span>
									</span>
								</label>
								{o.role === "owner" && !restrictToSelection ? (
									<div className="flex items-center gap-1">
										<button type="button" onClick={() => setEditing(o)} title={t("editObject", { name: o.name })} aria-label={t("editObject", { name: o.name })} className="p-1 text-text-muted hover:text-text-primary">
											<Pencil size={12} />
										</button>
										{/* Sharing is a page our site serves: none for an object kept on this computer. */}
										{!isLocalObjectId(o.id) ? (
											<button type="button" onClick={() => setSharing(o)} title={t("shareObject", { name: o.name })} aria-label={t("shareObject", { name: o.name })} className="p-1 text-text-muted hover:text-text-primary">
												<Share2 size={12} />
											</button>
										) : null}
										<button
											type="button"
											onClick={async () => {
												if (!(await askConfirm(t("confirmDelete", { name: o.name }), "delete"))) return;
												void libraryFetch(`/api/objects/${o.id}`, { method: "DELETE", credentials: "include" }).then(
													() => fetchObjects(),
												);
											}}
											title={t("deleteObject", { name: o.name })}
											aria-label={t("deleteObject", { name: o.name })}
											className="p-1 text-text-muted hover:text-red-11"
										>
											<Trash2 size={12} />
										</button>
									</div>
								) : null}
							</div>
						);
					})
				)}
			</div>
			<DetectedObjectChips
				savedNames={objects.map((o) => o.name)}
				onOpen={setCocoLabel}
			/>
			<label className="flex items-center gap-2 text-11px text-text-secondary px-1">
				<input
					type="checkbox"
					checked={requireOn}
					onChange={(e) =>
						onChange({
							...settings,
							requireInEveryVideo: e.target.checked,
							requirePresence: e.target.checked
								? settings.requirePresence ?? "appearance"
								: settings.requirePresence,
						})
					}
				/>
				{t("requireEvery")}
			</label>
			{requireOn ? (
				<div className="flex gap-3 text-11px px-1">
					<label className="flex items-center gap-1">
						<input
							type="radio"
							checked={presence === "full"}
							onChange={() => onChange({ ...settings, requirePresence: "full" })}
						/>
						{t("presenceFull")}
					</label>
					<label className="flex items-center gap-1">
						<input
							type="radio"
							checked={presence === "appearance"}
							onChange={() => onChange({ ...settings, requirePresence: "appearance" })}
						/>
						{t("presenceAppearance")}
					</label>
				</div>
			) : null}
			{editing !== null ? (
				<ObjectEditorDialog
					object={editing === "new" ? null : editing}
					initialName={editing === "new" ? draftObjectName : undefined}
					onClose={() => {
						setEditing(null);
						setDraftObjectName("");
					}}
					onSaved={() => void fetchObjects()}
					sourceFiles={sourceFiles}
				/>
			) : null}
			{sharing ? (
				<ObjectShareModal
					objectId={sharing.id}
					objectName={sharing.name}
					onClose={() => setSharing(null)}
				/>
			) : null}
			{cocoLabel ? (
				<EditorModalPortal>
					<div className="openreel-editor fixed inset-0 z-(--layer-modal) flex items-center justify-center bg-black/50 p-4">
						<div className="w-full max-w-md rounded-xl border border-border bg-background p-4 space-y-3">
							<div className="flex items-center justify-between">
								<h3 className="text-2 font-semibold text-text-primary capitalize">
									{cocoLabel}
								</h3>
								<button
									type="button"
									onClick={() => setCocoLabel(null)}
									className="text-11px text-text-muted hover:text-text-primary"
								>
									{t("close")}
								</button>
							</div>
							<AppearsInSourcesList label={cocoLabel} />
							<button
								type="button"
								onClick={() => {
									setDraftObjectName(cocoLabel ?? "");
									setCocoLabel(null);
									setEditing("new");
								}}
								className="w-full text-11px px-2 py-1.5 rounded-lg border border-border text-text-primary"
							>
								{t("saveAsObject")}
							</button>
						</div>
					</div>
				</EditorModalPortal>
			) : null}
		</div>
	);
}
