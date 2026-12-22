"use client";

import { useEffect, useRef, useState } from "react";
import { socialOAuthMessage } from "@/lib/posting/oauth-message";

/**
 * The connect buttons. Upload-Post: one button to its own page, which comes
 * back here with ?done=1. HighLevel: one button per platform, opened in a
 * popup; HighLevel's last page tells this window (postMessage
 * page: "social_media_posting"; only from the popup opened here), and the page
 * reloads with ?done=1 to import.
 */
export function ConnectOwnButtons({
	href,
	platforms,
	labels,
	connected,
}: {
	href: string;
	platforms: Array<{ id: string; label: string }> | null;
	labels: { connect: string; connectAnother: string; connectPlatform: string; waiting: string };
	connected: boolean;
}) {
	const [waiting, setWaiting] = useState(false);
	const popupRef = useRef<Window | null>(null);

	useEffect(() => {
		if (!platforms) return;
		const onMessage = (e: MessageEvent) => {
			if (socialOAuthMessage(e, popupRef.current, window.location.origin)) {
				const url = new URL(window.location.href);
				url.searchParams.set("done", "1");
				window.location.replace(url.href);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [platforms]);

	const buttonClass =
		"inline-flex items-center justify-center px-4 py-2 rounded-md bg-gray-12 text-gray-1 text-2 font-medium no-underline hover:opacity-90";

	if (!platforms) {
		return (
			<a href={href} className={buttonClass} data-connect-own>
				{connected ? labels.connectAnother : labels.connect}
			</a>
		);
	}
	return (
		<div className="flex flex-col gap-2">
			{platforms.map((p) => (
				<button
					key={p.id}
					type="button"
					className={buttonClass}
					data-connect-own={p.id}
					onClick={() => {
						setWaiting(true);
						popupRef.current = window.open(`${href}?platform=${encodeURIComponent(p.id)}`, "social-connect", "width=600,height=700,popup=yes");
					}}
				>
					{labels.connectPlatform.replace("{platform}", p.label)}
				</button>
			))}
			{waiting ? <p className="text-1 text-gray-11 mt-2">{labels.waiting}</p> : null}
		</div>
	);
}
