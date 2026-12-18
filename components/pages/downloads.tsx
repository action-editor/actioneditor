"use client";

/**
 * A downloads block (lib/pages/blocks/downloads.ts): each picture with its
 * link, and "Download all", which makes the zip in the browser, so the server
 * never holds the files. Files on this site are read as they are, those on
 * other sites through /api/pages/files. A file that can't be read is left out
 * of the zip and the visitor is told how many were.
 */

import { useState } from "react";
import { useTranslations } from "use-intl";
import { type DownloadFile, downloadHref, onAnotherSite, safeFilename, withType } from "@/lib/pages/downloads";

export function Downloads({
	title,
	sub,
	files,
	zipName,
	pagePath,
}: {
	title: string;
	sub: string;
	files: DownloadFile[];
	/** The zip's name without .zip; null: no "Download all" button. */
	zipName: string | null;
	/** Missing in the editor's preview: the links are shown and lead nowhere. */
	pagePath?: string;
}) {
	const t = useTranslations("publicPages.downloads");
	const [done, setDone] = useState<number | null>(null);
	const [problem, setProblem] = useState("");
	const busy = done !== null;

	async function downloadAll() {
		if (!pagePath || busy) return;
		setProblem("");
		setDone(0);
		try {
			const { default: JSZip } = await import("jszip");
			const zip = new JSZip();
			let missing = 0;
			for (const [index, file] of files.entries()) {
				try {
					const resp = await fetch(downloadHref(pagePath, file.address), { credentials: "same-origin" });
					if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
					const blob = await resp.blob();
					// Pictures and PDFs are compressed already: packing them again only takes time.
					zip.file(withType(file.filename, blob.type), blob, { compression: "STORE" });
				} catch {
					missing++;
				}
				setDone(index + 1);
			}
			if (missing === files.length) {
				setProblem(t("failed"));
				return;
			}
			const url = URL.createObjectURL(await zip.generateAsync({ type: "blob" }));
			const link = document.createElement("a");
			link.href = url;
			link.download = `${safeFilename(zipName ?? "") || "downloads"}.zip`;
			document.body.append(link);
			link.click();
			link.remove();
			// The download reads the address after the click returns.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
			if (missing) setProblem(t("missing", { count: missing }));
		} catch {
			setProblem(t("failed"));
		} finally {
			setDone(null);
		}
	}

	return (
		<div className="ael-sec">
			{title ? <h2>{title}</h2> : null}
			{sub ? <p className="ael-sub">{sub}</p> : null}
			<ul className="ael-files">
				{files.map((file) => (
					<li className="ael-file" key={file.filename}>
						{file.src ? (
							// biome-ignore lint/performance/noImgElement: any address the owner gives, at its own size
							<img src={file.src} alt={file.alt} loading="lazy" decoding="async" />
						) : null}
						<div className="ael-file-row">
							<span>{file.name}</span>
							<a
								href={pagePath ? downloadHref(pagePath, file.address) : undefined}
								// The server names files from other sites itself.
								download={onAnotherSite(file.address) ? true : file.filename}
								aria-label={t("oneNamed", { name: file.name })}
							>
								{t("one")}
							</a>
						</div>
					</li>
				))}
			</ul>
			{zipName !== null && files.length > 1 ? (
				<div className="ael-files-all">
					<button type="button" className="ael-btn ael-btn-primary ael-btn-lg" disabled={busy} onClick={() => void downloadAll()}>
						{busy ? t("preparing", { done, total: files.length }) : t("all")}
					</button>
				</div>
			) : null}
			<output className="ael-files-note">{problem}</output>
		</div>
	);
}
