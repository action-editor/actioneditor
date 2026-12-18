"use client";

import { X } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { guestSignInHref } from "@/lib/editor/session";
import { logGuestEvent } from "@/lib/guest/events";
import { localDeviceParts } from "@/lib/device/local-ai-fit";
import { currentLocalDevice } from "@/lib/device/phone-local-ai";

/** localStorage: set once the strip is closed; it never comes back on this browser. */
export const PHONE_GUEST_STRIP_KEY = "ec_phone_guest_strip_dismissed";

function stripDismissed(): boolean {
	try {
		return Boolean(window.localStorage.getItem(PHONE_GUEST_STRIP_KEY));
	} catch {
		// Storage blocked (Safari private mode): show it; the × still hides it for this visit.
		return false;
	}
}

function markStripDismissed(): void {
	try {
		window.localStorage.setItem(PHONE_GUEST_STRIP_KEY, String(Date.now()));
	} catch {
		/* private mode: dismissed for this visit only */
	}
}

/**
 * One line above the guest editor on a phone or tablet (by its user agent,
 * never by the window's width): what runs on this device, and which AI models
 * are larger than its browser allows (lib/device/local-ai-fit.ts), with Sign up free
 * after them. Nothing when everything runs here. Shown until closed once.
 * Mounted by the guest page only, as a flex row above the editor, so the
 * editor shrinks to make room instead of being covered.
 */
export default function PhoneGuestStrip() {
	const t = useTranslations("guest.phoneStrip");
	const format = useFormatter();
	const [line, setLine] = useState<ReturnType<typeof localDeviceParts>>(null);

	useEffect(() => {
		if (stripDismissed()) return;
		setLine(localDeviceParts(currentLocalDevice(), { videoEncoder: typeof VideoEncoder !== "undefined" }));
	}, []);

	if (!line) return null;
	/** "Editing and export", in the reader's language, starting with a capital. */
	const list = (ids: typeof line.runs) => {
		const text = format.list(
			ids.map((id) => t(`features.${id}`)),
			{ type: "conjunction" },
		);
		return text.charAt(0).toLocaleUpperCase() + text.slice(1);
	};
	const parts = [t("runsHere", { list: list(line.runs), count: line.runs.length, kind: line.kind })];
	if (!line.videoEncoder) parts.push(t("noEncoder"));
	if (line.tooLarge.length) parts.push(t("tooLarge", { list: list(line.tooLarge), count: line.tooLarge.length }));
	return (
		<div
			data-phone-guest-strip
			className="flex shrink-0 items-center gap-2 border-b border-gray-a6 bg-indigo-2 px-3 py-1.5 text-1 leading-snug text-gray-12"
		>
			<p className="min-w-0 flex-1">
				{parts.join(" ")}
				{line.tooLarge.length ? (
					<>
						{" "}
						{t.rich("signUp", {
							link: (chunks) => (
								<a
									href={guestSignInHref()}
									onClick={() => logGuestEvent("signup_prompt_clicked", { feature: "cloud_compute", reason: "device" })}
									className="font-semibold whitespace-nowrap text-gray-12 underline underline-offset-2"
								>
									{chunks}
								</a>
							),
						})}
					</>
				) : null}
			</p>
			<button
				type="button"
				aria-label={t("dismiss")}
				onClick={() => {
					markStripDismissed();
					setLine(null);
				}}
				className="shrink-0 rounded-md p-1.5 text-gray-11 hover:bg-gray-a3 hover:text-gray-12"
			>
				<X size={14} />
			</button>
		</div>
	);
}
