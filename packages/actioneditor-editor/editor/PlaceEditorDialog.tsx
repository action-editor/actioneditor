"use client";

import React, { useState } from "react";
import { X } from "lucide-react";
import { useTranslations } from "use-intl";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";
import { uploadToAppStorage } from "@/lib/storage/app-upload";

export type PlaceDraft = {
	id: string;
	name: string;
	description: string | null;
	address: string | null;
	city: string | null;
	latitude: number | null;
	longitude: number | null;
	scenes: Array<{ url: string; name?: string }>;
	videos: Array<{ url: string; name?: string }>;
	linkedRooms: Array<{ setId: string; roomId: string }>;
	indoor: boolean;
};

export function PlaceEditorDialog({
	place,
	onClose,
	onSaved,
}: {
	place: PlaceDraft | null;
	onClose: () => void;
	onSaved: (place: PlaceDraft) => void;
}) {
	const t = useTranslations("editorPanelsB.placeEditorDialog");
	const [name, setName] = useState(place?.name ?? "");
	const [description, setDescription] = useState(place?.description ?? "");
	const [address, setAddress] = useState(place?.address ?? "");
	const [city, setCity] = useState(place?.city ?? "");
	const [indoor, setIndoor] = useState(place?.indoor ?? false);
	const [scenes, setScenes] = useState(place?.scenes ?? []);
	const [videos, setVideos] = useState(place?.videos ?? []);
	const [linkedRooms, setLinkedRooms] = useState(place?.linkedRooms ?? []);
	const [sets, setSets] = useState<Array<{ id: string; name: string; rooms: Array<{ id: string; name: string; glbUrl?: string | null }> }>>([]);
	const [latitude, setLatitude] = useState(place?.latitude ?? null);
	const [longitude, setLongitude] = useState(place?.longitude ?? null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	React.useEffect(() => {
		void import("../services/local-library")
			.then(({ libraryFetch }) => libraryFetch("/api/sets", { credentials: "include" }))
			.then((r) => r.json())
			.then((json) => {
				if (!Array.isArray(json.sets)) return;
				setSets(
					json.sets.map((set: { id: string; name: string; rooms?: Array<{ id: string; name: string; glbUrl?: string | null }> }) => ({
						id: set.id,
						name: set.name,
						rooms: Array.isArray(set.rooms) ? set.rooms : [],
					})),
				);
			})
			.catch(() => {});
	}, []);

	const upload = async (file: File, kind: "image" | "video") => {
		const { url } = await uploadToAppStorage({
			blob: file,
			filename: file.name,
			contentType: file.type,
			kind,
		});
		if (!url) return;
		if (kind === "image") setScenes((prev) => [...prev, { url, name: file.name }]);
		else setVideos((prev) => [...prev, { url, name: file.name }]);
	};

	const save = async () => {
		if (!name.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const payload = {
				name: name.trim(),
				description: description.trim() || null,
				address: address.trim() || null,
				city: city.trim() || null,
				indoor,
				scenes,
				videos,
				linkedRooms,
			};
			const res = await fetch(place ? `/api/places/${place.id}` : "/api/places", {
				method: place ? "PATCH" : "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("saveFailed"));
			const saved = json.place as PlaceDraft;
			setLatitude(saved.latitude);
			setLongitude(saved.longitude);
			onSaved(saved);
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	const mapUrl =
		latitude != null && longitude != null
			? `https://www.openstreetmap.org/export/embed.html?bbox=${longitude - 0.02}%2C${latitude - 0.02}%2C${longitude + 0.02}%2C${latitude + 0.02}&layer=mapnik&marker=${latitude}%2C${longitude}`
			: null;

	return (
		<EditorModalPortal>
			<div className={EDITOR_MODAL_OVERLAY_CLASS}>
				<div className="relative z-10 w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
					<div className="flex items-start justify-between">
						<h3 className="text-2 font-semibold">{place ? t("editTitle") : t("addTitle")}</h3>
						<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 text-text-muted">
							<X size={16} />
						</button>
					</div>
					<label className="block text-11px text-text-secondary">
						{t("name")}
						<input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary" />
					</label>
					<label className="block text-11px text-text-secondary">
						{t("description")}
						<textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary" />
					</label>
					<label className="block text-11px text-text-secondary">
						{t("address")}
						<input value={address} onChange={(e) => setAddress(e.target.value)} placeholder={t("addressPlaceholder")} className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary" />
					</label>
					<label className="block text-11px text-text-secondary">
						{t("city")}
						<input value={city} onChange={(e) => setCity(e.target.value)} className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary" />
					</label>
					<label className="flex items-center gap-2 text-11px">
						<input type="checkbox" checked={indoor} onChange={(e) => setIndoor(e.target.checked)} />
						{t("indoor")}
					</label>
					{mapUrl ? (
						<iframe title={t("mapTitle")} src={mapUrl} className="w-full h-48 rounded border border-border" />
					) : (
						<p className="text-10px text-text-secondary">{t("mapHint")}</p>
					)}
					<div>
						<p className="text-11px text-text-secondary mb-1">{t("rooms3d")}</p>
						{sets.length === 0 ? (
							<p className="text-10px text-text-secondary">{t("noSets")}</p>
						) : (
							<div className="space-y-1 max-h-32 overflow-auto">
								{sets.flatMap((set) =>
									set.rooms.map((room) => {
										const on = linkedRooms.some((link) => link.setId === set.id && link.roomId === room.id);
										return (
											<label key={`${set.id}-${room.id}`} className="flex items-center gap-2">
												<input
													type="checkbox"
													checked={on}
													onChange={(e) => {
														setLinkedRooms((prev) =>
															e.target.checked
																? [...prev, { setId: set.id, roomId: room.id }]
																: prev.filter((link) => !(link.setId === set.id && link.roomId === room.id)),
														);
													}}
												/>
												{set.name} · {room.name}
												{room.glbUrl ? " · 3D" : ""}
											</label>
										);
									}),
								)}
							</div>
						)}
					</div>
					<div>
						<p className="text-11px text-text-secondary mb-1">{t("images")}</p>
						<div className="flex flex-wrap gap-1 mb-1">
							{scenes.map((img) => (
								<img key={img.url} src={img.url} alt="" className="w-12 h-12 rounded object-cover" />
							))}
						</div>
						<input type="file" accept="image/*" multiple onChange={(e) => { for (const file of Array.from(e.target.files ?? [])) void upload(file, "image"); }} />
					</div>
					<div>
						<p className="text-11px text-text-secondary mb-1">{t("videos")}</p>
						<ul className="text-10px mb-1">
							{videos.map((video) => (
								<li key={video.url} className="truncate">{video.name || video.url}</li>
							))}
						</ul>
						<input type="file" accept="video/*" onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file, "video"); }} />
					</div>
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					<button type="button" disabled={busy || !name.trim()} onClick={() => void save()} className="w-full text-1 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-40">
						{busy ? t("saving") : t("save")}
					</button>
				</div>
			</div>
		</EditorModalPortal>
	);
}
