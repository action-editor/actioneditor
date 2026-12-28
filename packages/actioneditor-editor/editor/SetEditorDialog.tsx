"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Loader2, X, Copy, Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { jpegName, needsImageNormalize, normalizeListingPhoto } from "@/lib/sets/photo-ingest";
import { assignPhotoFaces } from "@/lib/sets/graph";
import { SET_FACES, type SetFace, type SetPhoto, type SetRoom } from "@/lib/sets/types";
import type { SetPublic } from "../stores/sets-store";
import { useAvatarsStore } from "../stores/avatars-store";
import {
	LibraryFileAttachButtons,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";
import { isLocalSetId, keepLibraryFile, libraryFetch } from "../services/local-library";
import { getEditorHost } from "@/packages/editor-host";
import { MediaImg } from "./LocalMediaElements";

// three.js loads only when a room is previewed.
const ObjectGlbPreview = React.lazy(() => import("./ObjectGlbPreview").then((m) => ({ default: m.ObjectGlbPreview })));

function asSet(json: { set?: SetPublic }): SetPublic | null {
	return json.set ?? null;
}

export function SetEditorDialog({
	set: initial,
	onClose,
	onSaved,
	sourceFiles,
}: {
	set: SetPublic | null;
	onClose: () => void;
	onSaved: () => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("editorPanelsB.setEditorDialog");
	const { avatars, fetchAvatars, loaded: avatarsLoaded } = useAvatarsStore();
	const [previewRoomId, setPreviewRoomId] = useState<string | null>(null);
	const [draft, setDraft] = useState<SetPublic | null>(initial);
	const [name, setName] = useState(initial?.name ?? "");
	const [storey, setStorey] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const [bakingRoomId, setBakingRoomId] = useState<string | null>(null);
	const [bakeJobId, setBakeJobId] = useState<string | null>(null);
	// A room run in this tab on the person's Hugging Face: its progress line.
	const [tabStatus, setTabStatus] = useState<string | null>(null);
	// A new set of a signed-in person's kept on this computer instead of our server (a guest's always is).
	const hasAccount = getEditorHost().libraries.account;
	const [keepLocal, setKeepLocal] = useState(false);
	const bakeProgress = useMcpJobProgress(bakeJobId, { typicalMs: 8 * 60_000 });

	const setId = draft?.id ?? initial?.id ?? "";
	const isOwner = (draft?.role ?? initial?.role ?? "owner") === "owner";
	const rooms = draft?.rooms ?? [];
	const storeys = useMemo(() => {
		const nums = new Set(rooms.map((r) => r.storey));
		nums.add(storey);
		return [...nums].sort((a, b) => a - b);
	}, [rooms, storey]);
	const floorRooms = rooms.filter((r) => r.storey === storey);
	const baked = rooms.some((r) => r.glbUrl);
	// Kept in this browser (services/local-library.ts): no tour link and no sharing, which our site serves.
	const local = !hasAccount || isLocalSetId(setId);
	const tourPath = setId ? `${typeof window !== "undefined" ? window.location.origin : ""}/set/${setId}` : "";

	useEffect(() => {
		if (!avatarsLoaded) void fetchAvatars();
	}, [avatarsLoaded, fetchAvatars]);

	const persistMeta = async (patch: Record<string, unknown>) => {
		if (!setId) return;
		const res = await libraryFetch(`/api/sets/${setId}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(patch),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error || t("saveFailed"));
		const next = asSet(json);
		if (next) setDraft(next);
	};

	const createIfNeeded = async (): Promise<string> => {
		if (setId) return setId;
		const res = await libraryFetch("/api/sets", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: name.trim() || "Untitled set", ...(keepLocal ? { keepLocal: true } : {}) }),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error || t("createFailed"));
		const next = asSet(json);
		if (!next) throw new Error(t("createFailed"));
		setDraft(next);
		return next.id;
	};

	const addRoomOp = async (op: "add" | "door" | "stairs" | "elevator") => {
		setBusy(true);
		setError(null);
		try {
			const id = await createIfNeeded();
			const fromRoomId = floorRooms[0]?.id ?? rooms[0]?.id;
			const res = await libraryFetch(`/api/sets/${id}/rooms`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					op,
					fromRoomId,
					name: op === "add" ? `Room ${rooms.length + 1}` : undefined,
					storey,
				}),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("failed"));
			const next = asSet(json);
			if (next) setDraft(next);
			onSaved();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("failed"));
		} finally {
			setBusy(false);
		}
	};

	const saveRoomPhotos = async (room: SetRoom, photos: SetPhoto[]) => {
		const res = await libraryFetch(`/api/sets/${setId}/rooms`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ roomId: room.id, photos }),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error || t("failed"));
		const next = asSet(json);
		if (next) setDraft(next);
	};

	const attachPhotos = async (room: SetRoom, picked: Array<{ url: string; name?: string }>) => {
		if (!setId || !isOwner) return;
		await saveRoomPhotos(room, assignPhotoFaces([...room.photos, ...picked.map((p) => ({ url: p.url, name: p.name }))]));
	};

	const addLocalPhotos = async (room: SetRoom, files: FileList) => {
		const uploaded: SetPhoto[] = [];
		for (const file of Array.from(files)) {
			const blob = await normalizeListingPhoto(file, { name: file.name, contentType: file.type });
			const url = await keepLibraryFile(blob, { local, filename: jpegName(file.name), contentType: "image/jpeg", kind: "image" });
			if (url) uploaded.push({ url, name: file.name });
		}
		await attachPhotos(room, uploaded);
	};

	const addLibraryPhotos = async (room: SetRoom, picked: LibraryPickedFile[]) => {
		const uploaded: SetPhoto[] = [];
		for (const f of picked) {
			const rawName = f.name ?? f.url;
			if (needsImageNormalize(rawName, f.contentType)) {
				try {
					const res = await fetch(f.url);
					const blob = await res.blob();
					const jpeg = await normalizeListingPhoto(blob, {
						name: rawName,
						contentType: blob.type || f.contentType,
					});
					const url = await keepLibraryFile(jpeg, { local, filename: jpegName(rawName), contentType: "image/jpeg", kind: "image" });
					if (url) {
						uploaded.push({ url, name: f.name });
						continue;
					}
				} catch {
					// Keep the source URL; bake converts webp.
				}
			}
			uploaded.push({ url: f.url, name: f.name });
		}
		await attachPhotos(room, uploaded);
	};

	const setPhotoFace = async (room: SetRoom, index: number, face: SetFace) => {
		if (!setId) return;
		await saveRoomPhotos(room, room.photos.map((p, i) => (i === index ? { ...p, face } : p)));
	};

	/** Off the wall, not deleted: the file stays in its folder, and the next bake makes that wall from the photos left. */
	const removePhoto = async (room: SetRoom, index: number) => {
		if (!setId) return;
		setError(null);
		try {
			await saveRoomPhotos(room, assignPhotoFaces(room.photos).filter((_, i) => i !== index));
			onSaved();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("failed"));
		}
	};

	const refreshSet = async () => {
		if (!setId) return;
		const get = await libraryFetch(`/api/sets/${setId}`, { credentials: "include" });
		const body = await get.json();
		const next = asSet(body);
		if (next) setDraft(next);
		onSaved();
	};

	useEffect(() => {
		if (bakeProgress.job?.failed) {
			setError(bakeProgress.job.error || t("bakeFailed"));
			setBakingRoomId(null);
			setBakeJobId(null);
			void refreshSet();
		}
		if (bakeProgress.job?.done) {
			const skipped = (bakeProgress.job.result as { skipped?: unknown } | null | undefined)?.skipped;
			if (Array.isArray(skipped) && skipped.length > 0) {
				void import("../stores/notification-store").then(({ toast }) => toast.warning(t("roomSkipped", { faces: skipped.join(", ") })));
			}
			setBakingRoomId(null);
			setBakeJobId(null);
			void refreshSet();
		}
	}, [bakeProgress.job?.failed, bakeProgress.job?.done, bakeProgress.job?.error]);

	/**
	 * "Where work runs" → Set rooms in 3D: My Hugging Face first and connected runs the room in this tab
	 * (services/hf-studio-room.ts); anything else asks our server, as before.
	 */
	const runsOnHuggingFace = async (): Promise<boolean> => {
		const [{ machineForKind }, { isHfStudioConfig }] = await Promise.all([
			import("../services/gpu-machine"),
			import("../services/hf-studio-runner"),
		]);
		return isHfStudioConfig((await machineForKind("room"))?.config);
	};

	const bakeRoom = async (roomId: string) => {
		if (!setId) return;
		setBakingRoomId(roomId);
		setError(null);
		try {
			if (await runsOnHuggingFace()) {
				const { runRoomOnHuggingFace } = await import("../services/hf-studio-room");
				setTabStatus(null);
				const done = await runRoomOnHuggingFace({ setId, roomId, onStatus: setTabStatus });
				const next = asSet(done as { set?: SetPublic });
				if (next) setDraft(next);
				onSaved();
				if (done.skipped.length > 0 || done.unsaved.length > 0) {
					void import("../stores/notification-store").then(({ toast }) => {
						if (done.skipped.length > 0) toast.warning(t("roomSkipped", { faces: done.skipped.join(", ") }));
						if (done.unsaved.length > 0) toast.warning(t("roomPhotosUnsaved", { faces: done.unsaved.join(", ") }));
					});
				}
				setTabStatus(null);
				setBakingRoomId(null);
				return;
			}
			const res = await libraryFetch(`/api/sets/${setId}/generate-room`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ roomId }),
			});
			const json = (await res.json()) as {
				error?: string;
				jobId?: string;
				status?: string;
				glbUrl?: string | null;
			};
			if (!res.ok) throw new Error(json.error || t("bakeFailed"));
			if (json.jobId) {
				setBakeJobId(json.jobId);
				return;
			}
			await refreshSet();
			setBakingRoomId(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("bakeFailed"));
			setTabStatus(null);
			setBakingRoomId(null);
		}
	};

	return (
		<EditorModalPortal>
			<div className={EDITOR_MODAL_OVERLAY_CLASS}>
				<div className="relative z-10 w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
					<div className="flex items-start justify-between gap-2">
						<div>
							<h3 className="text-2 font-semibold text-text-primary">
								{initial ? t("editTitle") : t("newTitle")}
							</h3>
							<p className="text-11px text-text-muted">
								{t("subtitle")}
							</p>
						</div>
						<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 rounded-md text-text-muted">
							<X size={16} />
						</button>
					</div>
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						onBlur={() => {
							if (setId && isOwner && name.trim()) void persistMeta({ name: name.trim() });
						}}
						placeholder={t("namePlaceholder")}
						disabled={!isOwner && !!setId}
						className="w-full text-2 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
					/>
					<div className="flex flex-wrap gap-1">
						{storeys.map((n) => (
							<button
								key={n}
								type="button"
								onClick={() => setStorey(n)}
								className={`text-10px px-2 py-1 rounded-md border ${
									storey === n
										? "border-primary text-primary"
										: "border-border text-text-muted"
								}`}
							>
								{t("storey", { n })}
							</button>
						))}
						<button
							type="button"
							onClick={() => setStorey((s) => s + 1)}
							className="text-10px px-2 py-1 rounded-md border border-border text-text-muted"
						>
							{t("addFloor")}
						</button>
					</div>
					{isOwner ? (
						<div className="flex flex-wrap gap-1.5">
							<button
								type="button"
								disabled={busy}
								onClick={() => void addRoomOp("add")}
								className="text-11px px-2 py-1 rounded-md border border-border"
							>
								<Plus size={10} className="inline" /> {t("room")}
							</button>
							<button
								type="button"
								disabled={busy || rooms.length === 0}
								onClick={() => void addRoomOp("door")}
								className="text-11px px-2 py-1 rounded-md border border-border"
							>
								{t("addDoorway")}
							</button>
							<button
								type="button"
								disabled={busy || rooms.length === 0}
								onClick={() => void addRoomOp("stairs")}
								className="text-11px px-2 py-1 rounded-md border border-border"
							>
								{t("addStairs")}
							</button>
							<button
								type="button"
								disabled={busy || rooms.length === 0}
								onClick={() => void addRoomOp("elevator")}
								className="text-11px px-2 py-1 rounded-md border border-border"
							>
								{t("addElevator")}
							</button>
						</div>
					) : null}
					{floorRooms.length === 0 ? (
						<p className="text-11px text-text-muted">{t("noRooms")}</p>
					) : (
						floorRooms.map((room) => (
							<div key={room.id} className="rounded-lg border border-border p-2 space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<span className="text-12px font-medium text-text-primary">
										{room.name}
										<span className="ml-1 text-10px text-text-muted">{room.kind}</span>
									</span>
									<div className="flex items-center gap-1.5">
									{room.glbUrl ? (
										<button
											type="button"
											aria-expanded={previewRoomId === room.id}
											onClick={() => setPreviewRoomId(previewRoomId === room.id ? null : room.id)}
											className="text-10px px-2 py-1 rounded-md border border-border text-text-secondary hover:text-text-primary"
										>
											{previewRoomId === room.id ? t("hideRoomPreview") : t("previewRoom")}
										</button>
									) : null}
									{isOwner ? (
										<button
											type="button"
											disabled={bakingRoomId === room.id}
											onClick={() => void bakeRoom(room.id)}
											className="text-10px px-2 py-1 rounded-md bg-primary text-primary-foreground disabled:opacity-50"
										>
											{bakingRoomId === room.id ||
											draft?.generatingRoomIds.includes(room.id) ? (
												<span className="inline-flex items-center gap-1">
													<Loader2 size={11} className="animate-spin" />
													{bakingRoomId === room.id && bakeJobId
														? bakeProgress.caption
														: bakingRoomId === room.id
															? tabStatus
															: null}
												</span>
											) : room.glbUrl ? (
												t("rebake")
											) : (
												t("bakeRoom")
											)}
										</button>
									) : null}
									</div>
								</div>
								{room.glbUrl && previewRoomId === room.id ? (
									<div className="space-y-1">
										<React.Suspense fallback={<p className="text-11px text-text-muted">{t("roomPreviewLoading")}</p>}>
											<ObjectGlbPreview modelUrl={room.glbUrl} inside />
										</React.Suspense>
										<p className="text-10px text-text-muted">{t("roomPreviewHint")}</p>
									</div>
								) : null}
								{isOwner ? (
									<div className="flex flex-wrap items-center gap-1.5">
										<LibraryFileAttachButtons
											title={t("photos")}
											accept={["image"]}
											localAccept="image/*"
											sourceFiles={sourceFiles}
											onLocal={(files) => void addLocalPhotos(room, files)}
											onLibrary={(picked) => void addLibraryPhotos(room, picked)}
										/>
									</div>
								) : null}
								<div className="flex flex-wrap gap-1">
									{room.photos.map((p, i) => (
										<div key={`${p.url}-${i}`} className="relative w-16 space-y-0.5">
											<MediaImg src={p.url} alt="" className="w-16 h-12 object-cover rounded" />
											{isOwner ? (
												<button
													type="button"
													onClick={() => void removePhoto(room, i)}
													aria-label={t("removePhoto", { face: p.face ?? "PosZ" })}
													title={t("removePhoto", { face: p.face ?? "PosZ" })}
													className="absolute right-0.5 top-0.5 grid h-5 w-5 place-items-center rounded-full bg-black/70 text-white hover:bg-black"
												>
													<X size={12} aria-hidden />
												</button>
											) : null}
											{isOwner ? (
												<select
													value={p.face ?? "PosZ"}
													onChange={(e) =>
														void setPhotoFace(room, i, e.target.value as SetFace)
													}
													className="w-full text-9px bg-background-secondary border border-border rounded"
												>
													{SET_FACES.map((f) => (
														<option key={f} value={f}>
															{f}
														</option>
													))}
												</select>
											) : (
												<span className="block text-9px text-text-muted">{p.face}</span>
											)}
										</div>
									))}
								</div>
							</div>
						))
					)}
					<label className="block text-11px text-text-secondary space-y-1">
						<span>{t("walkerAvatar")}</span>
						<select
							value={draft?.walkerAvatarId ?? ""}
							onChange={(e) => void persistMeta({ walkerAvatarId: e.target.value || null })}
							className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						>
							<option value="">{t("firstPerson")}</option>
							{avatars.map((a) => (
								<option key={a.id} value={a.id}>
									{a.name}
								</option>
							))}
						</select>
					</label>
					<label className="block text-11px text-text-secondary space-y-1">
						<span>{t("startRoom")}</span>
						<select
							value={draft?.startRoomId ?? ""}
							onChange={(e) => void persistMeta({ startRoomId: e.target.value || null })}
							className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
							disabled={!isOwner}
						>
							<option value="">{t("firstBakedRoom")}</option>
							{rooms.map((r) => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</select>
					</label>
					{local && setId ? <p className="text-11px text-text-muted">{t("keptHereNote")}</p> : null}
					{isOwner && setId && !local ? (
						<div className="rounded-lg border border-border p-2 space-y-1.5">
							<label className="flex items-center gap-2 text-11px">
								<input
									type="checkbox"
									checked={draft?.tourEnabled === true}
									onChange={(e) => void persistMeta({ tourEnabled: e.target.checked })}
								/>
								{t("enableTour")}
							</label>
							{draft?.tourEnabled && !baked ? (
								<p className="text-11px text-text-muted">
									{t("stillBuilding")}
								</p>
							) : null}
							{draft?.tourEnabled && baked ? (
								<button
									type="button"
									onClick={() => {
										void navigator.clipboard.writeText(tourPath).then(() => {
											setCopied(true);
											setTimeout(() => setCopied(false), 2000);
										});
									}}
									className="flex items-center gap-1 text-11px text-primary"
								>
									<Copy size={11} />
									{copied ? t("copied") : tourPath}
								</button>
							) : null}
						</div>
					) : null}
					{!setId && hasAccount ? (
						<label className="flex items-center gap-2 text-11px text-text-secondary">
							<input type="checkbox" checked={keepLocal} onChange={(e) => setKeepLocal(e.target.checked)} />
							{t("keepLocal")}
						</label>
					) : null}
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					<div className="flex justify-end gap-2">
						<button type="button" onClick={onClose} className="text-1 px-3 py-1.5 rounded-lg border">
							{t("close")}
						</button>
						{!setId ? (
							<button
								type="button"
								disabled={busy || !name.trim()}
								onClick={() => void addRoomOp("add")}
								className="text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
							>
								{t("create")}
							</button>
						) : null}
					</div>
				</div>
			</div>
		</EditorModalPortal>
	);
}
