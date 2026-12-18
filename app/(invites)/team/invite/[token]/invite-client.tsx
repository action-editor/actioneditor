"use client";

import { useState } from "react";
import { useRouter } from "@/src/web/navigation";
import { useTranslations } from "use-intl";

export function TeamInviteAcceptClient({ token }: { token: string }) {
	const t = useTranslations("publicPages.inviteTeam");
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	return (
		<div className="flex flex-col gap-3">
			<button
				type="button"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError(null);
					try {
						const res = await fetch("/api/team/invites/accept", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ token }),
						});
						const data = (await res.json()) as { error?: string };
						if (!res.ok) throw new Error(data.error ?? t("acceptFailed"));
						router.replace("/app");
					} catch (err) {
						setError(err instanceof Error ? err.message : t("acceptFailed"));
						setBusy(false);
					}
				}}
				className="w-full py-3 px-4 rounded-xl bg-indigo-9 hover:bg-indigo-10 text-white font-bold disabled:opacity-50"
			>
				{busy ? t("joining") : t("acceptSeat")}
			</button>
			{error ? <p className="text-2 text-red-11">{error}</p> : null}
		</div>
	);
}
