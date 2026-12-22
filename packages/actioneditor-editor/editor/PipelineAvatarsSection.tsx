"use client";

import React, { useEffect, useRef, useState } from "react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { Download, Pencil, Share2, Trash2, Plus, Upload } from "lucide-react";
import { useTranslations } from "use-intl";
import type { PipelineAvatarsSettings, PipelineAvatarPresence } from "@/lib/avatar/types";
import { useAvatarsStore, type AvatarPublic } from "../stores/avatars-store";
import { useUIStore } from "../stores/ui-store";
import { useLocalMediaSrc } from "../services/local-media-src";
import { LocalAvatarDialog } from "./LocalAvatarDialog";
import { AvatarEditorDialog } from "./AvatarEditorDialog";
import { AvatarShareModal } from "./AvatarShareModal";
import { useKitMembership } from "./kit-membership";
import type { LibrarySourceHint } from "./LibraryFilePicker";
import { EntityFileCount } from "./AppearsInSourcesList";

export function PipelineAvatarsSection({
	settings,
	onChange,
	sourceFiles,
	restrictToSelection = false,
}: {
	settings: PipelineAvatarsSettings;
	onChange: (next: PipelineAvatarsSettings) => void;
	sourceFiles?: LibrarySourceHint[];
	/** Shared-pipeline viewers only see avatars selected on this pipeline. */
	restrictToSelection?: boolean;
}) {
	const t = useTranslations("pipelineGenerate.avatars");
	const { avatars, fetchAvatars, loaded } = useAvatarsStore();
	const [editing, setEditing] = useState<AvatarPublic | null | "new">(null);
	const [sharing, setSharing] = useState<AvatarPublic | null>(null);
	// A guest's avatars are kept in this browser (services/local-avatars.ts); its own editor.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const [message, setMessage] = useState<string | null>(null);
	const [moving, setMoving] = useState(false);
	const zipInput = useRef<HTMLInputElement>(null);

	const importZip = async (file: File | undefined) => {
		if (!file) return;
		setMoving(true);
		setMessage(null);
		try {
			const { importAvatarZip } = await import("../services/avatar-zip");
			const { id, name, notes } = await importAvatarZip(file);
			await fetchAvatars();
			if (!membership.isSelected(id)) membership.toggle(id);
			setMessage([t("imported", { name }), ...notes].join(" "));
		} catch (e) {
			setMessage(t("importFailed", { why: e instanceof Error ? e.message : String(e) }));
		} finally {
			setMoving(false);
		}
	};

	const exportZip = async (a: AvatarPublic) => {
		setMoving(true);
		setMessage(null);
		try {
			const { exportAvatarZip } = await import("../services/avatar-zip");
			const { fileName, notes } = await exportAvatarZip(a);
			setMessage([t("exported", { fileName }), ...notes].join(" "));
		} catch (e) {
			setMessage(t("exportFailed", { why: e instanceof Error ? e.message : String(e) }));
		} finally {
			setMoving(false);
		}
	};

	useEffect(() => {
		if (!loaded) void fetchAvatars();
	}, [loaded, fetchAvatars]);

	const membership = useKitMembership(settings.avatarIds, (avatarIds) =>
		onChange({ ...settings, avatarIds }),
	);

	const visibleAvatars = restrictToSelection
		? avatars.filter((a) => membership.isSelected(a.id))
		: avatars;
	const requireOn = settings.requireInEveryVideo;
	const presence: PipelineAvatarPresence = settings.requirePresence ?? "appearance";

	return (
		<div data-tour="pipeline-avatars" className="space-y-2">
			<div className="flex items-center justify-between">
				<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
					{t("title")}
				</h4>
				{!restrictToSelection && (
					<div className="flex items-center gap-2">
						<button
							type="button"
							disabled={moving}
							onClick={() => zipInput.current?.click()}
							title={t("importZipHint")}
							className="flex items-center gap-1 text-10px text-primary disabled:opacity-50"
						>
							<Upload size={11} /> {t("importZip")}
						</button>
						<button
							type="button"
							onClick={() => setEditing("new")}
							className="flex items-center gap-1 text-10px text-primary"
						>
							<Plus size={11} /> {t("add")}
						</button>
						<input
							ref={zipInput}
							type="file"
							accept=".zip,application/zip"
							hidden
							onChange={(e) => {
								void importZip(e.target.files?.[0]);
								e.target.value = "";
							}}
						/>
					</div>
				)}
			</div>
			<div className="rounded-lg border border-border bg-background-tertiary divide-y divide-border">
				{visibleAvatars.length === 0 ? (
					<p className="px-3 py-3 text-11px text-text-muted">
						{restrictToSelection ? t("noneSelected") : t("none")}
					</p>
				) : (
					visibleAvatars.map((a) => {
						const thumb = a.sourceImages.find(
							(img) => img.kind !== "model" && !/\.(glb|gltf|vrm)(\?|$)/i.test(img.url),
						)?.url;
						const selected = membership.isSelected(a.id);
						return (
							<div key={a.id} className="flex items-center gap-3 px-3 py-2.5">
								<label className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer">
									<input
										type="checkbox"
										checked={selected}
										onChange={() => membership.toggle(a.id)}
									/>
									{thumb ? (
										<AvatarThumb url={thumb} />
									) : (
										<span className="w-9 h-9 rounded-full bg-background flex items-center justify-center text-1">
											{a.name[0]?.toUpperCase() ?? "?"}
										</span>
									)}
									<span className="min-w-0">
										<span className="block text-12px font-medium text-text-primary truncate">
											{a.name}
										</span>
										<span className="block text-10px text-text-muted truncate">
											{a.subjectKind === "human" ? t("realHuman") : t("ai")}
											{a.voiceId ? ` · ${a.voiceId}` : ""}
											{a.shared ? ` · ${t("sharedWithYou")}` : ""}
											{guest ? (
												` · ${t("mediaCount", { count: a.sourceImages.length + a.clips.length })}`
											) : (
												<>
													{" · "}
													<EntityFileCount avatarId={a.id} />
												</>
											)}
										</span>
									</span>
								</label>
								{a.role === "owner" && !restrictToSelection ? (
									<div className="flex items-center gap-1">
										<button
											type="button"
											disabled={moving}
											onClick={() => void exportZip(a)}
											title={t("exportZip")}
											aria-label={t("exportZip")}
											className="p-1 text-text-muted hover:text-text-primary disabled:opacity-50"
										>
											<Download size={12} />
										</button>
										<button
											type="button"
											onClick={() => setEditing(a)}
											title={t("editAvatar", { name: a.name })}
											aria-label={t("editAvatar", { name: a.name })}
											className="p-1 text-text-muted hover:text-text-primary"
										>
											<Pencil size={12} />
										</button>
										{guest ? null : (
											<button
												type="button"
												onClick={() => setSharing(a)}
												title={t("shareAvatar", { name: a.name })}
												aria-label={t("shareAvatar", { name: a.name })}
												className="p-1 text-text-muted hover:text-text-primary"
											>
												<Share2 size={12} />
											</button>
										)}
										<button
											type="button"
											onClick={async () => {
												if (!(await askConfirm(t("confirmDelete", { name: a.name }), "delete"))) return;
												if (guest) {
													void import("../services/local-avatars")
														.then((m) => m.deleteLocalAvatar(a.id))
														.then(() => fetchAvatars());
													return;
												}
												void fetch(`/api/avatars/${a.id}`, { method: "DELETE", credentials: "include" }).then(
													() => fetchAvatars(),
												);
											}}
											title={t("deleteAvatar", { name: a.name })}
											aria-label={t("deleteAvatar", { name: a.name })}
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
			{moving ? <p className="text-10px text-text-muted px-1">{t("working")}</p> : null}
			{message ? <p className="text-10px text-text-secondary px-1">{message}</p> : null}
			<label className="flex items-center gap-2 text-11px text-text-secondary px-1">
				<input
					type="checkbox"
					checked={requireOn}
					onChange={(e) =>
						onChange({
							...settings,
							requireInEveryVideo: e.target.checked,
							requirePresence: e.target.checked ? settings.requirePresence ?? "appearance" : settings.requirePresence,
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
			{editing !== null && guest ? (
				<LocalAvatarDialog
					avatar={editing === "new" ? null : editing}
					onClose={() => setEditing(null)}
					onSaved={() => void fetchAvatars()}
				/>
			) : editing !== null ? (
				<AvatarEditorDialog
					avatar={editing === "new" ? null : editing}
					onClose={() => setEditing(null)}
					onSaved={() => void fetchAvatars()}
					sourceFiles={sourceFiles}
				/>
			) : null}
			{sharing ? (
				<AvatarShareModal
					avatarId={sharing.id}
					avatarName={sharing.name}
					onClose={() => setSharing(null)}
				/>
			) : null}
		</div>
	);
}

/** An avatar's round picture: a web address, or one kept in this browser. */
function AvatarThumb({ url }: { url: string }) {
	const src = useLocalMediaSrc(url);
	return src ? (
		<img src={src} alt="" className="w-9 h-9 rounded-full object-cover" />
	) : (
		<span className="w-9 h-9 rounded-full bg-background" />
	);
}
