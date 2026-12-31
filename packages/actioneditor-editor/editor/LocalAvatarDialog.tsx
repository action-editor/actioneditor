"use client";

/**
 * Add or edit an avatar kept in this browser (a guest's, and so the Claude
 * artifact's): a name, AI or real human, a bio, and its pictures and videos
 * from this computer in the Looks library, with its filters, hand-edited tags
 * and Inspect, which runs in this tab (look-inspect-client.ts) where its
 * models load. Hide duplicates, recolouring, voice, 3D and posting need our
 * server and stay in the account's editor (AvatarEditorDialog).
 */

import { PROJECT_HOME_HOST } from "@/lib/site/project-home";
import { X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useRef, useState } from "react";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import { localMediaIdOf } from "@/lib/editor/session";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { deleteMediaBlob, loadMediaBlob } from "../services/media-storage";
import type { AvatarPublic } from "../stores/avatars-store";
import { AvatarLooksLibrary, type LookClip } from "./AvatarLooksLibrary";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";

/** An object URL for a `local://` address, released after use; any other address as it is. */
async function loadableSrc(url: string): Promise<{ src: string; release?: () => void }> {
	const id = localMediaIdOf(url);
	if (!id) return { src: url };
	const blob = await loadMediaBlob(id);
	if (!blob) throw new Error("not in this browser");
	const src = URL.createObjectURL(blob);
	return { src, release: () => URL.revokeObjectURL(src) };
}

export function LocalAvatarDialog({
	avatar,
	onClose,
	onSaved,
}: {
	avatar: AvatarPublic | null;
	onClose: () => void;
	onSaved: () => void;
}) {
	const t = useTranslations("pipelineGenerate.avatars");
	const td = useTranslations("editorPanelsA.avatarEditorDialog");
	const [name, setName] = useState(avatar?.name ?? "");
	const [subjectKind, setSubjectKind] = useState<"ai" | "human">(avatar?.subjectKind ?? "human");
	const [bio, setBio] = useState(avatar?.bio ?? "");
	const [images, setImages] = useState<AvatarMediaRef[]>(avatar?.sourceImages ?? []);
	const [clips, setClips] = useState<LookClip[]>(
		avatar?.clips.map((c) => ({ id: c.id, url: c.url, name: c.name, look: c.look ?? null, posts: [] })) ?? [],
	);
	const [busy, setBusy] = useState(false);
	const [inspecting, setInspecting] = useState(false);
	const [caption, setCaption] = useState("");
	const [error, setError] = useState<string | null>(null);
	// Files added in this dialog: freed again when it is closed without saving.
	const added = useRef<string[]>([]);

	const addFiles = async (files: File[], to: "images" | "clips") => {
		if (!files.length) return;
		setBusy(true);
		setError(null);
		try {
			const { saveAvatarMedia } = await import("../services/local-avatars");
			for (const file of files) {
				const url = await saveAvatarMedia(file);
				added.current.push(url);
				const contentType = file.type || undefined;
				if (to === "images") setImages((prev) => [...prev, { url, name: file.name, contentType, origin: "upload" }]);
				// A new video's id is only this dialog's; saving gives it its own.
				else setClips((prev) => [...prev, { id: `new_${url}`, url, name: file.name, look: null, posts: [] }]);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : td("saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	const inspect = async (limit: 50 | 100) => {
		setInspecting(true);
		setError(null);
		// Only the Claude artifact cannot load the models at all, and says where Inspect works. A site, whoever runs it, has them itself.
		const noModels = isClaudeArtifact() ? t("inspectNeedsModels", { site: PROJECT_HOME_HOST.replace(/^www\./, "") }) : null;
		try {
			const { inspectLooks } = await import("./look-inspect-client");
			const result = await inspectLooks({
				images,
				clips,
				limit,
				onStep: (done, total) => setCaption(`${done}/${total} `),
				srcFor: loadableSrc,
			});
			setImages(result.images);
			setClips((prev) => prev.map((c) => (result.clipLooks.has(c.id) ? { ...c, look: { ...c.look, ...result.clipLooks.get(c.id) } } : c)));
			if (noModels && result.tried > 0 && result.failed === result.tried) setError(noModels);
			else if (result.failed > 0) setError(t("inspectSomeFailed", { count: result.failed }));
		} catch {
			setError(noModels ?? td("inspectFailed"));
		} finally {
			setCaption("");
			setInspecting(false);
		}
	};

	const cancel = () => {
		for (const url of added.current) {
			const id = localMediaIdOf(url);
			if (id) void deleteMediaBlob(id).catch(() => undefined);
		}
		onClose();
	};

	const save = async () => {
		if (!name.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const { saveLocalAvatar } = await import("../services/local-avatars");
			await saveLocalAvatar(
				{
					name,
					subjectKind,
					bio: bio.trim() || null,
					interests: avatar?.interests ?? null,
					images,
					clips: clips.map((c) => ({ url: c.url, name: c.name, look: c.look ?? null })),
				},
				avatar?.id,
			);
			// A file added here and removed again before saving is no avatar's.
			const kept = new Set([...images, ...clips].map((i) => i.url));
			for (const url of added.current) {
				const id = kept.has(url) ? null : localMediaIdOf(url);
				if (id) void deleteMediaBlob(id).catch(() => undefined);
			}
			onSaved();
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : td("saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<EditorModalPortal>
			<div className={EDITOR_MODAL_OVERLAY_CLASS}>
				<div
					role="dialog"
					aria-modal="true"
					aria-label={avatar ? td("editTitle") : td("addTitle")}
					className="relative z-10 w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl space-y-3"
				>
					<div className="flex items-start justify-between">
						<h3 className="text-2 font-semibold text-text-primary">{avatar ? td("editTitle") : td("addTitle")}</h3>
						<button type="button" onClick={cancel} className="p-1 text-text-muted" aria-label={t("cancel")}>
							<X size={16} />
						</button>
					</div>
					<label className="block text-11px text-text-secondary">
						{td("name")}
						<input
							value={name}
							onChange={(e) => setName(e.target.value)}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>
					<div className="flex gap-3 text-11px">
						<label className="flex items-center gap-1">
							<input type="radio" checked={subjectKind === "human"} onChange={() => setSubjectKind("human")} />
							{td("realHuman")}
						</label>
						<label className="flex items-center gap-1">
							<input type="radio" checked={subjectKind === "ai"} onChange={() => setSubjectKind("ai")} />
							{td("aiGenerated")}
						</label>
					</div>
					<label className="block text-11px text-text-secondary">
						{td("bio")}
						<textarea
							value={bio}
							onChange={(e) => setBio(e.target.value)}
							placeholder={td("bioPlaceholder")}
							rows={2}
							className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
					</label>

					<AvatarLooksLibrary
						images={images}
						onChange={setImages}
						canEdit
						avatarId={avatar?.id ?? "new"}
						inspectBusy={inspecting || busy}
						inspectCaption={caption}
						onInspect={(limit) => void inspect(limit)}
						sourceUrl=""
						clips={clips}
						onRemoveImage={(url) => setImages((prev) => prev.filter((i) => i.url !== url))}
						onRemoveClip={(id) => setClips((prev) => prev.filter((c) => c.id !== id))}
						onAddLocalImages={(files) => void addFiles(Array.from(files), "images")}
						onAddLocalVideo={(file) => void addFiles([file], "clips")}
					/>

					<p className="text-10px text-text-muted">{t("keptInBrowser")}</p>
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					<div className="flex justify-end gap-2">
						<button type="button" onClick={cancel} className="px-3 py-1.5 text-11px rounded-lg border border-border text-text-secondary">
							{t("cancel")}
						</button>
						<button
							type="button"
							disabled={busy || !name.trim()}
							onClick={() => void save()}
							className="px-3 py-1.5 text-11px rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
						>
							{busy ? t("saving") : td("save")}
						</button>
					</div>
				</div>
			</div>
		</EditorModalPortal>
	);
}
