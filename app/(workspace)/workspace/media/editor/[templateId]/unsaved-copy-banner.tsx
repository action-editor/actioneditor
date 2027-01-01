"use client";

import { useTranslations } from "use-intl";
import { useRef, useState } from "react";
import { ago, BANNER_BUTTON, BANNER_CLASS, useTopBannerHeight } from "./template-conflict-banner";
import type { OfferedCopy, useUnsavedCopy } from "./use-unsaved-copy";

/**
 * Shown when an earlier opening of this project ended before its last changes
 * were saved, and they are still in this browser (use-unsaved-copy.ts). It
 * stays until the person has answered: the project they see is the saved one.
 */
export function UnsavedCopyBanner({
	offer,
	unsaved,
}: {
	offer: OfferedCopy;
	unsaved: Pick<ReturnType<typeof useUnsavedCopy>, "replacesChanges" | "bringBack" | "discard">;
}) {
	const t = useTranslations("editorMisc.unsavedCopy");
	const tShared = useTranslations("editorMisc.templateConflict");
	const [confirming, setConfirming] = useState(false);
	const [doing, setDoing] = useState<"bringBack" | "discard" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const bannerRef = useRef<HTMLDivElement | null>(null);
	useTopBannerHeight(bannerRef);

	const run = async (action: "bringBack" | "discard") => {
		setDoing(action);
		setError(null);
		try {
			if (action === "discard") await unsaved.discard(offer);
			else if (!(await unsaved.bringBack(offer))) throw new Error(t("busy"));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setDoing(null);
			setConfirming(false);
		}
	};
	const when = ago(new Date(offer.copy.savedAt).toISOString(), tShared);

	return (
		<div ref={bannerRef} role="alert" data-testid="unsaved-copy-banner" className={BANNER_CLASS}>
			<p>{offer.movedOn ? t("messageSavedSince", { when }) : t("message", { when })}</p>
			<div className="mt-2 flex flex-wrap items-center gap-2">
				{confirming ? <span>{t("confirm")}</span> : null}
				<button
					type="button"
					className={`${BANNER_BUTTON} ${confirming ? "bg-red-9 text-white" : "bg-amber-9 text-black"}`}
					disabled={doing !== null}
					onClick={() => (!confirming && unsaved.replacesChanges(offer) ? setConfirming(true) : void run("bringBack"))}
				>
					{doing === "bringBack" ? t("bringingBack") : confirming ? tShared("replace") : t("bringBack")}
				</button>
				<button
					type="button"
					className={`${BANNER_BUTTON} bg-gray-a3 text-amber-12`}
					disabled={doing !== null}
					onClick={() => (confirming ? setConfirming(false) : void run("discard"))}
				>
					{confirming ? tShared("cancel") : t("discard")}
				</button>
			</div>
			{error ? <p className="mt-2 text-red-12">{tShared("error", { error })}</p> : null}
		</div>
	);
}
