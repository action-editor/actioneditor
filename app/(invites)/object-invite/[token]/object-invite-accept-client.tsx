"use client";

import { useTranslations } from "use-intl";
import { useState } from "react";

export function ObjectInviteAcceptClient({ token }: { token: string }) {
	const t = useTranslations("publicPages.inviteCommon");
	const tPage = useTranslations("publicPages.inviteObject");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [name, setName] = useState<string | null>(null);

	const accept = async () => {
		setPending(true);
		setError(null);
		try {
			const res = await fetch(`/api/objects/invites/${encodeURIComponent(token)}/accept`, {
				method: "POST",
				credentials: "include",
			});
			if (res.status === 401) {
				// Signed out (the TanStack Start page has no server redirect): sign in, then come back.
				window.location.assign(`/login?next=${encodeURIComponent(`/object-invite/${token}`)}`);
				return;
			}
			const json = await res.json();
			if (!res.ok) throw new Error((json.error as string) ?? t("acceptFailed"));
			setName((json.name as string) ?? tPage("fallbackName"));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("acceptFailed"));
		} finally {
			setPending(false);
		}
	};

	if (name) {
		return <p className="text-3 text-green-11">{tPage("done", { name })}</p>;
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
			{error ? <p className="text-2 text-red-11">{error}</p> : null}
		</div>
	);
}
