"use client";

import React, { useEffect, useState } from "react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { Pencil, Share2, Trash2, Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import { useSetsStore, type SetPublic } from "../stores/sets-store";
import { SetEditorDialog } from "./SetEditorDialog";
import { SetShareModal } from "./SetShareModal";
import { useKitMembership } from "./kit-membership";
import type { LibrarySourceHint } from "./LibraryFilePicker";
import { isLocalSetId, libraryFetch } from "../services/local-library";
import { MediaImg } from "./LocalMediaElements";

export function PipelineSetsSection({
	sourceFiles,
	setIds = [],
	onSetIdsChange,
	restrictToSelection = false,
}: {
	sourceFiles?: LibrarySourceHint[];
	setIds?: string[];
	onSetIdsChange?: (next: string[]) => void;
	/** Shared-pipeline viewers only see sets selected on this pipeline. */
	restrictToSelection?: boolean;
}) {
	const t = useTranslations("pipelineSources.sets");
	const { sets, fetchSets, loaded } = useSetsStore();
	const [editing, setEditing] = useState<SetPublic | null | "new">(null);
	const [sharing, setSharing] = useState<SetPublic | null>(null);

	useEffect(() => {
		if (!loaded) void fetchSets();
	}, [loaded, fetchSets]);

	const membership = useKitMembership(setIds, onSetIdsChange ?? (() => {}));
	const visibleSets = restrictToSelection
		? sets.filter((s) => membership.isSelected(s.id))
		: sets;

	return (
		<div data-tour="pipeline-sets" className="space-y-2">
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
				{visibleSets.length === 0 ? (
					<p className="px-3 py-3 text-11px text-text-muted">
						{restrictToSelection ? t("noneSelected") : t("noneYet")}
					</p>
				) : (
					visibleSets.map((s) => {
						const baked = s.rooms.filter((r) => r.glbUrl).length;
						return (
							<div key={s.id} className="flex items-center gap-3 px-3 py-2.5">
								<label className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer">
									<input
										type="checkbox"
										checked={membership.isSelected(s.id)}
										onChange={() => membership.toggle(s.id)}
									/>
									{s.coverUrl ? (
										<MediaImg src={s.coverUrl} alt="" className="w-9 h-9 rounded object-cover" />
									) : (
										<span className="w-9 h-9 rounded bg-background flex items-center justify-center text-1">
											{s.name[0]?.toUpperCase() ?? "S"}
										</span>
									)}
									<span className="min-w-0">
										<span className="block text-12px font-medium text-text-primary truncate">
											{s.name}
										</span>
										<span className="block text-10px text-text-muted truncate">
											{t("rooms", { count: s.rooms.length })}
											{baked ? ` · ${t("baked", { count: baked })}` : ""}
											{s.tourEnabled ? ` · ${t("tourOn")}` : ""}
											{s.shared ? ` · ${t("sharedWithYou")}` : ""}
										</span>
									</span>
								</label>
								{s.role === "owner" && !restrictToSelection ? (
									<div className="flex items-center gap-1">
										<button
											type="button"
											onClick={() => setEditing(s)}
											title={t("editSet", { name: s.name })}
											aria-label={t("editSet", { name: s.name })}
											className="p-1 text-text-muted hover:text-text-primary"
										>
											<Pencil size={12} />
										</button>
										{/* Sharing is a page our site serves: none for a set kept on this computer. */}
										{!isLocalSetId(s.id) ? (
											<button
												type="button"
												onClick={() => setSharing(s)}
												title={t("shareSet", { name: s.name })}
												aria-label={t("shareSet", { name: s.name })}
												className="p-1 text-text-muted hover:text-text-primary"
											>
												<Share2 size={12} />
											</button>
										) : null}
										<button
											type="button"
											onClick={async () => {
												if (!(await askConfirm(t("confirmDelete", { name: s.name }), "delete"))) return;
												void libraryFetch(`/api/sets/${s.id}`, {
													method: "DELETE",
													credentials: "include",
												}).then(() => fetchSets());
											}}
											title={t("deleteSet", { name: s.name })}
											aria-label={t("deleteSet", { name: s.name })}
											className="p-1 text-text-muted hover:text-red-11"
										>
											<Trash2 size={12} />
										</button>
									</div>
								) : (
									<button
										type="button"
										onClick={() => setEditing(s)}
										className="p-1 text-text-muted hover:text-text-primary"
									>
										<Pencil size={12} />
									</button>
								)}
							</div>
						);
					})
				)}
			</div>
			{editing !== null ? (
				<SetEditorDialog
					set={editing === "new" ? null : editing}
					onClose={() => setEditing(null)}
					onSaved={() => void fetchSets()}
					sourceFiles={sourceFiles}
				/>
			) : null}
			{sharing ? (
				<SetShareModal
					setId={sharing.id}
					setName={sharing.name}
					onClose={() => setSharing(null)}
				/>
			) : null}
		</div>
	);
}
