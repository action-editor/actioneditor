"use client";

import { useSearchParams } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { documentFormatOf } from "@/lib/doc-parse/check-document";
import { type DirectUploadAddress, sendDirectUpload, sendHighLevelUpload } from "@/lib/storage/direct-upload";
import { type ChunkedUpload, uploadFileChunked } from "@/lib/upload/chunked";
import { sendReleaseBeacon, uploadLinkSessionId } from "@/lib/upload/link-session";

/**
 * Client for the hosted upload link page.
 *
 * The flow per file is: reserve budget → send the bytes straight to storage →
 * report the outcome. Bytes never pass through a Vercel function, so the link's
 * caps are enforced at reserve time (see lib/upload/link-ledger.ts) rather than
 * by measuring what arrived. A failed upload reports `ok: false` so its
 * reservation is refunded.
 *
 * One browser owns a link: the id below is kept per link in this browser's
 * storage (lib/upload/link-session.ts) and the server binds the link to the
 * first id that starts an upload, which is what stops a URL pasted into a shared
 * chat from being used by several people. A reload or a reopened tab in the same
 * browser reads the same id back and carries on.
 */

interface LinkStatus {
	filesUsed: number;
	filesRemaining: number;
	bytesUsed: number;
	bytesRemaining: number;
	maxFiles: number;
	maxTotalBytes: number;
	revoked: boolean;
	expiresAt: string;
	pipelineId: string | null;
	projectId: string | null;
}

type FileState = "queued" | "uploading" | "done" | "error";

interface QueuedFile {
	file: File;
	state: FileState;
	progress: number;
	message?: string;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * One file or part into the link owner's My Files (HighLevel through our
 * relay, else a folder of their own): the server hands an address good for
 * this one upload, the bytes go there, then the server records what landed,
 * taking the relay's signed receipt (HighLevel) or confirming the address
 * (a folder of their own). Never a credential, never this site's Supabase.
 */
async function uploadPartToAccount(
	token: string,
	sessionId: string,
	part: File,
	failedText: (status: number) => string,
): Promise<{ fileId: string; url?: string }> {
	const about = {
		token,
		sessionId,
		storage: "account",
		filename: part.name,
		contentType: part.type || "application/octet-stream",
		sizeBytes: part.size,
	};
	const ask = async (extra: Record<string, unknown>) => {
		const res = await fetch("/api/upload-link/part-target", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...about, ...extra }),
		});
		const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
		if (!res.ok) throw new Error(json.error || failedText(res.status));
		return json;
	};
	const target = (await ask({})) as Partial<DirectUploadAddress> & { target?: string; upload_url?: string; upload_ref?: string };
	if (!target.upload_url) throw new Error(failedText(502));
	if (target.target === "ghl") {
		const sent = await sendHighLevelUpload({ upload_url: target.upload_url }, part, {
			name: part.name,
			contentType: part.type || "application/octet-stream",
		});
		const json = (await sent.json().catch(() => ({}))) as { receipt?: string; error?: string };
		if (!sent.ok || !json.receipt) throw new Error(json.error || failedText(sent.status));
		const done = (await ask({ receipt: json.receipt })) as { fileId?: string; url?: string };
		if (!done.fileId) throw new Error(failedText(502));
		return { fileId: done.fileId, url: done.url };
	}
	if (!target.upload_method || !target.upload_ref) throw new Error(failedText(502));
	const sent = await sendDirectUpload(target as DirectUploadAddress, part, { name: part.name });
	if (!sent.ok) throw new Error(failedText(sent.status));
	const done = (await ask({ confirm: target.upload_ref })) as { fileId?: string; url?: string };
	if (!done.fileId) throw new Error(failedText(502));
	return { fileId: done.fileId, url: done.url };
}

/**
 * One file or part into the folder the link's owner chose for their uploads
 * (their own Dropbox, Google Drive or S3): the server hands an address,
 * the bytes go straight there, then the server confirms what landed.
 */
async function uploadPartToOwnStorage(
	token: string,
	sessionId: string,
	part: File,
	failedText: (status: number) => string,
): Promise<{ fileId: string; url?: string }> {
	const about = {
		token,
		sessionId,
		storage: "own",
		filename: part.name,
		contentType: part.type || "application/octet-stream",
		sizeBytes: part.size,
	};
	const ask = async (extra: Record<string, unknown>) => {
		const res = await fetch("/api/upload-link/part-target", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...about, ...extra }),
		});
		const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
		if (!res.ok) throw new Error(json.error || failedText(res.status));
		return json;
	};
	const target = (await ask({})) as Partial<DirectUploadAddress> & { upload_ref?: string };
	if (!target.upload_url || !target.upload_method || !target.upload_ref) throw new Error(failedText(502));
	const sent = await sendDirectUpload(target as DirectUploadAddress, part, { name: part.name });
	if (!sent.ok) throw new Error(failedText(sent.status));
	const done = (await ask({ confirm: target.upload_ref })) as { fileId?: string; url?: string };
	if (!done.fileId) throw new Error(failedText(502));
	return { fileId: done.fileId, url: done.url };
}

function mediaTypeOf(file: File): "video" | "audio" | "image" | "document" {
	if (file.type.startsWith("audio/")) return "audio";
	if (file.type.startsWith("image/")) return "image";
	if (documentFormatOf(file.name, file.type)) return "document";
	return "video";
}

export function UploadClient() {
	const t = useTranslations("publicPages.upload");
	const params = useSearchParams();
	const token = params.get("ut") ?? "";
	const sessionIdRef = useRef<string>("");
	if (!sessionIdRef.current) {
		let storage: Storage | null = null;
		try {
			storage = typeof window !== "undefined" ? window.localStorage : null;
		} catch {
			storage = null;
		}
		sessionIdRef.current = uploadLinkSessionId(token, storage);
	}

	const [status, setStatus] = useState<LinkStatus | null>(null);
	const [linkError, setLinkError] = useState<string | null>(null);
	const [files, setFiles] = useState<QueuedFile[]>([]);
	const [busy, setBusy] = useState(false);
	/** The reservation of the file uploading now, until its bytes have landed. */
	const inFlightRef = useRef<{ bytes: number } | null>(null);

	// Closing the tab mid-upload: hand the cut-off file's reservation back, so
	// the reopened link still has room for it.
	useEffect(() => {
		const onHide = () => {
			const held = inFlightRef.current;
			if (!held) return;
			inFlightRef.current = null;
			sendReleaseBeacon(navigator, {
				token,
				sessionId: sessionIdRef.current,
				bytes: held.bytes,
			});
		};
		window.addEventListener("pagehide", onHide);
		return () => window.removeEventListener("pagehide", onHide);
	}, [token]);

	// And ask first: a closed tab stops the upload.
	useEffect(() => {
		if (!busy) return;
		const warn = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [busy]);

	const refreshStatus = useCallback(async () => {
		if (!token) {
			setLinkError(t("missingToken"));
			return;
		}
		try {
			const res = await fetch(
				`/api/upload-link/reserve?token=${encodeURIComponent(token)}`,
			);
			if (!res.ok) {
				setLinkError(t("invalidLink"));
				return;
			}
			const data = (await res.json()) as LinkStatus;
			setStatus(data);
			setLinkError(
				data.revoked ? t("turnedOff") : null,
			);
		} catch {
			setLinkError(t("unreachable"));
		}
	}, [token, t]);

	useEffect(() => {
		void refreshStatus();
	}, [refreshStatus]);

	const updateFile = useCallback(
		(index: number, patch: Partial<QueuedFile>) => {
			setFiles((prev) =>
				prev.map((f, i) => (i === index ? { ...f, ...patch } : f)),
			);
		},
		[],
	);

	/** The shared uploader reports progress in English; show it in the page's language. */
	const progressText = useCallback(
		(message: string): string => {
			const part = /^Uploading part (\d+)\/(\d+)…$/.exec(message);
			if (part) return t("uploadingPart", { part: part[1], total: part[2] });
			if (message === "Registering source manifest…") return t("registeringManifest");
			return message;
		},
		[t],
	);

	/** Reserve → direct POST → report. Returns true when the file landed. */
	const uploadOne = useCallback(
		async (index: number, file: File): Promise<boolean> => {
			updateFile(index, {
				state: "uploading",
				progress: 5,
				message: undefined,
			});

			const reserveRes = await fetch("/api/upload-link/reserve", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					token,
					sessionId: sessionIdRef.current,
					bytes: file.size,
					newFile: true,
				}),
			});
			const reserve = (await reserveRes.json().catch(() => ({}))) as {
				ok?: boolean;
				message?: string;
				error?: string;
				target?: {
					/**
					 * "account": each part goes to the owner's My Files.
					 * "own": the link's owner chose a folder in their own storage for uploads.
					 */
					storage?: "account" | "own";
				};
			};
			if (!reserveRes.ok || !reserve.ok || !reserve.target) {
				updateFile(index, {
					state: "error",
					message:
						reserve.message ??
						reserve.error ??
						t("notAuthorized"),
				});
				return false;
			}

			updateFile(index, { progress: 15 });
			const target = reserve.target;
			inFlightRef.current = { bytes: file.size };

			let stored: ChunkedUpload | null = null;
			try {
				// Splitting is the shared uploader's decision, not this page's: a file
				// past the provider's single-file cap goes up as overlapping parts and
				// the manifest below is what makes them read as one source. The budget
				// was reserved once for the whole file, so the parts cost no extra.
				stored = await uploadFileChunked({
					file,
					onProgress: (message) =>
						updateFile(index, { message: progressText(message) }),
					upload: async (part, partIndex, total) => {
						// The reserve answers only these two (never a HighLevel token).
						if (target.storage !== "account" && target.storage !== "own") {
							throw new Error(t("uploadFailed"));
						}
						const send = target.storage === "own" ? uploadPartToOwnStorage : uploadPartToAccount;
						const stored = await send(
							token,
							sessionIdRef.current,
							part,
							(status) => t("uploadFailedStatus", { status }),
						);
						updateFile(index, {
							progress: 15 + Math.round(((partIndex + 1) / total) * 70),
						});
						return stored;
					},
				});
			} catch (err) {
				// Give the reservation back — nothing landed.
				inFlightRef.current = null;
				await fetch("/api/upload-link/complete", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						token,
						sessionId: sessionIdRef.current,
						ok: false,
						bytes: file.size,
						newFile: true,
					}),
				}).catch(() => {});
				updateFile(index, {
					state: "error",
					message: err instanceof Error ? err.message : t("uploadFailed"),
				});
				return false;
			}

			updateFile(index, { progress: 85 });
			// The bytes are stored, so the reservation is spent: closing the tab
			// from here on must not refund it.
			inFlightRef.current = null;

			const completeRes = await fetch("/api/upload-link/complete", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					token,
					sessionId: sessionIdRef.current,
					ok: true,
					bytes: file.size,
					newFile: true,
					fileId: stored.fileId,
					storage: target.storage,
					url: stored.url ?? "",
					name: file.name,
					contentType: file.type || null,
					mediaType: mediaTypeOf(file),
					// Only set for a split upload; the server registers the manifest so
					// readers can resolve a time window to the part that holds it.
					parts: stored.parts,
					totalDurationSec: stored.totalDurationSec,
				}),
			});
			const complete = (await completeRes.json().catch(() => ({}))) as {
				attached?: string[];
				message?: string;
			};
			if (completeRes.status === 403) {
				updateFile(index, {
					state: "error",
					message: complete.message ?? t("otherBrowser"),
				});
				return false;
			}
			// The file is in the library even when the URL was missing from the
			// upload response, so only the attach step can be partial here.
			const attached = complete.attached ?? [];
			updateFile(index, {
				state: "done",
				progress: 100,
				message: attached.includes("pipeline")
					? t("addedToPipeline")
					: t("savedToLibrary"),
			});
			return true;
		},
		[token, updateFile, t, progressText],
	);

	const startUpload = useCallback(async () => {
		setBusy(true);
		try {
			for (let i = 0; i < files.length; i++) {
				if (files[i].state === "done") continue;
				await uploadOne(i, files[i].file);
			}
		} finally {
			setBusy(false);
			void refreshStatus();
		}
	}, [files, uploadOne, refreshStatus]);

	const onPick = useCallback((picked: FileList | null) => {
		if (!picked) return;
		setFiles((prev) => [
			...prev,
			...Array.from(picked).map((file) => ({
				file,
				state: "queued" as FileState,
				progress: 0,
			})),
		]);
	}, []);

	const queuedBytes = files
		.filter((f) => f.state !== "done")
		.reduce((sum, f) => sum + f.file.size, 0);
	const overBudget =
		status != null &&
		(queuedBytes > status.bytesRemaining ||
			files.filter((f) => f.state !== "done").length > status.filesRemaining);

	return (
		<div className="dark min-h-screen bg-gray-1 text-gray-12">
			<div className="mx-auto max-w-2xl px-5 py-10 space-y-6">
				<header className="space-y-1">
					<h1 className="text-4 font-semibold">{t("title")}</h1>
					<p className="text-2 text-gray-10">
						{status?.pipelineId
							? t("introPipeline")
							: t("introLibrary")}
					</p>
				</header>

				{linkError && (
					<div className="rounded-lg border border-red-8/30 bg-red-9/10 p-3 text-2 text-red-11">
						{linkError}
					</div>
				)}

				{status && !linkError && (
					<div className="rounded-lg border border-gray-a5 bg-gray-a2 p-3 text-1 text-gray-11 space-y-1">
						<div>
							{t("remaining", {
								left: status.filesRemaining,
								max: status.maxFiles,
								bytesLeft: formatBytes(status.bytesRemaining),
								bytesMax: formatBytes(status.maxTotalBytes),
							})}
						</div>
						<div>
							{t("expires", {
								date: new Date(status.expiresAt).toLocaleString(undefined, {
									dateStyle: "medium",
									timeStyle: "short",
								}),
							})}
						</div>
					</div>
				)}

				<label
					className={`block cursor-pointer rounded-xl border border-dashed p-8 text-center transition-colors ${
						linkError
							? "border-gray-a5 text-gray-10"
							: "border-gray-a7 text-gray-11 hover:border-gray-a9 hover:text-gray-11"
					}`}
				>
					<input
						type="file"
						multiple
						className="hidden"
						disabled={Boolean(linkError) || busy}
						onChange={(e) => onPick(e.target.files)}
					/>
					<div className="text-2 font-medium">{t("chooseFiles")}</div>
					<div className="mt-1 text-1 text-gray-10">
						{t("chooseHint")}
					</div>
				</label>

				{files.length > 0 && (
					<ul className="space-y-2">
						{files.map((f, i) => (
							<li
								key={`${f.file.name}-${f.file.size}-${i}`}
								className="rounded-lg border border-gray-a5 bg-gray-a2 p-3"
							>
								<div className="flex items-baseline justify-between gap-3">
									<span className="truncate text-2">{f.file.name}</span>
									<span className="shrink-0 text-1 text-gray-10">
										{formatBytes(f.file.size)}
									</span>
								</div>
								{f.state === "uploading" && (
									<div className="mt-2 h-1 overflow-hidden rounded bg-gray-a3">
										<div
											className="h-full bg-gray-a8 transition-all"
											style={{ width: `${f.progress}%` }}
										/>
									</div>
								)}
								{f.message && (
									<p
										className={`mt-2 text-1 ${
											f.state === "error" ? "text-red-11" : "text-gray-10"
										}`}
									>
										{f.message}
									</p>
								)}
							</li>
						))}
					</ul>
				)}

				{overBudget && (
					<p className="text-1 text-amber-11">
						{t("overBudget")}
					</p>
				)}

				<button
					type="button"
					onClick={startUpload}
					disabled={
						busy ||
						Boolean(linkError) ||
						overBudget ||
						files.every((f) => f.state === "done") ||
						files.length === 0
					}
					className="w-full rounded-lg bg-gray-12 px-4 py-3 text-2 font-semibold text-black transition-colors hover:bg-gray-a9 disabled:bg-gray-a3 disabled:text-gray-10"
				>
					{busy ? t("uploading") : t("upload")}
				</button>

				<p className="text-11px leading-relaxed text-gray-10">
					{t("footnote")}
				</p>
			</div>
		</div>
	);
}
