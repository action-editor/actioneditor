"use client";

import Link from "@/src/web/link";
import { useTranslations } from "use-intl";
import { useState } from "react";

type AcceptResult =
	| { ok: true; role: string }
	| { ok: false; error: string };

export function PipelineInviteAcceptClient({ token }: { token: string }) {
	const t = useTranslations("editorMisc.invite");
	const [pending, setPending] = useState(false);
	const [result, setResult] = useState<AcceptResult | null>(null);

	const accept = async () => {
		setPending(true);
		try {
			const res = await fetch(
				`/api/pipeline-configs/invites/${encodeURIComponent(token)}/accept`,
				{ method: "POST", credentials: "include" },
			);
			const json = await res.json();
			if (res.ok) {
				setResult({
					ok: true,
					role: (json.role as string) ?? "editor",
				});
			} else {
				setResult({ ok: false, error: (json.error as string) ?? t("acceptFailed") });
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
				<p className="text-3 text-green-11">
					{t("joined", { role: t.has(`roles.${result.role}` as never) ? t(`roles.${result.role}` as never) : result.role })}
				</p>
				<Link
					href={`/app/media`}
					className="text-3 px-4 py-2 rounded-md bg-gray-12 text-gray-1 hover:opacity-90 self-start"
				>
					{t("openPipeline")}
				</Link>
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
