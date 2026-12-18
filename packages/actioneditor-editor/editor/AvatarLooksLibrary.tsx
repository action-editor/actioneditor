"use client";

import { activateOnKey } from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import React, { useMemo, useState } from "react";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import { useLocalMediaSrc } from "../services/local-media-src";

/** A picture or video thumbnail: a web address, or one kept in this browser (`local://`). */
function LookMedia({ url, video, className }: { url: string; video?: boolean; className: string }) {
	const src = useLocalMediaSrc(url);
	if (!src) return <span className={`${className} block bg-background-secondary`} />;
	return video ? <video src={src} muted playsInline className={className} /> : <img src={src} alt="" className={className} />;
}

const inputClass =
	"mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary";

/** Every search word must appear in the file name or one of its look tags. */
function matchesSearch(words: string[], name: string | null | undefined, look: Partial<AvatarMediaRef>): boolean {
	if (words.length === 0) return true;
	const haystack = [
		name,
		look.name,
		look.top,
		look.topColor,
		look.bottom,
		look.bottomColor,
		look.activity,
		look.action,
		look.location,
	]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	return words.every((word) => haystack.includes(word));
}

export type LookClip = {
	id: string;
	url: string;
	name: string | null;
	look?: Partial<AvatarMediaRef> | null;
	posts: Array<{ socialConnectionId: string }>;
};

export function AvatarLooksLibrary({
	images,
	onChange,
	canEdit,
	avatarId,
	inspectBusy,
	inspectCaption,
	onInspect,
	sourceUrl,
	onUseAsSource,
	onRecolor,
	recolorBusy,
	onDedupe,
	onUnhide,
	hasCharacterMesh,
	clips = [],
	onRemoveImage,
	onAddLocalImages,
	onAddLibraryImages,
	onAddLocalVideo,
	onAddLibraryVideo,
	onRemoveClip,
	accounts = [],
	onTogglePost,
}: {
	images: AvatarMediaRef[];
	onChange: (next: AvatarMediaRef[]) => void;
	canEdit: boolean;
	avatarId: string;
	inspectBusy: boolean;
	inspectCaption: string;
	onInspect: (limit: 50 | 100) => void;
	sourceUrl: string;
	/** Account only: generation's source still. */
	onUseAsSource?: (url: string) => void;
	/** Account only, with our server: recolour, hide duplicates. */
	onRecolor?: (opts: { url: string; garment: "top" | "bottom"; color: string }) => void;
	recolorBusy?: boolean;
	onDedupe?: () => void;
	onUnhide?: (url: string) => void;
	/** Photo already has at least one saved 3D character. */
	hasCharacterMesh?: (url: string) => boolean;
	clips?: LookClip[];
	onRemoveImage?: (url: string) => void;
	onAddLocalImages?: (files: FileList) => void;
	onAddLibraryImages?: (files: { url: string; name?: string }[]) => void;
	onAddLocalVideo?: (file: File) => void;
	onAddLibraryVideo?: (file: { url: string; name?: string }) => void;
	onRemoveClip?: (id: string) => void;
	accounts?: Array<{ id: string; display_name: string; platform: string }>;
	onTogglePost?: (clipId: string, accountId: string, on: boolean) => void;
}) {
	const t = useTranslations("editorPanelsA.avatarLooksLibrary");
	const [search, setSearch] = useState("");
	const [showPhotos, setShowPhotos] = useState(true);
	const [showVideos, setShowVideos] = useState(true);
	const [uninspected, setUninspected] = useState(false);
	const [showDuplicates, setShowDuplicates] = useState(false);
	const [selectedUrl, setSelectedUrl] = useState("");
	const [recolorGarment, setRecolorGarment] = useState<"top" | "bottom">("top");
	const [recolorColor, setRecolorColor] = useState("");

	const words = useMemo(() => search.toLowerCase().split(/\s+/).filter(Boolean), [search]);

	const visible = useMemo(() => {
		if (!showPhotos) return [];
		return images.filter((ref) => {
			if (ref.kind === "model") return false;
			if (showDuplicates) return Boolean(ref.duplicateOf);
			if (ref.duplicateOf) return false;
			if (uninspected && ref.inspectedAt) return false;
			return matchesSearch(words, ref.name, ref);
		});
	}, [images, showDuplicates, uninspected, words, showPhotos]);

	const visibleClips = useMemo(() => {
		if (!showVideos) return [];
		return clips.filter((clip) => {
			const look = clip.look ?? {};
			if (uninspected && look.inspectedAt) return false;
			return matchesSearch(words, clip.name, look);
		});
	}, [clips, showVideos, uninspected, words]);

	const uninspectedCount =
		images.filter((r) => !r.duplicateOf && !r.looksSkipped && (!r.inspectedAt || r.buildRatio == null)).length +
		clips.filter((c) => !c.look?.looksSkipped && (!c.look?.inspectedAt || c.look?.buildRatio == null)).length;
	const selected = images.find((r) => r.url === selectedUrl) ?? null;
	const selectedClip = clips.find((c) => c.id === selectedUrl || c.url === selectedUrl) ?? null;

	const patchSelected = (patch: Partial<AvatarMediaRef>) => {
		if (!selected || !canEdit) return;
		onChange(
			images.map((row) =>
				row.url === selected.url
					? {
							...row,
							...patch,
							inspectedAt: new Date().toISOString(),
						}
					: row,
			),
		);
	};

	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<p className="text-11px text-text-secondary">{t("title")}</p>
				<p className="text-10px text-text-secondary">
					{inspectCaption}
					{t("uninspectedCount", { count: uninspectedCount })}
				</p>
			</div>
			{canEdit && avatarId ? (
				<div className="flex gap-2">
					<button
						type="button"
						disabled={inspectBusy || uninspectedCount === 0}
						onClick={() => onInspect(50)}
						className="text-11px px-2 py-1 rounded-lg border border-border disabled:opacity-40"
					>
						{t("inspect", { count: 50 })}
					</button>
					<button
						type="button"
						disabled={inspectBusy || uninspectedCount === 0}
						onClick={() => onInspect(100)}
						className="text-11px px-2 py-1 rounded-lg border border-border disabled:opacity-40"
					>
						{t("inspect", { count: 100 })}
					</button>
					{onDedupe ? (
						<button
							type="button"
							disabled={inspectBusy}
							onClick={onDedupe}
							className="text-11px px-2 py-1 rounded-lg border border-border disabled:opacity-40"
						>
							{t("hideDuplicates")}
						</button>
					) : null}
				</div>
			) : null}
			<input
				type="search"
				value={search}
				onChange={(e) => setSearch(e.target.value)}
				placeholder={t("search")}
				aria-label={t("search")}
				className={inputClass}
			/>
			<div className="flex flex-wrap gap-2 text-11px">
				<label className="flex items-center gap-1">
					<input type="checkbox" checked={showPhotos} onChange={(e) => setShowPhotos(e.target.checked)} />
					{t("photos")}
				</label>
				<label className="flex items-center gap-1">
					<input type="checkbox" checked={showVideos} onChange={(e) => setShowVideos(e.target.checked)} />
					{t("videos")}
				</label>
				<button
					type="button"
					onClick={() => setUninspected((v) => !v)}
					className={`px-2 py-0.5 rounded-full border ${uninspected ? "border-primary" : "border-border"}`}
				>
					{t("uninspected")}
				</button>
				{canEdit && onUnhide ? (
					<button
						type="button"
						onClick={() => setShowDuplicates((v) => !v)}
						className={`px-2 py-0.5 rounded-full border ${showDuplicates ? "border-primary" : "border-border"}`}
					>
						{t("duplicates")}
					</button>
				) : null}
			</div>
			<div className="flex flex-wrap gap-1.5">
				{visible.map((img) => (
					<button
						key={img.url}
						type="button"
						onClick={() => setSelectedUrl(img.url)}
						className={`relative rounded ${selectedUrl === img.url ? "ring-2 ring-primary" : ""}`}
					>
						<LookMedia url={img.url} className="w-14 h-14 rounded object-cover" />
						{canEdit && onRemoveImage ? (
							<span
								role="button"
								tabIndex={0}
								onClick={(e) => {
									e.stopPropagation();
									onRemoveImage(img.url);
								}}
								onKeyDown={activateOnKey(() => onRemoveImage(img.url))}
								className="absolute -top-1 -right-1 text-8px bg-black/70 text-white px-0.5 rounded-full"
							>
								×
							</span>
						) : null}
						{img.pinned ? (
							<span className="absolute bottom-0 left-0 text-8px bg-black/70 text-white px-0.5">{t("pinBadge")}</span>
						) : null}
						{hasCharacterMesh?.(img.url) ? (
							<span className="absolute bottom-0 right-0 text-8px bg-black/70 text-white px-0.5">3D</span>
						) : null}
						{showDuplicates && canEdit && onUnhide ? (
							<span
								role="button"
								tabIndex={0}
								onClick={(e) => {
									e.stopPropagation();
									onUnhide?.(img.url);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") onUnhide?.(img.url);
								}}
								className="absolute top-0 right-0 text-8px bg-black/70 text-white px-0.5"
							>
								{t("unhide")}
							</span>
						) : null}
					</button>
				))}
				{visibleClips.map((clip) => (
					<button
						key={clip.id}
						type="button"
						onClick={() => setSelectedUrl(clip.id)}
						className={`relative rounded ${selectedUrl === clip.id ? "ring-2 ring-primary" : ""}`}
					>
						<LookMedia url={clip.url} video className="w-14 h-14 rounded object-cover" />
						<span className="absolute bottom-0 left-0 text-8px bg-black/70 text-white px-0.5">{t("clipBadge")}</span>
						{canEdit && onRemoveClip ? (
							<span
								role="button"
								tabIndex={0}
								onClick={(e) => {
									e.stopPropagation();
									onRemoveClip(clip.id);
								}}
								onKeyDown={activateOnKey(() => onRemoveClip(clip.id))}
								className="absolute -top-1 -right-1 text-8px bg-black/70 text-white px-0.5 rounded-full"
							>
								×
							</span>
						) : null}
					</button>
				))}
			</div>
			{canEdit && (onAddLocalImages || onAddLocalVideo) ? (
				<div className="flex flex-wrap gap-2">
					<label className="text-11px px-2 py-1 rounded-lg border border-border cursor-pointer">
						{t("addPhotos")}
						<input
							type="file"
							accept="image/*"
							multiple
							className="hidden"
							onChange={(e) => {
								if (e.target.files) onAddLocalImages?.(e.target.files);
								e.target.value = "";
							}}
						/>
					</label>
					<label className="text-11px px-2 py-1 rounded-lg border border-border cursor-pointer">
						{t("addVideo")}
						<input
							type="file"
							accept="video/*"
							className="hidden"
							onChange={(e) => {
								const file = e.target.files?.[0];
								if (file) onAddLocalVideo?.(file);
								e.target.value = "";
							}}
						/>
					</label>
				</div>
			) : null}
			{selected ? (
				<div className="space-y-2 rounded-lg border border-border p-2">
					<div className="grid grid-cols-2 gap-2">
						<TagField
							label={t("top")}
							value={selected.top ?? ""}
							disabled={!canEdit}
							onChange={(top) => patchSelected({ top: top || undefined })}
						/>
						<TagField
							label={t("topColor")}
							value={selected.topColor ?? ""}
							disabled={!canEdit}
							onChange={(topColor) => patchSelected({ topColor: topColor.toLowerCase() || undefined })}
						/>
						<TagField
							label={t("bottom")}
							value={selected.bottom ?? ""}
							disabled={!canEdit}
							onChange={(bottom) => patchSelected({ bottom: bottom || undefined })}
						/>
						<TagField
							label={t("bottomColor")}
							value={selected.bottomColor ?? ""}
							disabled={!canEdit}
							onChange={(bottomColor) =>
								patchSelected({ bottomColor: bottomColor.toLowerCase() || undefined })
							}
						/>
						<TagField
							label={t("activity")}
							value={selected.activity ?? ""}
							disabled={!canEdit}
							onChange={(activity) => patchSelected({ activity: activity || undefined })}
						/>
						<TagField
							label={t("action")}
							value={selected.action ?? ""}
							disabled={!canEdit}
							onChange={(action) => patchSelected({ action: action || undefined })}
						/>
						<TagField
							label={t("location")}
							value={selected.location ?? ""}
							disabled={!canEdit}
							onChange={(location) => patchSelected({ location: location || undefined })}
						/>
						<p className="text-10px text-text-secondary">
							{t("build", { value: String(selected.build ?? "—") })}
						</p>
					</div>
					<div className="flex flex-wrap gap-2">
						{canEdit ? (
							<button
								type="button"
								onClick={() => patchSelected({ pinned: !selected.pinned })}
								className="text-11px px-2 py-1 rounded-lg border border-border"
							>
								{selected.pinned ? t("unpin") : t("pin")}
							</button>
						) : null}
						{onUseAsSource ? (
							<button
								type="button"
								onClick={() => onUseAsSource?.(selected.url)}
								className="text-11px px-2 py-1 rounded-lg border border-border"
							>
								{sourceUrl === selected.url ? t("sourceStill") : t("useAsSource")}
							</button>
						) : null}
					</div>
					{canEdit && onRecolor ? (
						<RecolorRow
							garment={recolorGarment}
							color={recolorColor}
							busy={recolorBusy ?? false}
							article={recolorGarment === "top" ? selected.top ?? "" : selected.bottom ?? ""}
							onGarment={setRecolorGarment}
							onColor={setRecolorColor}
							onRecolor={() =>
								onRecolor?.({
									url: sourceUrl || selected.url,
									garment: recolorGarment,
									color: recolorColor.trim().toLowerCase(),
								})
							}
						/>
					) : null}
				</div>
			) : null}
			{selected?.origin === "generated" && (selected.editedFrom?.length ?? 0) > 0 ? (
				<div className="space-y-1">
					<p className="text-10px text-text-secondary">{t("editedFrom")}</p>
					<div className="flex flex-wrap gap-1">
						{selected.editedFrom?.map((url) => (
							<LookMedia key={url} url={url} className="w-10 h-10 rounded object-cover" />
						))}
					</div>
				</div>
			) : null}
			{selectedClip ? (
				<div className="space-y-1 rounded-lg border border-border p-2">
					<p className="text-10px text-text-secondary">{selectedClip.name || t("clipFallback")}</p>
					<p className="text-10px text-text-secondary">
						{t("build", { value: String(selectedClip.look?.build ?? "—") })}
						{selectedClip.look?.action ? ` · ${selectedClip.look.action}` : ""}
					</p>
					{accounts.map((acct) => {
						const posted = selectedClip.posts.some((p) => p.socialConnectionId === acct.id);
						return (
							<label key={acct.id} className="flex items-center gap-1 text-10px">
								<input
									type="checkbox"
									checked={posted}
									onChange={(e) => onTogglePost?.(selectedClip.id, acct.id, e.target.checked)}
								/>
								{acct.display_name || acct.platform}
							</label>
						);
					})}
				</div>
			) : null}
		</div>
	);
}

function RecolorRow({
	garment,
	color,
	busy,
	article,
	onGarment,
	onColor,
	onRecolor,
}: {
	garment: "top" | "bottom";
	color: string;
	busy: boolean;
	article: string;
	onGarment: (next: "top" | "bottom") => void;
	onColor: (next: string) => void;
	onRecolor: () => void;
}) {
	const t = useTranslations("editorPanelsA.avatarLooksLibrary");
	const blocked = /wrap|corset|fishnet/i.test(article);
	return (
		<div className="space-y-1">
			<p className="text-10px text-text-secondary">{t("recolor")}</p>
			<div className="flex gap-2">
				<select
					value={garment}
					onChange={(e) => onGarment(e.target.value === "bottom" ? "bottom" : "top")}
					className={inputClass}
				>
					<option value="top">{t("top")}</option>
					<option value="bottom">{t("bottom")}</option>
				</select>
				<input
					value={color}
					onChange={(e) => onColor(e.target.value)}
					placeholder="purple"
					className={inputClass}
				/>
				<button
					type="button"
					disabled={busy || blocked || !color.trim() || !article}
					onClick={onRecolor}
					className="text-11px px-2 py-1 rounded-lg border border-border disabled:opacity-40"
				>
					{t("recolor")}
				</button>
			</div>
			{blocked ? (
				<p className="text-10px text-text-secondary">
					{t("garmentBlocked")}
				</p>
			) : null}
		</div>
	);
}

function TagField({
	label,
	value,
	disabled,
	onChange,
}: {
	label: string;
	value: string;
	disabled: boolean;
	onChange: (next: string) => void;
}) {
	return (
		<label className="text-10px text-text-secondary">
			{label}
			<input
				value={value}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value)}
				className={inputClass}
			/>
		</label>
	);
}
