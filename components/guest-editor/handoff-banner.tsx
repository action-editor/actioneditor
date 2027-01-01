"use client";

import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { isLocalTemplateId, localMediaIdOf } from "@/lib/editor/session";
import {
	readLocalTemplate,
	writeLocalTemplate,
	type LocalTemplateRow,
} from "@/packages/actioneditor-editor/services/local-projects";
import { loadMediaBlob } from "@/packages/actioneditor-editor/services/media-storage";

/** `/app?from=guest&project=<local id>`: the guest project to offer after sign-in. */
export function guestHandoffFromSearch(search: string): string | null {
	const params = new URLSearchParams(search);
	if (params.get("from") !== "guest") return null;
	const id = params.get("project");
	return isLocalTemplateId(id) ? id : null;
}

/** Every `local://` src in the edit, as blob ids. */
function localIdsInEdit(edit: Record<string, unknown>): string[] {
	const out = new Set<string>();
	const walk = (v: unknown) => {
		if (typeof v === "string") {
			const id = localMediaIdOf(v);
			if (id) out.add(id);
		} else if (Array.isArray(v)) {
			for (const x of v) walk(x);
		} else if (v && typeof v === "object") {
			for (const x of Object.values(v as Record<string, unknown>)) walk(x);
		}
	};
	walk(edit);
	return [...out];
}

/** The edit with each `local://<id>` src replaced by its uploaded URL. */
export function rewriteLocalSrcs(
	edit: Record<string, unknown>,
	urls: ReadonlyMap<string, string>,
): Record<string, unknown> {
	const text = JSON.stringify(edit).replace(/local:\/\/([A-Za-z0-9_-]+)/g, (m, id: string) =>
		urls.get(id) ? JSON.stringify(urls.get(id)).slice(1, -1) : m,
	);
	return JSON.parse(text) as Record<string, unknown>;
}

/**
 * After a guest signs up: "Your guest project is on this computer. Save it to
 * your account?" The media blobs go up through the host's upload path (the
 * 500 MB quota answers 413, which the upgrade listener turns into a prompt),
 * the edit is rewritten to the uploaded URLs, and the host makes a template
 * from it. "Not now" leaves everything where it is.
 */
export function GuestHandoffBanner({
	localTemplateId,
	uploadBlob,
	importAsNewTemplate,
}: {
	localTemplateId: string;
	uploadBlob: (blob: Blob, filename: string, contentType: string) => Promise<string>;
	importAsNewTemplate: (edit: Record<string, unknown>, name?: string) => Promise<void>;
}) {
	const t = useTranslations("guest.handoffBanner");
	const [row, setRow] = useState<LocalTemplateRow | null>(null);
	const [phase, setPhase] = useState<"idle" | "saving" | "done" | "dismissed">("idle");
	const [progress, setProgress] = useState("");
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void readLocalTemplate(localTemplateId).then((r) => {
			if (!cancelled && r && !r.savedToAccountId) setRow(r);
		});
		return () => {
			cancelled = true;
		};
	}, [localTemplateId]);

	if (!row || phase === "dismissed" || phase === "done") return null;

	const save = async () => {
		setPhase("saving");
		setError(null);
		try {
			const ids = localIdsInEdit(row.edit);
			const urls = new Map<string, string>();
			let n = 0;
			for (const id of ids) {
				n += 1;
				setProgress(t("uploading", { n, total: ids.length }));
				const blob = await loadMediaBlob(id);
				if (!blob) continue;
				const ext = blob.type.split("/")[1]?.split(";")[0] || "bin";
				urls.set(id, await uploadBlob(blob, `${id}.${ext}`, blob.type || "application/octet-stream"));
			}
			setProgress(t("savingTemplate"));
			// Only a note of it: a browser that cannot keep it still hands the project over.
			await writeLocalTemplate({ ...row, savedToAccountId: "pending" }).catch(() => {});
			await importAsNewTemplate(rewriteLocalSrcs(row.edit, urls), row.name);
			setPhase("done");
		} catch (err) {
			await writeLocalTemplate({ ...row, savedToAccountId: null }).catch(() => {});
			setError(err instanceof Error ? err.message : t("couldNotSave"));
			setPhase("idle");
		}
	};

	return (
		<div
			data-guest-handoff
			className="flex flex-wrap items-center gap-3 border-b border-amber-8/40 bg-amber-9/10 px-4 py-2 text-2 text-text-primary"
		>
			<span className="flex-1 min-w-[min(16rem,100%)] break-words">
				{t.rich("savedHere", { name: row.name, b: (chunks) => <strong>{chunks}</strong> })}
			</span>
			{phase === "saving" ? (
				<span className="text-1 text-text-muted">{progress}</span>
			) : (
				<>
					<button
						type="button"
						onClick={() => void save()}
						className="rounded-md bg-primary px-3 py-1.5 text-1 font-semibold text-primary-foreground hover:bg-primary/80"
					>
						{t("save")}
					</button>
					<button
						type="button"
						onClick={() => setPhase("dismissed")}
						className="text-1 text-text-muted underline hover:no-underline"
					>
						{t("notNow")}
					</button>
				</>
			)}
			{error ? <span className="basis-full text-1 text-red-11">{error}</span> : null}
		</div>
	);
}
