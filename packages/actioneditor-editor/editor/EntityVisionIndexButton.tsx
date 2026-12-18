"use client";

import { Loader2 } from "lucide-react";
import type React from "react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EntityPhotoCounts } from "@/lib/source/vision/entity-status";

/**
 * Vision Index for an avatar's or an object's photos. Saving the avatar or
 * object indexes nothing; this is the only thing that does. It indexes the
 * saved photos (not clips or videos) that are not indexed yet, so a photo
 * added in the dialog counts once the avatar or object is saved.
 */
export const EntityVisionIndexButton: React.FC<{
	kind: "avatar" | "object";
	/** The saved avatar or object; nothing shows before the first save. */
	entityId: string | null | undefined;
	/** Changes when the photos change, so the count of saved photos is read again. */
	photosKey?: string;
}> = ({ kind, entityId, photosKey }) => {
	const t = useTranslations("editorPanelsA.entityVisionIndexButton");
	const [counts, setCounts] = useState<EntityPhotoCounts | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const live = useRef(true);
	const param = kind === "avatar" ? "avatarId" : "objectId";

	const read = useCallback(async () => {
		if (!entityId) return;
		try {
			const res = await fetch(`/api/source-vision/entity?${param}=${encodeURIComponent(entityId)}`, {
				credentials: "include",
			});
			// Someone it is shared with has no index of their own to fill.
			if (!res.ok) {
				if (live.current) setCounts(null);
				return;
			}
			const next = (await res.json()) as EntityPhotoCounts;
			if (live.current) setCounts(next);
		} catch {
			/* the button stays as it was */
		}
	}, [entityId, param]);

	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: photosKey is the signal that the saved photos changed.
	useEffect(() => {
		void read();
	}, [read, photosKey]);

	const running = counts?.phase === "running";
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => void read(), 4000);
		return () => window.clearInterval(timer);
	}, [running, read]);

	if (!entityId || !counts || counts.phase === "empty") return null;

	const ask = async () => {
		setBusy(true);
		setMessage(null);
		try {
			const res = await fetch("/api/source-vision/entity", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ [param]: entityId }),
			});
			// A 402 opens the upgrade prompt by itself (components/upgrade-required-listener.tsx).
			if (res.status !== 402) {
				const out = (await res.json().catch(() => ({}))) as Partial<EntityPhotoCounts> & {
					status?: string;
					reason?: string;
					error?: string;
				};
				if (!res.ok) setMessage(out.error || t("didNotStart"));
				else if (out.status !== "running" && out.status !== "skipped") {
					setMessage(out.reason || out.error || t("didNotStart"));
				}
			}
		} catch {
			setMessage(t("didNotStartConnection"));
		}
		if (live.current) setBusy(false);
		await read();
	};

	const done = counts.phase === "done";
	// Same wording as entityPhotoLabel in lib/source/vision/entity-status.ts, translated here.
	const label =
		counts.phase === "done"
			? t("labelDone", { count: counts.photos })
			: counts.phase === "running"
				? t("labelRunning", { indexed: counts.indexed, photos: counts.photos })
				: counts.phase === "partial"
					? t("labelPartial", { indexed: counts.indexed, photos: counts.photos })
					: t("labelNone", { count: counts.photos });
	return (
		<div className="flex flex-col items-start gap-1">
			<div className="flex flex-wrap items-center gap-1.5">
				{done ? (
					<span className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/20 px-2 py-0.5 text-10px text-primary">
						{label}
					</span>
				) : (
					<button
						type="button"
						disabled={busy || running}
						title={t("buttonTitle")}
						onClick={() => void ask()}
						className="inline-flex items-center gap-1 rounded-md border border-border bg-background-tertiary px-2 py-0.5 text-10px text-text-secondary transition-colors hover:bg-background-elevated hover:text-text-primary disabled:opacity-70"
					>
						{busy || running ? <Loader2 size={10} className="animate-spin" /> : null}
						{label}
					</button>
				)}
				{counts.failed > 0 && !running ? (
					<span className="text-10px text-amber-11">
						{t("failed", { count: counts.failed })}
					</span>
				) : null}
			</div>
			{message ? <span className="text-10px text-amber-11">{message}</span> : null}
		</div>
	);
};

export default EntityVisionIndexButton;
