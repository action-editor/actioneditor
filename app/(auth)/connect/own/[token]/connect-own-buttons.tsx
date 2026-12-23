"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { socialOAuthMessage } from "@/lib/posting/oauth-message";

interface AttachProfile {
	originId: string;
	name: string;
	type: string;
	isConnected: boolean;
}

interface PendingPick {
	platform: string;
	accountId: string;
	reconnectAccounts?: string[];
	profiles: AttachProfile[];
}

/**
 * The connect buttons. Upload-Post: one button to its own page, which comes
 * back here with ?done=1. HighLevel: one button per platform, opened in a
 * popup; HighLevel's last page tells this window (postMessage
 * page: "social_media_posting"; only from the popup opened here) the account
 * id of the sign-in. Nothing is added to the location yet: the id is sent to
 * POST `href`, which adds the channel or page behind it (asking which one
 * here when there are several), and the page then reloads with ?done=1 to
 * import.
 */
export function ConnectOwnButtons({
	href,
	platforms,
	labels,
	connected,
}: {
	href: string;
	platforms: Array<{ id: string; label: string }> | null;
	labels: {
		connect: string;
		connectAnother: string;
		connectPlatform: string;
		waiting: string;
		attaching: string;
		attachFailed: string;
		pickTitle: string;
	};
	connected: boolean;
}) {
	const [waiting, setWaiting] = useState(false);
	const [attaching, setAttaching] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pick, setPick] = useState<PendingPick | null>(null);
	const popupRef = useRef<Window | null>(null);
	const platformRef = useRef<string | null>(null);

	const finish = useCallback(() => {
		const url = new URL(window.location.href);
		url.searchParams.set("done", "1");
		window.location.replace(url.href);
	}, []);

	const attach = useCallback(
		async (platform: string, accountId: string, reconnectAccounts: string[] | undefined, selectedOriginId?: string) => {
			setWaiting(false);
			setAttaching(true);
			setError(null);
			try {
				const res = await fetch(href, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ platform, accountId, reconnectAccounts, selectedOriginId }),
				});
				const data = (await res.json().catch(() => ({}))) as {
					ok?: boolean;
					needsSelection?: boolean;
					profiles?: AttachProfile[];
					error?: string;
				};
				if (res.ok && data.needsSelection && data.profiles?.length) {
					setPick({ platform, accountId, reconnectAccounts, profiles: data.profiles });
					return;
				}
				if (res.ok && data.ok) {
					finish();
					return;
				}
				setPick(null);
				setError(data.error || labels.attachFailed);
			} catch {
				setError(labels.attachFailed);
			} finally {
				setAttaching(false);
			}
		},
		[href, labels.attachFailed, finish],
	);

	useEffect(() => {
		if (!platforms) return;
		const onMessage = (e: MessageEvent) => {
			const msg = socialOAuthMessage(e, popupRef.current, window.location.origin);
			if (!msg) return;
			const { actionType, platform, accountId, reconnectAccounts } = msg as {
				actionType?: unknown;
				platform?: unknown;
				accountId?: unknown;
				reconnectAccounts?: unknown;
			};
			if (actionType !== "close") return;
			const on = typeof platform === "string" && platform ? platform : platformRef.current;
			if (on && typeof accountId === "string" && accountId) {
				const renew = Array.isArray(reconnectAccounts) ? reconnectAccounts.filter((a): a is string => typeof a === "string") : undefined;
				void attach(on, accountId, renew);
			} else {
				finish();
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [platforms, attach, finish]);

	const buttonClass =
		"inline-flex items-center justify-center px-4 py-2 rounded-md bg-gray-12 text-gray-1 text-2 font-medium no-underline hover:opacity-90 disabled:opacity-60";

	if (!platforms) {
		return (
			<a href={href} className={buttonClass} data-connect-own>
				{connected ? labels.connectAnother : labels.connect}
			</a>
		);
	}
	if (pick) {
		return (
			<div className="flex flex-col gap-2" data-connect-own-pick>
				<p className="text-2 text-gray-12 mb-1">{labels.pickTitle}</p>
				{pick.profiles.map((p) => (
					<button
						key={p.originId}
						type="button"
						className={buttonClass}
						disabled={attaching}
						onClick={() => void attach(pick.platform, pick.accountId, pick.reconnectAccounts, p.originId)}
					>
						{p.name || p.originId}
					</button>
				))}
				{attaching ? <p className="text-1 text-gray-11 mt-2">{labels.attaching}</p> : null}
				{error ? (
					<p className="text-1 text-red-11 mt-2" role="alert">
						{error}
					</p>
				) : null}
			</div>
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
					disabled={attaching}
					onClick={() => {
						setWaiting(true);
						setError(null);
						platformRef.current = p.id;
						popupRef.current = window.open(`${href}?platform=${encodeURIComponent(p.id)}`, "social-connect", "width=600,height=700,popup=yes");
					}}
				>
					{labels.connectPlatform.replace("{platform}", p.label)}
				</button>
			))}
			{waiting ? <p className="text-1 text-gray-11 mt-2">{labels.waiting}</p> : null}
			{attaching ? <p className="text-1 text-gray-11 mt-2">{labels.attaching}</p> : null}
			{error ? (
				<p className="text-1 text-red-11 mt-2" role="alert">
					{error}
				</p>
			) : null}
		</div>
	);
}
