"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { useClonedVoicesStore } from "../stores/cloned-voices-store";
import { VoiceSelect } from "./VoiceSelect";
import {
	LibraryFileAttachButtons,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import type { AvatarPublic } from "../stores/avatars-store";
import { GenerationPromptsFields, promptsForSave } from "./GenerationPromptsFields";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";
import { ObjectGlbPreview } from "./ObjectGlbPreview";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { useAvatarsStore } from "../stores/avatars-store";
import { AppearsInSourcesList } from "./AppearsInSourcesList";
import { AvatarFootagePanel } from "./AvatarFootagePanel";
import { AvatarLooksLibrary } from "./AvatarLooksLibrary";
import {
	avatarMeshRefs,
	avatarStillRefs,
	isAvatarMeshRef,
	mergeMeshHistory,
	meshSourceUrl as sourceOfMesh,
} from "@/lib/avatar/meshes";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import { editSourceStill, nextEditCount } from "@/lib/vision/look-measure";
import { inspectLooks } from "./look-inspect-client";
import { EntityVisionIndexButton } from "./EntityVisionIndexButton";

function uniqueByUrl<T extends { url: string }>(items: T[]): T[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		if (!item.url || seen.has(item.url)) return false;
		seen.add(item.url);
		return true;
	});
}

function uniqueUrls(urls: string[]): string[] {
	return [...new Set(urls.filter(Boolean))];
}

function editSourceFor(images: AvatarMediaRef[], url: string) {
	return editSourceStill(url, new Map(images.map((row) => [row.url, row])));
}

function mergeUnique<T extends { url: string }>(prev: T[], next: T[]): T[] {
	const have = new Set(prev.map((p) => p.url));
	const extra = next.filter((n) => n.url && !have.has(n.url));
	return extra.length ? [...prev, ...extra] : prev;
}

export function AvatarEditorDialog({
	avatar,
	onClose,
	onSaved,
	sourceFiles,
}: {
	avatar: AvatarPublic | null;
	onClose: () => void;
	onSaved: () => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("editorPanelsA.avatarEditorDialog");
	const cardRef = useRef<HTMLDivElement>(null);
	const titleId = useId();
	// The dialog takes the focus when it opens and gives it back when it closes.
	// Left on the button that opened it, Escape went to the editor's own key
	// handling around that button, which keeps it, and never reached this dialog.
	// The card mounts one render after this component (EditorModalPortal waits for
	// <body>), so it takes the focus in its ref, not in an effect here.
	useEffect(() => {
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		return () => opener?.focus({ preventScroll: true });
	}, []);
	const focusedOnOpen = useRef(false);
	const setCardRef = (el: HTMLDivElement | null) => {
		cardRef.current = el;
		if (el && !focusedOnOpen.current) {
			focusedOnOpen.current = true;
			el.focus({ preventScroll: true });
		}
	};
	// Escape closes the dialog, the keyboard twin of its ×. Not while a picker or
	// question is open over it: those are later overlays on <body> and take the key.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			for (let el = cardRef.current?.parentElement?.nextElementSibling; el; el = el.nextElementSibling) {
				if (el.classList.contains("fixed") && el.classList.contains("inset-0")) return;
				if (el.querySelector(".fixed.inset-0")) return;
			}
			onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);
	const [name, setName] = useState(avatar?.name ?? "");
	const [subjectKind, setSubjectKind] = useState<"ai" | "human">(avatar?.subjectKind ?? "ai");
	const [images, setImages] = useState<AvatarMediaRef[]>(() => uniqueByUrl(avatar?.sourceImages ?? []));
	const [sourceStillUrl, setSourceStillUrl] = useState("");
	const [inspectJobs, setInspectJobs] = useState<string[]>([]);
	const [inspectBusy, setInspectBusy] = useState(false);
	const [inspectCaption, setInspectCaption] = useState("");
	const [recolorJobId, setRecolorJobId] = useState<string | null>(null);
	const [recolorMeta, setRecolorMeta] = useState<{
		source: AvatarMediaRef;
		garment: "top" | "bottom";
		color: string;
	} | null>(null);
	const [prompts, setPrompts] = useState<string[]>(() => {
		const existing = avatar?.generationPrompts ?? [];
		return existing.length > 0 ? existing : [""];
	});
	const [interests, setInterests] = useState(avatar?.interests ?? "");
	const [bio, setBio] = useState(avatar?.bio ?? "");
	const [platforms, setPlatforms] = useState<Array<{ name: string; url: string }>>(() =>
		avatar?.platforms?.length ? avatar.platforms : [{ name: "", url: "" }],
	);
	const setPlatformAt = (index: number, patch: Partial<{ name: string; url: string }>) =>
		setPlatforms((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
	const [voiceId, setVoiceId] = useState(avatar?.voiceId ?? "");
	const [sampleUrls, setSampleUrls] = useState<string[]>(() => uniqueUrls(avatar?.voiceSampleUrls ?? []));
	const [clips, setClips] = useState(avatar?.clips ?? []);
	const [accounts, setAccounts] = useState<
		Array<{ id: string; platform: string; display_name: string }>
	>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [savedAvatarId, setSavedAvatarId] = useState(avatar?.id ?? "");
	const [previewUrl, setPreviewUrl] = useState(avatar?.modelUrl ?? "");
	const [meshSourceUrl, setMeshSourceUrl] = useState("");
	const [meshPickerOpen, setMeshPickerOpen] = useState(false);
	const [addedMeshSources, setAddedMeshSources] = useState<string[]>([]);
	const meshJobSource = useRef("");
	const [meshJobId, setMeshJobId] = useState<string | null>(null);
	const [meshBusy, setMeshBusy] = useState(false);
	const fetchVoices = useClonedVoicesStore((s) => s.fetchVoices);
	const clonedVoices = useClonedVoicesStore((s) => s.voices);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const didDefaultVoice = useRef(Boolean(avatar?.voiceId));
	const libraryAvatars = useAvatarsStore((s) => s.avatars);
	const meshProgress = useMcpJobProgress(meshJobId, { typicalMs: 10 * 60_000 });
	const inspectJobId = inspectJobs[0] ?? null;
	const inspectProgress = useMcpJobProgress(inspectJobId, { typicalMs: 60_000 });
	const recolorProgress = useMcpJobProgress(recolorJobId, { typicalMs: 3 * 60_000 });
	const thisAvatarId = avatar?.id ?? savedAvatarId;
	const canEditLooks = avatar?.role !== "user";

	useEffect(() => {
		if (didDefaultVoice.current) return;
		if (avatar?.voiceId) {
			didDefaultVoice.current = true;
			return;
		}
		const newest = clonedVoices.find((v) => !v.shared) ?? clonedVoices[0];
		if (newest?.id) {
			setVoiceId(newest.id);
			didDefaultVoice.current = true;
		}
	}, [avatar?.voiceId, clonedVoices]);

	useEffect(() => {
		if (!inspectJobId || !inspectProgress.job?.done) return;
		const id = thisAvatarId;
		if (!id) return;
		let cancelled = false;
		void fetch(`/api/avatars/${id}`, { credentials: "include" })
			.then((r) => r.json())
			.then((j) => {
				if (cancelled) return;
				const next = j?.avatar?.sourceImages;
				if (Array.isArray(next)) setImages(uniqueByUrl(next));
				setInspectJobs((prev) => prev.slice(1));
			})
			.catch(() => {
				if (!cancelled) setInspectJobs((prev) => prev.slice(1));
			});
		return () => {
			cancelled = true;
		};
	}, [inspectJobId, inspectProgress.job?.done, thisAvatarId]);

	useEffect(() => {
		const glb = meshProgress.job?.glbUrl || meshProgress.job?.url;
		if (glb) {
			const from = meshJobSource.current;
			setPreviewUrl(glb);
			setImages((prev) => {
				if (prev.some((row) => row.url === glb)) {
					if (!from) return prev;
					return prev.map((row) =>
						row.url === glb && !(row.editedFrom ?? []).includes(from)
							? { ...row, kind: "model", editedFrom: [...(row.editedFrom ?? []), from] }
							: row,
					);
				}
				return [
					...prev,
					{
						url: glb,
						name: "3D character",
						kind: "model" as const,
						...(from ? { editedFrom: [from] } : {}),
					},
				];
			});
		}
		if (meshProgress.job?.failed) {
			setError(meshProgress.job.error || t("meshFailed"));
			setMeshBusy(false);
		}
		if (meshProgress.job?.done) {
			setMeshBusy(false);
			void fetchAvatars();
		}
	}, [
		meshProgress.job?.glbUrl,
		meshProgress.job?.url,
		meshProgress.job?.failed,
		meshProgress.job?.done,
		meshProgress.job?.error,
		fetchAvatars,
	]);

	useEffect(() => {
		if (!recolorJobId || !recolorProgress.job?.done || !recolorMeta) return;
		const url = recolorProgress.job.url;
		if (url) {
			const parent = editSourceFor(images, recolorMeta.source.url);
			const next: AvatarMediaRef = {
				...recolorMeta.source,
				url,
				pinned: false,
				duplicateOf: undefined,
				contentHash: undefined,
				inspectedAt: new Date().toISOString(),
				origin: "generated",
				editCount: nextEditCount(parent),
				editedFrom: [parent?.url ?? recolorMeta.source.url],
			};
			if (recolorMeta.garment === "top") next.topColor = recolorMeta.color;
			else next.bottomColor = recolorMeta.color;
			setImages((prev) => mergeUnique(prev, [next]));
		}
		setRecolorJobId(null);
		setRecolorMeta(null);
	}, [recolorJobId, recolorProgress.job, recolorMeta]);

	useEffect(() => {
		void fetchAvatars();
		void fetchVoices();
		void fetch("/api/social-connections", { credentials: "include" })
			.then((r) => r.json())
			.then((j) => {
				setAccounts(
					Array.isArray(j.connections)
						? j.connections.map((c: { id: string; platform: string; display_name: string }) => ({
								id: c.id,
								platform: c.platform,
								display_name: c.display_name,
							}))
						: [],
				);
			})
			.catch(() => {});
	}, [fetchVoices, fetchAvatars]);

	const addFiles = async (files: FileList | null, kind: "image" | "audio") => {
		if (!files) return;
		for (const file of Array.from(files)) {
			let contentHash: string | undefined;
			if (kind === "image") {
				const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
				contentHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
				const known = images.some((row) => row.contentHash === contentHash);
				if (known) continue;
			}
			const { url } = await uploadToAppStorage({
				blob: file,
				filename: file.name,
				contentType: file.type,
				purpose: kind === "audio" ? "clone-sample" : undefined,
				kind: kind === "audio" ? "tts" : "image",
			});
			if (!url) continue;
			if (kind === "image") {
				setImages((prev) =>
					mergeUnique(prev, [{ url, name: file.name, contentHash, origin: "upload", editCount: 0 }]),
				);
			} else setSampleUrls((prev) => (prev.includes(url) ? prev : [...prev, url]));
		}
	};

	const addLibrary = (picked: LibraryPickedFile[], kind: "image" | "audio" | "clip") => {
		if (kind === "image") {
			setImages((prev) =>
				mergeUnique(prev, picked.map((f) => ({ url: f.url, name: f.name, origin: "library" as const, editCount: 0 }))),
			);
			return;
		}
		if (kind === "audio") {
			setSampleUrls((prev) => uniqueUrls([...prev, ...picked.map((f) => f.url)]));
			return;
		}
		const first = picked[0];
		if (first) void addClipUrl(first.url, first.name, first);
	};

	const startRecolor = async (opts: { url: string; garment: "top" | "bottom"; color: string }) => {
		const source = images.find((row) => row.url === opts.url);
		const article = opts.garment === "top" ? source?.top : source?.bottom;
		if (!source || !article || !opts.color) return;
		setError(null);
		try {
			const res = await fetch("/api/ai-content/compose", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					holdPhysique: true,
					images: [opts.url],
					prompt: `Change only the ${article}'s color to ${opts.color}. Keep the pose, body, background, action, location, and lighting from Picture 1.`,
				}),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("recolorFailed"));
			if (json.status === "running" && typeof json.jobId === "string") {
				setRecolorMeta({ source, garment: opts.garment, color: opts.color });
				setRecolorJobId(json.jobId);
				return;
			}
			if (typeof json.url === "string" && json.url) {
				const next: AvatarMediaRef = {
					...source,
					url: json.url,
					pinned: false,
					duplicateOf: undefined,
					contentHash: undefined,
					inspectedAt: new Date().toISOString(),
				};
				if (opts.garment === "top") next.topColor = opts.color;
				else next.bottomColor = opts.color;
				setImages((prev) => mergeUnique(prev, [next]));
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("recolorFailed"));
		}
	};

	const addClipUrl = async (
		url: string,
		name?: string,
		file?: Pick<LibraryPickedFile, "fileId" | "provider" | "sourceId" | "contentType">,
	) => {
		const id = thisAvatarId;
		if (!id || !url) return;
		const res = await fetch(`/api/avatars/${id}/clips`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				url,
				name,
				kind: "source",
				fileId: file?.fileId,
				provider: file?.provider,
				sourceId: file?.sourceId,
				contentType: file?.contentType,
			}),
		});
		const json = await res.json();
		if (!res.ok) {
			setError(json.error || t("addClipFailed"));
			return;
		}
		const clip = json.clip as { id: string; url: string; name: string | null; kind: string };
		setClips((prev) => [
			...prev,
			{ id: clip.id, url: clip.url, name: clip.name, kind: clip.kind, posts: [], look: null },
		]);
	};

	const removeClip = async (clipId: string) => {
		const id = thisAvatarId;
		if (!id) return;
		const res = await fetch(`/api/avatars/${id}/clips?clipId=${encodeURIComponent(clipId)}`, {
			method: "DELETE",
			credentials: "include",
		});
		if (!res.ok) return;
		setClips((prev) => prev.filter((clip) => clip.id !== clipId));
	};

	const toggleClipPost = async (clipId: string, accountId: string, on: boolean) => {
		const res = on
			? await fetch(`/api/avatars/clips/${clipId}/posts`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ socialConnectionId: accountId }),
				})
			: await fetch(
					`/api/avatars/clips/${clipId}/posts?socialConnectionId=${encodeURIComponent(accountId)}`,
					{ method: "DELETE", credentials: "include" },
				);
		if (!res.ok) return;
		setClips((prev) =>
			prev.map((clip) =>
				clip.id !== clipId
					? clip
					: {
							...clip,
							posts: on
								? [
										...clip.posts,
										{
											id: accountId,
											socialConnectionId: accountId,
											postedAt: new Date().toISOString(),
											source: "manual",
										},
									]
								: clip.posts.filter((p) => p.socialConnectionId !== accountId),
						},
			),
		);
	};

	const hideDuplicates = async () => {
		const id = thisAvatarId;
		if (!id || !canEditLooks) return;
		setError(null);
		try {
			await persistAvatar();
			const res = await fetch(`/api/avatars/${id}/looks-dedupe`, {
				method: "POST",
				credentials: "include",
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("hideDuplicatesFailed"));
			const next = json?.avatar?.sourceImages;
			if (Array.isArray(next)) setImages(uniqueByUrl(next));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("hideDuplicatesFailed"));
		}
	};

	const queueInspect = async (limit: 50 | 100) => {
		const id = thisAvatarId;
		if (!id || !canEditLooks || inspectBusy) return;
		setError(null);
		setInspectBusy(true);
		setInspectCaption(t("inspectLoading"));
		try {
			const { images: ranked, clipLooks } = await inspectLooks({
				images,
				clips: clips.map((c) => ({ id: c.id, url: c.url, look: c.look ?? null })),
				limit,
				onStep: (done, total) => setInspectCaption(`${done}/${total} `),
			});
			setImages(ranked);
			if (clipLooks.size) {
				setClips((prev) =>
					prev.map((clip) => {
						const look = clipLooks.get(clip.id);
						return look ? { ...clip, look } : clip;
					}),
				);
				await Promise.all(
					[...clipLooks.entries()].map(([clipId, look]) =>
						fetch(`/api/avatars/${id}/clips`, {
							method: "PATCH",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ clipId, look }),
						}),
					),
				);
			}
			const res = await fetch(`/api/avatars/${id}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sourceImages: ranked }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("inspectFailed"));
			const saved = json?.avatar?.sourceImages;
			if (Array.isArray(saved)) setImages(uniqueByUrl(saved));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("inspectFailed"));
		} finally {
			setInspectBusy(false);
			setInspectCaption("");
		}
	};

	const persistAvatar = async (): Promise<string> => {
		const payload = {
			name: name.trim(),
			subjectKind,
			sourceImages: images,
			generationPrompts: promptsForSave(prompts),
			interests: interests.trim() || null,
			bio: bio.trim() || null,
			platforms: platforms
				.map((p) => ({ name: p.name.trim(), url: p.url.trim() }))
				.filter((p) => p.name || p.url),
			voiceId: voiceId.trim() || null,
			voiceSampleUrls: sampleUrls,
		};
		const id = thisAvatarId;
		const res = await fetch(id ? `/api/avatars/${id}` : "/api/avatars", {
			method: id ? "PATCH" : "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error || t("saveFailed"));
		const nextId = String(json.avatar?.id ?? id);
		if (nextId) setSavedAvatarId(nextId);
		return nextId;
	};

	const save = async () => {
		if (!name.trim()) return;
		setBusy(true);
		setError(null);
		try {
			await persistAvatar();
			onSaved();
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	const startCharacterMesh = async (imageUrl: string, photoName?: string) => {
		if (!imageUrl || meshBusy) return;
		if (!avatarStillRefs(images).some((row) => row.url === imageUrl)) {
			setError(t("addPhotoFirst"));
			return;
		}
		if (!name.trim()) {
			setError(t("nameFirst"));
			return;
		}
		setMeshBusy(true);
		setError(null);
		meshJobSource.current = imageUrl;
		setMeshSourceUrl(imageUrl);
		setAddedMeshSources((prev) => (prev.includes(imageUrl) ? prev : [...prev, imageUrl]));
		try {
			const avatarId = await persistAvatar();
			const res = await fetch("/api/avatars/generate-mesh", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					imageUrl,
					photoName,
					avatarId,
				}),
			});
			const json = (await res.json()) as {
				error?: string;
				jobId?: string;
				glbUrl?: string | null;
				avatarId?: string;
			};
			if (!res.ok) throw new Error(json.error || t("meshStartFailed"));
			if (json.avatarId) setSavedAvatarId(json.avatarId);
			if (json.glbUrl) {
				setPreviewUrl(json.glbUrl);
				setMeshBusy(false);
			}
			if (json.jobId) setMeshJobId(json.jobId);
			else if (!json.glbUrl) setMeshBusy(false);
			void fetchAvatars();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("meshStartFailed"));
			setMeshBusy(false);
		}
	};

	useEffect(() => {
		if (!thisAvatarId) return;
		let cancelled = false;
		void fetch(`/api/avatars/${thisAvatarId}/character-meshes`, { credentials: "include" })
			.then((res) => (res.ok ? res.json() : null))
			.then((json: { meshes?: AvatarMediaRef[] } | null) => {
				if (cancelled || !Array.isArray(json?.meshes)) return;
				setImages((prev) => mergeMeshHistory(prev, json.meshes ?? []));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [thisAvatarId]);

	useEffect(() => {
		if (!thisAvatarId) return;
		const row = libraryAvatars.find((a) => a.id === thisAvatarId);
		if (!row) return;
		setImages((prev) => {
			const incoming = avatarMeshRefs(row.sourceImages ?? [], row.modelUrl);
			const have = new Set(prev.map((item) => item.url));
			const extra = incoming.filter((item) => !have.has(item.url));
			return extra.length ? [...prev, ...extra] : prev;
		});
		if (row.modelUrl) setPreviewUrl((current) => current || row.modelUrl || "");
	}, [libraryAvatars, thisAvatarId]);

	const stills = avatarStillRefs(images);
	const meshes = avatarMeshRefs(images, avatar?.modelUrl);
	const bench = stills.filter(
		(still) =>
			stills.length === 1 ||
			addedMeshSources.includes(still.url) ||
			meshes.some((mesh) => sourceOfMesh(mesh) === still.url),
	);
	const benchKey = bench.map((still) => still.url).join("\n");
	const selectedSource = bench.find((still) => still.url === meshSourceUrl) ?? null;
	const selectedMeshes = selectedSource
		? meshes.filter((mesh) => sourceOfMesh(mesh) === selectedSource.url)
		: [];
	const unlinkedMeshes = meshes.filter((mesh) => !sourceOfMesh(mesh));
	const unusedStills = stills.filter((still) => !bench.some((item) => item.url === still.url));

	useEffect(() => {
		const urls = benchKey ? benchKey.split("\n") : [];
		if (meshSourceUrl && urls.includes(meshSourceUrl)) return;
		if (urls[0]) setMeshSourceUrl(urls[0]);
	}, [benchKey, meshSourceUrl]);

	return (
		<EditorModalPortal>
		<div className={EDITOR_MODAL_OVERLAY_CLASS}>
			<div
				ref={setCardRef}
				tabIndex={-1}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				className="relative z-10 w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl space-y-3 outline-none"
			>
				<div className="flex items-start justify-between">
					<h3 id={titleId} className="text-2 font-semibold text-text-primary">
						{avatar ? t("editTitle") : t("addTitle")}
					</h3>
					<button
						type="button"
						onClick={onClose}
						title={t("close")}
						aria-label={t("close")}
						className="p-1 text-text-muted"
					>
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
				<div className="flex gap-3 text-11px">
					<label className="flex items-center gap-1">
						<input type="radio" checked={subjectKind === "ai"} onChange={() => setSubjectKind("ai")} />
						{t("aiGenerated")}
					</label>
					<label className="flex items-center gap-1">
						<input type="radio" checked={subjectKind === "human"} onChange={() => setSubjectKind("human")} />
						{t("realHuman")}
					</label>
				</div>
				<LibraryFileAttachButtons
					title={t("chooseImages")}
					accept={["image"]}
					multiple
					localAccept="image/*"
					embedded
					sourceFiles={sourceFiles}
					pickedUrls={avatarStillRefs(images).map((i) => i.url)}
					onRemove={(url) => setImages((prev) => prev.filter((i) => i.url !== url))}
					onLibrary={(files) => addLibrary(files, "image")}
					onLocal={(files) => void addFiles(files, "image")}
				/>
				<LibraryFileAttachButtons
					title={t("chooseClip")}
					accept={["video"]}
					multiple={false}
					localAccept="video/*"
					embedded
					sourceFiles={sourceFiles}
					pickedUrls={clips.map((c) => c.url)}
					onRemove={(url) => {
						const clip = clips.find((c) => c.url === url);
						if (clip) void removeClip(clip.id);
					}}
					onLibrary={(files) => {
						const first = files[0];
						if (first) void addClipUrl(first.url, first.name, first);
					}}
					onLocal={(files) => {
						const file = files[0];
						if (!file) return;
						void uploadToAppStorage({
							blob: file,
							filename: file.name,
							contentType: file.type,
							kind: "video",
						}).then(({ url, mediaId }) => {
							if (url) void addClipUrl(url, file.name, { fileId: mediaId ?? undefined, contentType: file.type });
						});
					}}
				/>
				<EntityVisionIndexButton
					kind="avatar"
					entityId={canEditLooks ? thisAvatarId : null}
					photosKey={`${images.length}:${busy ? 1 : 0}`}
				/>
				<AvatarLooksLibrary
					images={avatarStillRefs(images)}
					hasCharacterMesh={(url) =>
						avatarMeshRefs(images, avatar?.modelUrl).some((mesh) => sourceOfMesh(mesh) === url)
					}
					onChange={setImages}
					canEdit={canEditLooks}
					avatarId={thisAvatarId}
					inspectBusy={inspectBusy || inspectJobs.length > 0}
					inspectCaption={inspectCaption || (inspectJobs.length ? t("tagging", { count: inspectJobs.length }) : "")}
					onInspect={(limit) => void queueInspect(limit)}
					clips={clips}
					onRemoveImage={(url) => setImages((prev) => prev.filter((i) => i.url !== url))}
					onRemoveClip={(clipId) => void removeClip(clipId)}
					accounts={accounts}
					onTogglePost={(clipId, accountId, on) => void toggleClipPost(clipId, accountId, on)}
					sourceUrl={sourceStillUrl}
					onUseAsSource={(url) => {
						setSourceStillUrl(url);
						setImages((prev) =>
							prev.map((row) => ({ ...row, sourceStill: row.url === url })),
						);
					}}
					recolorBusy={Boolean(recolorJobId)}
					onRecolor={(opts) => void startRecolor(opts)}
					onDedupe={() => void hideDuplicates()}
					onUnhide={(url) =>
						setImages((prev) =>
							prev.map((row) => (row.url === url ? { ...row, duplicateOf: "" } : row)),
						)
					}
				/>
				<GenerationPromptsFields value={prompts} onChange={setPrompts} />
				<label className="block text-11px text-text-secondary">
					{t("interests")}
					<textarea
						value={interests}
						onChange={(e) => setInterests(e.target.value)}
						placeholder={t("interestsPlaceholder")}
						rows={2}
						className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
					/>
				</label>
				<label className="block text-11px text-text-secondary">
					{t("bio")}
					<textarea
						value={bio}
						onChange={(e) => setBio(e.target.value)}
						placeholder={t("bioPlaceholder")}
						rows={2}
						className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
					/>
				</label>
				<div className="space-y-2">
					{platforms.map((platform, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: rows have no id; order only changes by removal
						<div key={index} className="flex items-end gap-2">
							<label className="block flex-1 text-11px text-text-secondary">
								{t("platformName")}
								<input
									value={platform.name}
									onChange={(e) => setPlatformAt(index, { name: e.target.value })}
									placeholder={t("platformNamePlaceholder")}
									className="mt-1 w-full text-1 text-text-primary px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
								/>
							</label>
							<label className="block flex-1 text-11px text-text-secondary">
								{t("platformUrl")}
								<input
									type="url"
									value={platform.url}
									onChange={(e) => setPlatformAt(index, { url: e.target.value })}
									placeholder="https://"
									className="mt-1 w-full text-1 text-text-primary px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
								/>
							</label>
							{platforms.length > 1 || platform.name || platform.url ? (
								<button
									type="button"
									onClick={() =>
										setPlatforms((rows) =>
											rows.length > 1 ? rows.filter((_, i) => i !== index) : [{ name: "", url: "" }],
										)
									}
									aria-label={t("removePlatform")}
									className="text-11px px-2 py-1.5 rounded-lg border border-border"
								>
									×
								</button>
							) : null}
						</div>
					))}
					<button
						type="button"
						onClick={() => setPlatforms((rows) => [...rows, { name: "", url: "" }])}
						className="text-11px px-2 py-1 rounded-lg border border-border"
					>
						{t("addPlatform")}
					</button>
				</div>
				{/* biome-ignore lint/a11y/noLabelWithoutControl: the label wraps VoiceSelect, which renders a native <select>, so it names it implicitly; VoiceSelect takes no id for htmlFor */}
				<label className="block text-11px text-text-secondary">
					{t("voice")}
					<div className="mt-1">
						<VoiceSelect
							value={voiceId}
							onChange={setVoiceId}
							noneLabel={t("voiceNone")}
							className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary"
						/>
					</div>
				</label>
				<div>
					<p className="text-11px text-text-secondary mb-1">{t("voiceSamples")}</p>
					<div className="flex flex-wrap gap-1 mb-1">
						{sampleUrls.map((url, i) => (
							<span
								key={url}
								className="inline-flex items-center gap-1 text-10px px-1.5 py-0.5 rounded border border-border"
							>
								<span className="max-w-[8rem] truncate">{t("sample", { n: i + 1 })}</span>
								<button
									type="button"
									title={t("remove")}
									onClick={() => setSampleUrls((prev) => prev.filter((u) => u !== url))}
								>
									<X size={10} />
								</button>
							</span>
						))}
					</div>
					<LibraryFileAttachButtons
						title={t("chooseSamples")}
						accept={["audio", "video"]}
						multiple
						localAccept="audio/*,video/*"
						embedded
						sourceFiles={sourceFiles}
						pickedUrls={sampleUrls}
						onRemove={(url) => setSampleUrls((prev) => prev.filter((u) => u !== url))}
						onLibrary={(files) => addLibrary(files, "audio")}
						onLocal={(files) => void addFiles(files, "audio")}
					/>
				</div>
				<div className="rounded-lg border border-border p-2 space-y-2">
					<p className="text-11px font-medium text-text-primary">{t("meshTitle")}</p>
					<p className="text-10px text-text-muted">
						{t("meshHelp")}
					</p>
					{stills.length === 0 ? (
						<p className="text-10px text-text-muted">{t("addPhotoFirst")}</p>
					) : (
						<div className="space-y-1">
							<p className="text-10px text-text-muted">{t("photosFor3d")}</p>
							<div className="flex flex-wrap items-center gap-1">
								{bench.map((img) => {
									const count = meshes.filter((mesh) => sourceOfMesh(mesh) === img.url).length;
									const on = img.url === meshSourceUrl;
									return (
										<button
											key={img.url}
											type="button"
											title={img.name || t("useThisPhoto")}
											onClick={() => {
												setMeshSourceUrl(img.url);
												const first = meshes.find((mesh) => sourceOfMesh(mesh) === img.url);
												setPreviewUrl(first?.url ?? "");
											}}
											className={`relative w-10 h-10 rounded overflow-hidden border ${
												on ? "border-primary ring-2 ring-primary" : "border-border"
											}`}
										>
											<img src={img.url} alt="" className="w-full h-full object-cover" />
											{count > 0 ? (
												<span className="absolute bottom-0 right-0 text-8px bg-black/70 text-white px-0.5">
													{count}
												</span>
											) : null}
										</button>
									);
								})}
								{unusedStills.length > 0 ? (
									<button
										type="button"
										onClick={() => setMeshPickerOpen((open) => !open)}
										className="text-10px px-2 py-1 rounded-lg border border-dashed border-border text-text-primary"
									>
										{t("addAPhoto")}
									</button>
								) : null}
							</div>
							{meshPickerOpen && unusedStills.length > 0 ? (
								<div className="space-y-1">
									<p className="text-10px text-text-muted">{t("avatarPhotos")}</p>
									<div className="flex flex-wrap gap-1">
										{unusedStills.map((img) => (
											<button
												key={img.url}
												type="button"
												title={img.name || t("addThisPhoto")}
												onClick={() => {
													setAddedMeshSources((prev) =>
														prev.includes(img.url) ? prev : [...prev, img.url],
													);
													setMeshSourceUrl(img.url);
													setMeshPickerOpen(false);
												}}
												className="w-10 h-10 rounded overflow-hidden border border-border"
											>
												<img src={img.url} alt="" className="w-full h-full object-cover" />
											</button>
										))}
									</div>
								</div>
							) : null}
						</div>
					)}
					{selectedSource ? (
						<div className="flex items-start gap-2">
							<img
								src={selectedSource.url}
								alt=""
								className="w-16 h-16 rounded object-cover border border-border shrink-0"
							/>
							<div className="min-w-0 flex-1 space-y-1">
								<p className="text-10px text-text-muted truncate">
									{selectedSource.name || t("sourcePhoto")}
									{selectedMeshes.length > 0
										? t("modelCount", { count: selectedMeshes.length })
										: t("noModelYet")}
								</p>
								{selectedMeshes.length > 0 ? (
									<div className="flex flex-wrap gap-1">
										{selectedMeshes.map((mesh, index) => (
											<button
												key={mesh.url}
												type="button"
												onClick={() => setPreviewUrl(mesh.url)}
												className={`text-10px px-1.5 py-0.5 rounded border ${
													previewUrl === mesh.url
														? "border-primary text-text-primary"
														: "border-border text-text-secondary"
												}`}
											>
												{mesh.name || t("modelN", { n: index + 1 })}
												{previewUrl === mesh.url ? t("showing") : ""}
											</button>
										))}
									</div>
								) : (
									<p className="text-10px text-text-muted">
										{t("generateHint")}
									</p>
								)}
							</div>
						</div>
					) : null}
					{unlinkedMeshes.length > 0 ? (
						<div className="space-y-1">
							<p className="text-10px text-text-muted">{t("unlinkedModels")}</p>
							<div className="flex flex-wrap gap-1">
								{unlinkedMeshes.map((mesh, index) => (
									<button
										key={mesh.url}
										type="button"
										onClick={() => setPreviewUrl(mesh.url)}
										className={`text-10px px-1.5 py-0.5 rounded border ${
											previewUrl === mesh.url
												? "border-primary text-text-primary"
												: "border-border text-text-secondary"
										}`}
									>
										{mesh.name || t("modelN", { n: index + 1 })}
										{previewUrl === mesh.url ? t("showing") : ""}
									</button>
								))}
							</div>
						</div>
					) : null}
					{previewUrl && isAvatarMeshRef({ url: previewUrl }) ? (
						<ObjectGlbPreview
							modelUrl={previewUrl}
							onCapture={() => {
								/* preview only */
							}}
						/>
					) : null}
					<button
						type="button"
						disabled={meshBusy || !name.trim() || !selectedSource}
						onClick={() =>
							selectedSource
								? void startCharacterMesh(selectedSource.url, selectedSource.name)
								: undefined
						}
						className="w-full inline-flex items-center justify-center gap-1.5 text-11px px-2 py-2 rounded-lg border border-dashed border-border text-text-primary disabled:opacity-50"
					>
						{meshBusy ? <Loader2 size={12} className="animate-spin" /> : null}
						{meshBusy
							? t("making")
							: selectedMeshes.length > 0
								? t("makeAnother")
								: t("make")}
					</button>
					{meshProgress.job?.done ? (
						<p className="text-10px text-text-muted">{t("meshSaved")}</p>
					) : meshProgress.job?.failed ? null : meshBusy || meshJobId ? (
						<div className="space-y-1">
							<div className="h-1.5 rounded-full bg-background-secondary overflow-hidden">
								<div
									className="h-full bg-primary transition-[width] duration-500"
									style={{ width: `${Math.max(meshProgress.percent, 4)}%` }}
								/>
							</div>
							<p className="text-10px text-text-muted">
								{meshProgress.job
									? t("meshProgress", { caption: meshProgress.caption })
									: t("meshQueued")}
							</p>
						</div>
					) : null}
				</div>
				{thisAvatarId ? <AppearsInSourcesList avatarId={thisAvatarId} /> : null}
				{thisAvatarId ? <AvatarFootagePanel avatarId={thisAvatarId} avatarName={name.trim()} /> : null}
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
