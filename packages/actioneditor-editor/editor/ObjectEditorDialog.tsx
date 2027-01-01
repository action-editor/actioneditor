"use client";

import React, { useEffect, useRef, useState } from "react";
import { Image as ImageIcon, Loader2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { isLocalObjectId, keepLibraryFile, libraryFetch } from "../services/local-library";
import { MediaImg } from "./LocalMediaElements";
import { mergeObjectMedia, splitObjectMedia, stillPhotos } from "@/lib/object/models";
import { useObjectsStore, type ObjectPublic } from "../stores/objects-store";
import { ObjectGlbPreview } from "./ObjectGlbPreview";
import {
	LibraryFileAttachButtons,
	LibraryFilePicker,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import { GenerationPromptsFields, promptsForSave } from "./GenerationPromptsFields";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { AppearsInSourcesList } from "./AppearsInSourcesList";
import { EntityVisionIndexButton } from "./EntityVisionIndexButton";

type Media = { url: string; name?: string; kind?: "photo" | "glb_frame" | "model" };

/** The line the panel shows for each stage of a model made on Hugging Face (services/hf-studio-mesh.ts). */
const MESH_STAGE_KEY = {
	waking: "meshOnHfWaking",
	starting: "meshOnHfStarting",
	glass: "meshOnHfGlass",
	sharpening: "meshOnHfSharpening",
	backdrop: "meshOnHfBackdrop",
	building: "meshOnHfBuilding",
	retry: "meshOnHfRetry",
	saving: "meshOnHfSaving",
} as const;

function uniqueByUrl<T extends { url: string }>(items: T[]): T[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		if (!item.url || seen.has(item.url)) return false;
		seen.add(item.url);
		return true;
	});
}

function mergeUnique<T extends { url: string }>(prev: T[], next: T[]): T[] {
	const have = new Set(prev.map((p) => p.url));
	const extra = next.filter((n) => n.url && !have.has(n.url));
	return extra.length ? [...prev, ...extra] : prev;
}

export function ObjectEditorDialog({
	object,
	onClose,
	onSaved,
	sourceFiles,
	initialName,
}: {
	object: ObjectPublic | null;
	onClose: () => void;
	onSaved: () => void;
	sourceFiles?: LibrarySourceHint[];
	initialName?: string;
}) {
	const t = useTranslations("editorPanelsB.objectEditorDialog");
	const split = splitObjectMedia(object?.photos ?? [], object?.modelUrl ?? null);
	const [name, setName] = useState(object?.name ?? initialName ?? "");
	const [photos, setPhotos] = useState<Media[]>(() => uniqueByUrl(split.stills));
	const [videos, setVideos] = useState<Media[]>(() => uniqueByUrl(object?.videos ?? []));
	const [models, setModels] = useState<Media[]>(() => uniqueByUrl(split.models));
	const [previewUrl, setPreviewUrl] = useState(split.models[0]?.url ?? "");
	const libraryObjects = useObjectsStore((s) => s.objects);
	const fetchObjects = useObjectsStore((s) => s.fetchObjects);
	const libraryLoaded = useObjectsStore((s) => s.loaded);
	const [prompts, setPrompts] = useState<string[]>(() => {
		const existing = object?.generationPrompts ?? [];
		return existing.length > 0 ? existing : [""];
	});
	const [platformName, setPlatformName] = useState(object?.platformName ?? "");
	const [price, setPrice] = useState(object?.price != null ? String(object.price) : "");
	const [salesDescription, setSalesDescription] = useState(object?.salesDescription ?? "");
	const [platformUrl, setPlatformUrl] = useState(object?.platformUrl ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [meshPickerOpen, setMeshPickerOpen] = useState(false);
	const [meshJobId, setMeshJobId] = useState<string | null>(null);
	const [meshBusy, setMeshBusy] = useState(false);
	const [clearGlass, setClearGlass] = useState(false);
	const [watertight, setWatertight] = useState(false);
	const [trellisReady, setTrellisReady] = useState<boolean | null>(null);
	const [imageEditReady, setImageEditReady] = useState<boolean | null>(null);
	const [createdObjectId, setCreatedObjectId] = useState<string | null>(null);
	const [destObjectId, setDestObjectId] = useState(object?.id ?? "");
	const meshPhotoInputRef = useRef<HTMLInputElement | null>(null);
	// Kept in this browser (services/local-library.ts): a guest's always, a signed-in person's when chosen.
	const hasAccount = getEditorHost().libraries.account;
	const [keepLocal, setKeepLocal] = useState(false);
	const local = !hasAccount || keepLocal || isLocalObjectId(object?.id);
	// Blender on the person's own Hugging Face ("Where work runs" → Set rooms in 3D): shown only there.
	const [bakeOnHf, setBakeOnHf] = useState(false);
	const [bakeStatus, setBakeStatus] = useState<string | null>(null);
	// A model from a photo on the person's own Hugging Face ("Where work runs" → Product 3D): made from this tab.
	const [meshOnHf, setMeshOnHf] = useState(false);
	const [meshStatus, setMeshStatus] = useState<string | null>(null);
	const [meshMadeHere, setMeshMadeHere] = useState(false);
	const meshProgress = useMcpJobProgress(meshJobId, { typicalMs: 10 * 60_000 });
	const thisObjectId = object?.id ?? createdObjectId ?? "";
	const destIsThis = !destObjectId || destObjectId === thisObjectId;
	const destReady = destIsThis ? Boolean(thisObjectId || name.trim()) : true;
	const ownedObjects = libraryObjects.filter((o) => o.role === "owner");
	const destLabel = destIsThis
		? name.trim() || object?.name || t("thisObject")
		: ownedObjects.find((o) => o.id === destObjectId)?.name || t("selectedObject");

	useEffect(() => {
		if (!libraryLoaded) void fetchObjects();
	}, [libraryLoaded, fetchObjects]);

	useEffect(() => {
		if (!object?.id) return;
		let live = true;
		void Promise.all([import("../services/gpu-machine"), import("../services/hf-studio-runner")])
			.then(async ([{ machineForKind }, { isHfStudioConfig }]) => isHfStudioConfig((await machineForKind("object_bake", { peek: true }))?.config))
			.then((on) => {
				if (live) setBakeOnHf(on);
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [object?.id]);

	useEffect(() => {
		let live = true;
		// A look that never asks or waits: opening this panel is not a job.
		void import("../services/gpu-machine")
			.then(({ kindGoesToHuggingFace }) => kindGoesToHuggingFace("product_mesh"))
			.then((on) => {
				if (live) setMeshOnHf(on);
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, []);

	/** Recenters the object's saved model and scales it to metres in Blender, on the person's Hugging Face. */
	const bakeSavedModel = async () => {
		if (!object?.id || bakeStatus) return;
		setError(null);
		setBakeStatus(t("bakeStarting"));
		try {
			// Checked again now (and a "Run on…" pick for this job used up): the setting may have changed.
			const [{ machineForKind }, { isHfStudioConfig }] = await Promise.all([import("../services/gpu-machine"), import("../services/hf-studio-runner")]);
			if (!isHfStudioConfig((await machineForKind("object_bake"))?.config)) throw new Error(t("bakeNeedsHf"));
			const { runObjectBakeOnHuggingFace } = await import("../services/hf-studio-bake");
			const done = await runObjectBakeOnHuggingFace({
				mode: "edit",
				args: { objectId: object.id, ops: ["recenter", "unitScale"] },
				onStatus: setBakeStatus,
			});
			addModel([{ url: done.glbUrl, name: t("bakedModel"), kind: "model" }]);
			setPreviewUrl(done.glbUrl);
			void fetchObjects();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("bakeFailed"));
		} finally {
			setBakeStatus(null);
		}
	};

	useEffect(() => {
		void libraryFetch("/api/objects/generate-mesh", { credentials: "include" })
			.then((r) => r.json())
			.then((j: { trellisReady?: boolean; imageEditReady?: boolean }) => {
				setTrellisReady(j.trellisReady === true);
				setImageEditReady(j.imageEditReady === true);
			})
			.catch(() => {
				setTrellisReady(false);
				setImageEditReady(false);
			});
	}, []);

	const addModel = (next: Media[]) => {
		setModels((prev) => {
			const merged = mergeUnique(prev, next);
			if (merged === prev) return prev;
			const last = next[next.length - 1]?.url;
			if (last) setPreviewUrl(last);
			else if (!previewUrl && merged[0]) setPreviewUrl(merged[0].url);
			return merged;
		});
	};

	const addFiles = async (files: FileList | null, kind: "photo" | "video" | "model") => {
		if (!files) return;
		for (const file of Array.from(files)) {
			const url = await keepLibraryFile(file, {
				local,
				filename: file.name,
				contentType: file.type || "application/octet-stream",
				kind: kind === "video" ? "video" : kind === "model" ? "file" : "image",
			});
			if (!url) continue;
			if (kind === "photo") setPhotos((p) => mergeUnique(p, [{ url, name: file.name, kind: "photo" }]));
			else if (kind === "video") setVideos((p) => mergeUnique(p, [{ url, name: file.name }]));
			else addModel([{ url, name: file.name, kind: "model" }]);
		}
	};

	const addLibrary = (picked: LibraryPickedFile[], kind: "photo" | "video" | "model") => {
		if (kind === "photo") {
			setPhotos((p) =>
				mergeUnique(
					p,
					picked.map((f) => ({ url: f.url, name: f.name, kind: "photo" as const })),
				),
			);
			return;
		}
		if (kind === "video") {
			setVideos((p) => mergeUnique(p, picked.map((f) => ({ url: f.url, name: f.name }))));
			return;
		}
		addModel(picked.map((f) => ({ url: f.url, name: f.name, kind: "model" })));
	};

	useEffect(() => {
		const jobObjectId = meshProgress.job?.objectId;
		if (jobObjectId && !createdObjectId) {
			setCreatedObjectId(jobObjectId);
			if (destIsThis && !destObjectId) setDestObjectId(jobObjectId);
		}
		const glb = meshProgress.job?.glbUrl || meshProgress.job?.url;
		if (glb && destIsThis) addModel([{ url: glb, name: "Generated mesh", kind: "model" }]);
		if (meshProgress.job?.failed) {
			setError(meshProgress.job.error || t("meshFailed"));
			setMeshBusy(false);
		}
		if (meshProgress.job?.done) {
			setMeshBusy(false);
			void fetchObjects();
		}
	}, [
		meshProgress.job?.glbUrl,
		meshProgress.job?.url,
		meshProgress.job?.objectId,
		meshProgress.job?.failed,
		meshProgress.job?.done,
		meshProgress.job?.error,
		createdObjectId,
		destObjectId,
		destIsThis,
		fetchObjects,
	]);

	useEffect(() => {
		if (!destIsThis || !thisObjectId) return;
		const row = libraryObjects.find((o) => o.id === thisObjectId);
		if (!row) return;
		const incoming = splitObjectMedia(row.photos, row.modelUrl).models;
		if (incoming.length) addModel(incoming);
	}, [libraryObjects, thisObjectId, destIsThis]);

	const startMeshFromUrl = async (imageUrl: string, photoName?: string) => {
		if (!imageUrl || meshBusy) return;
		if (!destReady) {
			setError(t("needName"));
			return;
		}
		setMeshBusy(true);
		setMeshMadeHere(false);
		setError(null);
		setMeshPickerOpen(false);
		if (photoName || imageUrl) {
			setPhotos((p) => mergeUnique(p, [{ url: imageUrl, name: photoName || "Photo", kind: "photo" }]));
		}
		try {
			const destId = destObjectId || thisObjectId || undefined;
			// Checked now (and a "Run on…" pick for this job used up): where the Product 3D row sends it.
			const { kindGoesToHuggingFace } = await import("../services/gpu-machine");
			if (await kindGoesToHuggingFace("product_mesh", { take: true })) {
				// On the person's own Hugging Face, from this tab (services/hf-studio-mesh.ts).
				setMeshStatus(t("meshOnHfStarting"));
				const { runProductMeshOnHuggingFace } = await import("../services/hf-studio-mesh");
				const done = await runProductMeshOnHuggingFace({
					args: {
						imageUrl,
						photoName,
						objectId: destId,
						name: destId ? undefined : name.trim(),
						photos: destId ? undefined : photos,
						clearGlass,
						keepLocal: !destId && local,
					},
					// The stages in the person's language (the job's own status texts are English).
					onStage: (stage) => setMeshStatus(t(MESH_STAGE_KEY[stage])),
				});
				if (done.objectId) {
					setCreatedObjectId(done.objectId);
					if (destIsThis) setDestObjectId(done.objectId);
				}
				if (destIsThis) addModel([{ url: done.glbUrl, name: "Generated mesh", kind: "model" }]);
				void fetchObjects();
				setMeshStatus(null);
				setMeshMadeHere(true);
				setMeshBusy(false);
				return;
			}
			const res = await fetch("/api/objects/generate-mesh", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					imageUrl,
					photoName,
					objectId: destId,
					name: destId ? undefined : name.trim(),
					photos: destId ? undefined : photos,
					clearGlass,
					watertight,
				}),
			});
			const json = (await res.json()) as {
				error?: string;
				jobId?: string;
				glbUrl?: string | null;
				objectId?: string;
				status?: string;
			};
			if (!res.ok) throw new Error(json.error || t("couldNotStartMesh"));
			if (json.objectId) {
				setCreatedObjectId(json.objectId);
				if (destIsThis) setDestObjectId(json.objectId);
				void fetchObjects();
			}
			if (json.glbUrl && destIsThis) {
				addModel([{ url: json.glbUrl, name: "Generated mesh", kind: "model" }]);
				setMeshBusy(false);
			}
			if (json.jobId) setMeshJobId(json.jobId);
			else if (!json.glbUrl) setMeshBusy(false);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("couldNotStartMesh"));
			setMeshStatus(null);
			setMeshBusy(false);
		}
	};

	const startMeshFromFiles = async (files: FileList | null) => {
		if (!files?.[0]) return;
		const file = files[0];
		const url = await keepLibraryFile(file, { local, filename: file.name, contentType: file.type || "image/jpeg", kind: "image" });
		if (url) await startMeshFromUrl(url, file.name);
	};

	const captureFrame = async (blob: Blob) => {
		const url = await keepLibraryFile(blob, { local, filename: `glb-frame-${Date.now()}.jpg`, contentType: "image/jpeg", kind: "image" });
		if (url) setPhotos((p) => mergeUnique(p, [{ url, name: "3D frame", kind: "glb_frame" }]));
	};

	const meshesOf = (o: ObjectPublic) =>
		splitObjectMedia(o.photos, o.modelUrl).models.map((m) => ({
			url: m.url,
			name: m.name || o.name,
			kind: "model" as const,
		}));
	const objectMeshOn = (o: ObjectPublic) => {
		const meshes = meshesOf(o);
		return meshes.length > 0 && meshes.every((m) => models.some((x) => x.url === m.url));
	};
	const libraryWithMeshes = libraryObjects.filter(
		(o) => o.id !== object?.id && meshesOf(o).length > 0,
	);

	const save = async () => {
		if (!name.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const persisted = mergeObjectMedia(photos, models);
			const existingId = object?.id ?? createdObjectId;
			const leaveModelUntouched = (meshBusy || Boolean(meshJobId)) && models.length === 0;
			const payload: Record<string, unknown> = {
				name: name.trim(),
				photos: persisted.photos,
				videos,
				generationPrompts: promptsForSave(prompts),
				platformName: platformName.trim() || null,
				platformUrl: platformUrl.trim() || null,
				price: price.trim() ? Number(price) : null,
				salesDescription: salesDescription.trim() || null,
			};
			if (!leaveModelUntouched) payload.modelUrl = persisted.modelUrl;
			const res = await libraryFetch(existingId ? `/api/objects/${existingId}` : "/api/objects", {
				method: existingId ? "PATCH" : "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(!existingId && keepLocal ? { ...payload, keepLocal: true } : payload),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("saveFailed"));
			onSaved();
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<EditorModalPortal>
		<div className={EDITOR_MODAL_OVERLAY_CLASS}>
			<div className="relative z-10 w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
				<div className="flex items-start justify-between">
					<h3 className="text-2 font-semibold text-text-primary">
						{object ? t("editTitle") : t("addTitle")}
					</h3>
					<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 text-text-muted">
						<X size={16} />
					</button>
				</div>
				<label className="block text-11px text-text-secondary">
					{t("name")}
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
					/>
				</label>
				{!object && !createdObjectId && hasAccount ? (
					<label className="flex items-center gap-2 text-11px text-text-secondary">
						<input type="checkbox" checked={keepLocal} onChange={(e) => setKeepLocal(e.target.checked)} />
						{t("keepLocal")}
					</label>
				) : null}
				{local && object ? <p className="text-11px text-text-muted">{t("keptHereNote")}</p> : null}
				<div className="grid grid-cols-2 gap-2">
					<label className="block text-11px text-text-secondary">
						{t("price")}
						<input
							value={price}
							onChange={(e) => setPrice(e.target.value)}
							placeholder={t("optional")}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>
					<label className="block text-11px text-text-secondary col-span-2">
						{t("salesDescription")}
						<textarea
							value={salesDescription}
							onChange={(e) => setSalesDescription(e.target.value)}
							placeholder={t("salesPlaceholder")}
							rows={2}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>
				</div>
				<div>
					<p className="text-11px text-text-secondary mb-1">{t("photosHeading")}</p>
					<div className="flex flex-wrap gap-1.5 mb-1">
						{photos.map((img) => (
							<span key={img.url} className="relative">
								<MediaImg src={img.url} alt="" className="w-12 h-12 rounded object-cover" />
								<button
									type="button"
									title={t("remove")}
									onClick={() => setPhotos((p) => p.filter((i) => i.url !== img.url))}
									className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center"
								>
									<X size={10} />
								</button>
							</span>
						))}
					</div>
					<LibraryFileAttachButtons
						title={t("choosePhotos")}
						accept={["image"]}
						multiple
						localAccept="image/*"
						embedded
						sourceFiles={sourceFiles}
						pickedUrls={photos.map((i) => i.url)}
						onRemove={(url) => setPhotos((p) => p.filter((i) => i.url !== url))}
						onLibrary={(files) => addLibrary(files, "photo")}
						onLocal={(files) => void addFiles(files, "photo")}
					/>
					{/* Finding the object in footage is our server's index: not for one kept on this computer. */}
					{local ? null : (
						<div className="mt-1">
							<EntityVisionIndexButton
								kind="object"
								entityId={thisObjectId || null}
								photosKey={`${photos.length}:${busy ? 1 : 0}`}
							/>
						</div>
					)}
				</div>
				<div>
					<p className="text-11px text-text-secondary mb-1">{t("videos")}</p>
					<div className="flex flex-wrap gap-1 mb-1">
						{videos.map((vid) => (
							<span
								key={vid.url}
								className="inline-flex items-center gap-1 text-10px px-1.5 py-0.5 rounded border border-border"
							>
								<span className="max-w-[8rem] truncate">{vid.name || t("video")}</span>
								<button
									type="button"
									title={t("remove")}
									onClick={() => setVideos((p) => p.filter((v) => v.url !== vid.url))}
								>
									<X size={10} />
								</button>
							</span>
						))}
					</div>
					<LibraryFileAttachButtons
						title={t("chooseVideos")}
						accept={["video"]}
						multiple
						localAccept="video/*"
						embedded
						sourceFiles={sourceFiles}
						pickedUrls={videos.map((v) => v.url)}
						onRemove={(url) => setVideos((p) => p.filter((v) => v.url !== url))}
						onLibrary={(files) => addLibrary(files, "video")}
						onLocal={(files) => void addFiles(files, "video")}
					/>
				</div>
				<div>
					<p className="text-11px text-text-secondary mb-1">{t("modelsHeading")}</p>
					{models.length > 0 ? (
						<ul className="mb-1.5 rounded-lg border border-border divide-y divide-border bg-background-secondary">
							{models.map((m, i) => (
								<li key={m.url} className="flex items-center gap-2 px-2 py-1.5">
									<button
										type="button"
										onClick={() => setPreviewUrl(m.url)}
										className="flex-1 min-w-0 text-left text-11px text-text-primary truncate"
									>
										{m.name || t("model")}
										{previewUrl === m.url ? (
											<span className="ml-1 text-10px text-text-muted">{t("previewTag")}</span>
										) : null}
									</button>
									{/* The object uses the first one (mergeObjectMedia). */}
									{models.length < 2 ? null : i === 0 ? (
										<span className="shrink-0 px-1.5 text-10px text-text-muted">{t("inUse")}</span>
									) : (
										<button
											type="button"
											aria-label={t("useModel", { name: m.name || t("model") })}
											onClick={() => {
												setModels((prev) => [m, ...prev.filter((x) => x.url !== m.url)]);
												setPreviewUrl(m.url);
											}}
											className="shrink-0 rounded px-1.5 py-0.5 text-10px text-primary"
										>
											{t("use")}
										</button>
									)}
									<button
										type="button"
										title={t("remove")}
										onClick={() => {
											setModels((prev) => {
												const next = prev.filter((x) => x.url !== m.url);
												if (previewUrl === m.url) setPreviewUrl(next[0]?.url ?? "");
												return next;
											});
										}}
									>
										<X size={10} />
									</button>
								</li>
							))}
						</ul>
					) : null}
					{bakeOnHf && object?.modelUrl ? (
						<button
							type="button"
							onClick={() => void bakeSavedModel()}
							disabled={Boolean(bakeStatus)}
							title={t("bakeHint")}
							className="mb-1.5 inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-11px text-text-primary hover:bg-background-secondary disabled:opacity-60"
						>
							{bakeStatus ? <Loader2 size={10} className="animate-spin" /> : null}
							{bakeStatus ?? t("bakeButton")}
						</button>
					) : null}
					{libraryWithMeshes.length > 0 ? (
						<div className="mb-1.5 space-y-1">
							<p className="text-10px text-text-muted">
								{t("libraryHint")}
							</p>
							<ul className="max-h-36 overflow-y-auto rounded-lg border border-border divide-y divide-border bg-background-secondary">
								{libraryWithMeshes.map((o) => {
									const on = objectMeshOn(o);
									const thumb = stillPhotos(o.photos)[0]?.url;
									const meshes = meshesOf(o);
									const previewing = meshes.some((m) => m.url === previewUrl);
									return (
										<li
											key={o.id}
											className={`flex items-center gap-1 px-2 py-1.5 ${
												previewing ? "bg-background" : on ? "bg-primary/10" : ""
											}`}
										>
											<button
												type="button"
												title={t("previewMesh")}
												onClick={() => {
													if (previewing && meshes.length > 1) {
														const idx = meshes.findIndex((m) => m.url === previewUrl);
														const cycle = meshes[(idx + 1 + meshes.length) % meshes.length];
														if (cycle?.url) setPreviewUrl(cycle.url);
														return;
													}
													if (meshes[0]?.url) setPreviewUrl(meshes[0].url);
												}}
												className="flex min-w-0 flex-1 items-center gap-2 text-left"
											>
												{thumb ? (
													<MediaImg src={thumb} alt="" className="w-8 h-8 rounded object-cover shrink-0" />
												) : (
													<span className="w-8 h-8 rounded bg-background flex items-center justify-center text-10px text-text-muted shrink-0">
														{o.name[0]?.toUpperCase() ?? "3"}
													</span>
												)}
												<span className="min-w-0 flex-1 text-11px text-text-primary truncate">
													{o.name}
													{previewing ? (
														<span className="ml-1 text-10px text-text-muted">{t("previewTag")}</span>
													) : null}
													{meshes.length > 1 ? (
														<span className="ml-1 text-10px text-text-muted">{t("meshCount", { count: meshes.length })}</span>
													) : null}
												</span>
											</button>
											<button
												type="button"
												onClick={() => {
													if (on) {
														const drop = new Set(meshes.map((m) => m.url));
														setModels((prev) => {
															const next = prev.filter((m) => !drop.has(m.url));
															if (previewUrl && drop.has(previewUrl)) setPreviewUrl(next[0]?.url ?? "");
															return next;
														});
														return;
													}
													addModel(meshes);
												}}
												className={`text-10px shrink-0 px-1.5 py-0.5 rounded ${
													on ? "text-text-secondary" : "text-primary"
												}`}
											>
												{on ? t("remove") : t("use")}
											</button>
										</li>
									);
								})}
							</ul>
						</div>
					) : null}
					{previewUrl ? (
						<div className="mb-1.5">
							<ObjectGlbPreview modelUrl={previewUrl} onCapture={(b) => void captureFrame(b)} />
						</div>
					) : null}
					<LibraryFileAttachButtons
						title={t("chooseModels")}
						accept={["model"]}
						multiple
						localAccept=".glb,.gltf,.vrm"
						embedded
						sourceFiles={sourceFiles}
						pickedUrls={models.map((m) => m.url)}
						onRemove={(url) => {
							setModels((prev) => {
								const next = prev.filter((m) => m.url !== url);
								if (previewUrl === url) setPreviewUrl(next[0]?.url ?? "");
								return next;
							});
						}}
						onLibrary={(files) => addLibrary(files, "model")}
						onLocal={(files) => void addFiles(files, "model")}
						afterChoose={
							<div className="space-y-1.5">
								<label className="block text-11px text-text-secondary">
									{t("saveTo")}
									<select
										value={destObjectId}
										onChange={(e) => setDestObjectId(e.target.value)}
										disabled={meshBusy}
										className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary disabled:opacity-50"
									>
										<option value={thisObjectId}>
											{thisObjectId
												? name.trim()
													? t("thisObjectNamed", { name: name.trim() })
													: t("thisObjectOption")
												: name.trim()
													? t("newObjectNamed", { name: name.trim() })
													: t("thisObjectNameFirst")}
										</option>
										{ownedObjects
											.filter((o) => o.id !== thisObjectId)
											.map((o) => (
												<option key={o.id} value={o.id}>
													{o.name}
												</option>
											))}
									</select>
								</label>
								<p className="text-10px text-text-muted">
									{meshOnHf ? t("meshOnHfNote", { dest: destLabel }) : t("upscaleNote", { dest: destLabel })}
								</p>
								<label className="flex items-start gap-2 text-11px text-text-secondary">
									<input
										type="checkbox"
										checked={clearGlass}
										disabled={meshBusy}
										onChange={(e) => setClearGlass(e.target.checked)}
										className="mt-0.5"
									/>
									<span>
										{t("clearGlass")}
										{clearGlass && imageEditReady === false && !meshOnHf ? (
											<span className="block text-10px text-text-muted">
												{t("glassDownloading")}
											</span>
										) : (
											<span className="block text-10px text-text-muted">
												{t("clearGlassHint")}
											</span>
										)}
									</span>
								</label>
								{/* TRELLIS always closes cracks (Hugging Face and our boxes); the tick is the desktop app's. */}
								{meshOnHf ? null : <label className="flex items-start gap-2 text-11px text-text-secondary">
									<input
										type="checkbox"
										checked={watertight}
										disabled={meshBusy}
										onChange={(e) => setWatertight(e.target.checked)}
										className="mt-0.5"
									/>
									<span>
										{t("watertight")}
										<span className="block text-10px text-text-muted">
											{t("watertightHint")}
										</span>
									</span>
								</label>}
								<button
									type="button"
									disabled={
										meshBusy ||
										!destReady ||
										(!meshOnHf && (trellisReady === false || (clearGlass && imageEditReady === false)))
									}
									onClick={() => setMeshPickerOpen((open) => !open)}
									className="w-full inline-flex items-center justify-center gap-1.5 text-11px px-2 py-2 rounded-lg border border-dashed border-border text-text-primary disabled:opacity-50"
								>
									{meshBusy ? (
										<Loader2 size={12} className="animate-spin" />
									) : (
										<ImageIcon size={12} />
									)}
									{meshBusy
										? t("makingPackshot")
										: meshPickerOpen
											? t("hidePicker")
											: models.length > 0
												? t("makeAnother")
												: t("makePackshot")}
								</button>
								{trellisReady === false && !meshOnHf ? (
									<p className="text-10px text-text-muted">
										{t("modelDownloading")}
									</p>
								) : null}
								<button
									type="button"
									disabled={
										meshBusy ||
										!destReady ||
										(!meshOnHf && (trellisReady === false || (clearGlass && imageEditReady === false)))
									}
									onClick={() => meshPhotoInputRef.current?.click()}
									className="text-10px text-text-muted hover:text-text-secondary disabled:opacity-50"
								>
									{t("uploadFromComputer")}
								</button>
								{photos.length > 0 && !meshBusy && destReady ? (
									<div className="flex flex-wrap items-center gap-1">
										<span className="text-10px text-text-muted">{t("useAbove")}</span>
										{photos.map((img) => (
											<button
												key={img.url}
												type="button"
												title={img.name || t("useThisPhoto")}
												onClick={() => void startMeshFromUrl(img.url, img.name)}
												className="w-8 h-8 rounded overflow-hidden border border-border"
											>
												<MediaImg src={img.url} alt="" className="w-full h-full object-cover" />
											</button>
										))}
									</div>
								) : null}
							</div>
						}
					/>
					{(meshProgress.job?.done || meshMadeHere) && !meshBusy ? (
						<p className="mt-1.5 text-10px text-text-muted">
							{t("meshSaved", { dest: destLabel })}
						</p>
					) : meshBusy || meshJobId ? (
						<div className="mt-1.5 space-y-1">
							<div className="h-1.5 rounded-full bg-background-secondary overflow-hidden">
								<div
									className="h-full bg-primary transition-[width] duration-500"
									style={{ width: `${Math.max(meshProgress.percent, 4)}%` }}
								/>
							</div>
							<p className="text-10px text-text-muted" title={meshProgress.label}>
								{meshStatus
									? meshStatus
									: meshProgress.job
										? t("savingTo", { caption: meshProgress.caption, dest: destLabel })
										: t("queuedFor", { dest: destLabel })}
							</p>
						</div>
					) : (
						<p className="text-10px text-text-muted">
							{t("idleHint")}
						</p>
					)}
					<input
						ref={meshPhotoInputRef}
						type="file"
						accept="image/*"
						className="sr-only"
						onChange={(e) => {
							if (e.target.files?.length) void startMeshFromFiles(e.target.files);
							e.target.value = "";
						}}
					/>
					{meshPickerOpen ? (
						<LibraryFilePicker
							embedded
							title={t("choosePhotoFor3d")}
							accept={["image"]}
							multiple={false}
							onClose={() => setMeshPickerOpen(false)}
							onPick={(files) => {
								const first = files[0];
								if (first) void startMeshFromUrl(first.url, first.name);
							}}
						/>
					) : null}
				</div>
				<GenerationPromptsFields value={prompts} onChange={setPrompts} />
				<div className="grid grid-cols-2 gap-2">
					<label className="block text-11px text-text-secondary">
						{t("siteName")}
						<input
							value={platformName}
							onChange={(e) => setPlatformName(e.target.value)}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>
					<label className="block text-11px text-text-secondary">
						{t("siteUrl")}
						<input
							value={platformUrl}
							onChange={(e) => setPlatformUrl(e.target.value)}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>
				</div>
				{thisObjectId && !local ? <AppearsInSourcesList objectId={thisObjectId} /> : null}
				{error ? <p className="text-11px text-red-11">{error}</p> : null}
				<button
					type="button"
					disabled={busy || !name.trim()}
					onClick={() => void save()}
					className="w-full text-1 px-3 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
				>
					{busy ? <Loader2 size={12} className="animate-spin mx-auto" /> : t("save")}
				</button>
			</div>
		</div>
		</EditorModalPortal>
	);
}
