"use client";

import { useTranslations } from "use-intl";
import { useState } from "react";

type AcceptResult =
	| { ok: true; storylineId: string; name: string; role: string }
	| { ok: false; error: string };

export function StorylineInviteAcceptClient({ token }: { token: string }) {
	const t = useTranslations("publicPages.inviteCommon");
	const tPage = useTranslations("publicPages.inviteStoryline");
	const [pending, setPending] = useState(false);
	const [result, setResult] = useState<AcceptResult | null>(null);

	const accept = async () => {
		setPending(true);
		try {
			const res = await fetch(
				`/api/storylines/invites/${encodeURIComponent(token)}/accept`,
				{ method: "POST", credentials: "include" },
			);
			if (res.status === 401) {
				// Signed out (the TanStack Start page has no server redirect): sign in, then come back.
				window.location.assign(`/login?next=${encodeURIComponent(`/storyline-invite/${token}`)}`);
				return;
			}
			const json = await res.json();
			if (res.ok) {
				setResult({
					ok: true,
					storylineId: (json.storylineId as string) ?? "",
					name: (json.name as string) ?? tPage("fallbackName"),
					role: (json.role as string) ?? "user",
				});
			} else {
				setResult({
					ok: false,
					error: (json.error as string) ?? t("acceptFailed"),
				});
			}
		} catch {
			setResult({ ok: false, error: t("acceptFailed") });
		} finally {
			setPending(false);
		}
	};

	if (result?.ok) {
		return (
			<div className="flex flex-col gap-3">
				<p className="text-3 text-green-11">{tPage("done", { name: result.name })}</p>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<button
				type="button"
				onClick={accept}
				disabled={pending}
				className="text-3 px-4 py-2 rounded-md bg-gray-12 text-gray-1 hover:opacity-90 disabled:opacity-50 self-start"
			>
				{pending ? t("accepting") : t("accept")}
			</button>
			{result && result.ok === false ? (
				<p className="text-2 text-red-11">{result.error}</p>
			) : null}
		</div>
	);
}
