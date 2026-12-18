"use client";

import { useTranslations } from "use-intl";
import { useRouter } from "@/src/web/navigation";
import { type FormEvent, useId, useRef, useState } from "react";
import { StorageFullUploadError, uploadToAppStorage } from "@/lib/storage/app-upload";
import { formatBytes, type PostMediaFolder, resolvePostMediaFolder } from "@/lib/storage/post-media";
import type { RecentUpload, RecentUploadGroup } from "@/lib/storage/recent-uploads";

interface UploadsClientProps {
	folders: RecentUploadGroup[];
}

interface UploadStatus {
	kind: "idle" | "working" | "success" | "error";
	message?: string;
	filename?: string;
}

export function UploadsClient({ folders }: UploadsClientProps) {
	return (
		<div className="flex flex-col gap-8">
			<UploadForm />
			<StoredFiles folders={folders} />
		</div>
	);
}

function UploadForm() {
	const t = useTranslations("workspace.uploads");
	const router = useRouter();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [selectedFile, setSelectedFile] = useState<File | null>(null);
	const [status, setStatus] = useState<UploadStatus>({ kind: "idle" });
	const formId = useId();
	const detectedFolder: PostMediaFolder | null = selectedFile ? resolvePostMediaFolder(selectedFile.type || null) : null;

	const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		setSelectedFile(e.target.files?.[0] ?? null);
		setStatus({ kind: "idle" });
	};

	// The file goes to My Files the way the editor's uploads do: HighLevel, or
	// a folder of the person's own (lib/storage/app-upload.ts). A full account
	// is answered 413, which opens the upgrade offer by itself.
	const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		const file = fileInputRef.current?.files?.[0];
		if (!file) {
			setStatus({ kind: "error", message: t("chooseFileFirst") });
			return;
		}
		setStatus({ kind: "working", filename: file.name, message: t("uploadingToMyFiles") });
		try {
			const done = await uploadToAppStorage({ blob: file, filename: file.name, contentType: file.type || undefined, kind: "asset" });
			setStatus({ kind: "success", filename: file.name, message: done.notice ?? t("uploadedToMyFiles") });
		} catch (err) {
			setStatus({
				kind: "error",
				filename: file.name,
				message: err instanceof StorageFullUploadError || err instanceof Error ? err.message : t("networkError"),
			});
			return;
		}
		setSelectedFile(null);
		if (fileInputRef.current) fileInputRef.current.value = "";
		router.refresh();
	};

	const pending = status.kind === "working";

	return (
		<section data-tour="upload-form" className="border border-gray-a4 rounded-lg p-4 bg-gray-a2 flex flex-col gap-4">
			<div>
				<h3 className="text-5 font-semibold text-gray-12">{t("uploadTitle")}</h3>
				<p className="text-2 text-gray-11 mt-1">{t("uploadIntro")}</p>
			</div>

			<form id={formId} onSubmit={onSubmit} className="flex flex-col gap-3">
				<label className="text-2 text-gray-11 flex flex-col gap-1">
					<span>{t("file")}</span>
					<input
						ref={fileInputRef}
						type="file"
						onChange={onFileChange}
						required
						className="text-3 text-gray-12 file:mr-3 file:px-3 file:py-1.5 file:rounded-md file:border-0 file:bg-gray-a4 file:text-gray-12 hover:file:bg-gray-a5"
					/>
					{selectedFile ? (
						<span className="text-2 text-gray-11">
							{formatBytes(selectedFile.size)} · {selectedFile.type || t("unknownType")}
							{detectedFolder ? ` · ${t(`folders.${detectedFolder}`)}` : ""}
						</span>
					) : null}
				</label>

				<div className="flex items-center gap-3">
					<button
						type="submit"
						disabled={pending}
						className="text-3 px-4 py-2 rounded-md bg-gray-12 text-gray-1 hover:opacity-90 disabled:opacity-50 self-start"
					>
						{pending ? t("uploading") : t("upload")}
					</button>
					{status.kind !== "idle" ? (
						<p
							role={status.kind === "error" ? "alert" : "status"}
							className={`text-2 ${
								status.kind === "error" ? "text-red-11" : status.kind === "success" ? "text-green-11" : "text-gray-11"
							}`}
						>
							{status.filename ? <span className="font-mono mr-1">{status.filename}</span> : null}
							{status.message}
						</p>
					) : null}
				</div>
			</form>
		</section>
	);
}

function StoredFiles({ folders }: { folders: RecentUploadGroup[] }) {
	const t = useTranslations("workspace.uploads");
	if (folders.length === 0) {
		return <p className="text-3 text-gray-11 border border-gray-a4 rounded-lg p-6 bg-gray-a2">{t("noFiles")}</p>;
	}
	return (
		<section data-tour="project-files" className="flex flex-col gap-4">
			<div>
				<h3 className="text-5 font-semibold text-gray-12">{t("filesTitle")}</h3>
				<p className="text-2 text-gray-11 mt-1">{t("filesIntro")}</p>
			</div>
			<div className="border border-gray-a4 rounded-lg bg-gray-a2 flex flex-col gap-3 p-4">
				{folders.map((f) => (
					<FolderBlock key={f.folder} folder={f.folder} files={f.files} />
				))}
			</div>
		</section>
	);
}

function FolderBlock({ folder, files }: { folder: PostMediaFolder; files: RecentUpload[] }) {
	const t = useTranslations("workspace.uploads");
	return (
		<div className="flex flex-col gap-2">
			<div className="text-3 font-medium text-gray-12 flex items-center gap-2">
				<FolderIcon />
				<span>{t(`folders.${folder}`)}</span>
				<span className="text-2 text-gray-11">({files.length})</span>
			</div>
			<ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
				{files.map((f) => (
					<FileTile key={f.id} file={f} />
				))}
			</ul>
		</div>
	);
}

function FileTile({ file }: { file: RecentUpload }) {
	const t = useTranslations("workspace.uploads");
	const isImage = file.contentType?.startsWith("image/");
	const isVideo = file.contentType?.startsWith("video/");
	return (
		<li className="border border-gray-a4 rounded-md bg-gray-a1 p-2 flex flex-col gap-2">
			{file.url && isImage ? (
				<img src={file.url} alt={file.name} className="w-full h-32 object-cover rounded-sm bg-gray-a3" loading="lazy" />
			) : file.url && isVideo ? (
				<video src={file.url} className="w-full h-32 object-cover rounded-sm bg-gray-a3" controls preload="metadata" />
			) : (
				<div className="w-full h-32 rounded-sm bg-gray-a3 flex items-center justify-center text-2 text-gray-11">
					{file.contentType ?? t("fileFallback")}
				</div>
			)}
			<div className="flex flex-col gap-0.5 min-w-0">
				<span className="text-2 text-gray-12 font-mono truncate" title={file.name}>
					{file.name}
				</span>
				<span className="text-2 text-gray-11">
					{formatBytes(file.sizeBytes)}
					{file.own ? ` · ${t("inYourStorage")}` : ""}
				</span>
			</div>
			<div className="flex items-center gap-2">
				{file.url ? (
					<a
						href={file.url}
						target="_blank"
						rel="noopener noreferrer"
						className="text-2 px-2 py-1 rounded-md border border-gray-a4 text-gray-12 hover:bg-gray-a3"
					>
						{t("open")}
					</a>
				) : (
					<span className="text-2 text-gray-11">{t("noUrl")}</span>
				)}
			</div>
		</li>
	);
}

function FolderIcon() {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 20 20"
			fill="currentColor"
			className="size-4 text-gray-11"
			aria-hidden="true"
		>
			<path d="M3.75 4A1.75 1.75 0 0 0 2 5.75v8.5C2 15.216 2.784 16 3.75 16h12.5A1.75 1.75 0 0 0 18 14.25V7.75A1.75 1.75 0 0 0 16.25 6h-6.69l-1.2-1.6A1.75 1.75 0 0 0 6.96 4H3.75Z" />
		</svg>
	);
}
