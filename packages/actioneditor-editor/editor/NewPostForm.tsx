"use client";

/**
 * Publish → To review → New post: a video, an image (with optional text) or
 * a text-only post, made without the editor. It goes into this pipeline's
 * review queue like a rendered clip, so it is approved or rejected there and
 * then takes its slot in Auto post (lib/posting/post-kind.ts).
 */

import { Film, ImageIcon, Loader2, Plus, Type, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useRef, useState } from "react";
import { toTagList, writeCopy } from "@/lib/posting/copy";
import type { QueuePostKind } from "@/lib/posting/post-kind";
import { uploadToAppStorage } from "@/lib/storage/app-upload";

const KINDS: Array<{ kind: QueuePostKind; icon: typeof Film }> = [
	{ kind: "video", icon: Film },
	{ kind: "image", icon: ImageIcon },
	{ kind: "text", icon: Type },
];

export function NewPostForm({ pipelineId, onCreated }: { pipelineId: string; onCreated: () => void }) {
	const t = useTranslations("pipelinePublish.newPost");
	const [open, setOpen] = useState(false);
	const [kind, setKind] = useState<QueuePostKind>("image");
	const [mediaUrl, setMediaUrl] = useState("");
	const [mediaName, setMediaName] = useState("");
	const [title, setTitle] = useState("");
	const [caption, setCaption] = useState("");
	const [hashtags, setHashtags] = useState("");
	const [busy, setBusy] = useState<"upload" | "create" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);
	const fileRef = useRef<HTMLInputElement>(null);

	const reset = () => {
		setMediaUrl("");
		setMediaName("");
		setTitle("");
		setCaption("");
		setHashtags("");
		setError(null);
	};

	const pickFile = async (file: File | undefined) => {
		if (!file) return;
		setBusy("upload");
		setError(null);
		try {
			const up = await uploadToAppStorage({ blob: file, filename: file.name || "upload", contentType: file.type || undefined, kind: "asset" });
			if (!up.url) throw new Error(t("failed"));
			setMediaUrl(up.url);
			setMediaName(file.name);
		} catch (err) {
			setError(err instanceof Error ? err.message : t("failed"));
		} finally {
			setBusy(null);
			if (fileRef.current) fileRef.current.value = "";
		}
	};

	const create = async () => {
		const url = kind === "text" ? "" : mediaUrl.trim();
		if (kind !== "text" && !/^https:\/\//i.test(url)) {
			setError(t("needMedia"));
			return;
		}
		if (kind === "text" && !caption.trim()) {
			setError(t("needText"));
			return;
		}
		setBusy("create");
		setError(null);
		try {
			const socialMeta = writeCopy(
				{ post_kind: kind },
				{ general: { title: title.trim() || undefined, caption: caption.trim() || undefined, hashtags: toTagList(hashtags), by: "person" } },
			);
			const res = await fetch("/api/pipeline-queue", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					pipelineId,
					status: "reviewing",
					sourceVideoUrl: url,
					sourceVideoName: mediaName || null,
					// A video made elsewhere is already the finished post.
					...(kind === "video" ? { trimmedVideoUrl: url } : {}),
					clipTitle: title.trim() || caption.trim().split("\n")[0]?.slice(0, 100) || null,
					suggestedPlatform: "all",
					socialMeta,
				}),
			});
			const json = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) throw new Error(json.error || t("failed"));
			reset();
			setOpen(false);
			setDone(true);
			setTimeout(() => setDone(false), 3000);
			onCreated();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("failed"));
		} finally {
			setBusy(null);
		}
	};

	if (!open) {
		return (
			<div className="px-3 pt-2 shrink-0 flex items-center gap-2">
				<button
					type="button"
					onClick={() => setOpen(true)}
					className="flex items-center gap-1.5 text-1 font-medium px-2 py-1 rounded-md bg-background-tertiary hover:bg-background-tertiary/70 text-text-primary"
				>
					<Plus size={12} />
					{t("button")}
				</button>
				{done ? <span className="text-1 text-text-muted" role="status">{t("created")}</span> : null}
			</div>
		);
	}

	const field = "w-full rounded-md border border-border bg-background-tertiary px-2 py-1.5 text-1 text-text-primary";
	return (
		<div className="mx-3 mt-2 shrink-0 rounded-lg border border-border p-2.5 flex flex-col gap-2">
			<div className="flex items-center justify-between">
				<span className="text-1 font-semibold text-text-primary">{t("title")}</span>
				<button type="button" onClick={() => setOpen(false)} aria-label={t("cancel")} className="text-text-muted hover:text-text-primary">
					<X size={14} />
				</button>
			</div>
			<div role="radiogroup" aria-label={t("kind")} className="flex gap-1">
				{KINDS.map(({ kind: k, icon: Icon }) => (
					<button
						key={k}
						type="button"
						role="radio"
						aria-checked={kind === k}
						onClick={() => {
							setKind(k);
							setError(null);
						}}
						className={`flex-1 flex items-center justify-center gap-1 text-1 py-1 rounded-md ${
							kind === k ? "bg-primary/15 text-primary ring-1 ring-primary/40" : "bg-background-tertiary text-text-secondary"
						}`}
					>
						<Icon size={12} />
						{t(`kind_${k}`)}
					</button>
				))}
			</div>
			{kind !== "text" ? (
				<div className="flex flex-col gap-1">
					<span className="text-1 text-text-secondary">{kind === "video" ? t("mediaVideo") : t("mediaImage")}</span>
					<div className="flex gap-1.5">
						<button
							type="button"
							disabled={busy !== null}
							onClick={() => fileRef.current?.click()}
							className="shrink-0 text-1 px-2 py-1 rounded-md bg-background-tertiary hover:bg-background-tertiary/70 disabled:opacity-60 flex items-center gap-1"
						>
							{busy === "upload" ? <Loader2 size={12} className="animate-spin" /> : null}
							{busy === "upload" ? t("uploading") : t("upload")}
						</button>
						<input
							type="url"
							value={mediaUrl}
							onChange={(e) => {
								setMediaUrl(e.target.value);
								setMediaName("");
							}}
							placeholder={t("urlPlaceholder")}
							aria-label={t("urlLabel")}
							className={field}
						/>
					</div>
					<input
						ref={fileRef}
						type="file"
						accept={kind === "video" ? "video/*" : "image/*"}
						className="hidden"
						onChange={(e) => void pickFile(e.target.files?.[0])}
					/>
					{mediaUrl && kind === "image" && /^https:\/\//i.test(mediaUrl) ? (
						// biome-ignore lint/performance/noImgElement: a user's own image, any host
						<img src={mediaUrl} alt="" className="max-h-32 w-auto self-start rounded-md" />
					) : null}
				</div>
			) : null}
			<label className="flex flex-col gap-1">
				<span className="text-1 text-text-secondary">{t("postTitle")}</span>
				<input value={title} onChange={(e) => setTitle(e.target.value)} className={field} />
			</label>
			<label className="flex flex-col gap-1">
				<span className="text-1 text-text-secondary">{kind === "text" ? t("captionRequired") : t("caption")}</span>
				<textarea value={caption} onChange={(e) => setCaption(e.target.value)} rows={3} placeholder={t("captionPlaceholder")} className={field} />
			</label>
			<label className="flex flex-col gap-1">
				<span className="text-1 text-text-secondary">{t("hashtags")}</span>
				<input value={hashtags} onChange={(e) => setHashtags(e.target.value)} placeholder={t("hashtagsPlaceholder")} className={field} />
			</label>
			<p className="text-1 text-text-muted">{t("hint")}</p>
			{error ? (
				<p role="alert" className="text-1 text-red-11">
					{error}
				</p>
			) : null}
			<button
				type="button"
				disabled={busy !== null}
				onClick={() => void create()}
				className="self-start flex items-center gap-1.5 text-1 font-medium px-3 py-1.5 rounded-md bg-primary text-white disabled:opacity-60"
			>
				{busy === "create" ? <Loader2 size={12} className="animate-spin" /> : null}
				{busy === "create" ? t("creating") : t("create")}
			</button>
		</div>
	);
}
