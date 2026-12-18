"use client";

import Link from "@/src/web/link";
import { useRouter, useSearchParams } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { LocalPrivacyBanner } from "../components/local-privacy-banner";
import {
	importRemoteSourceToLocalEditor,
	remoteSourceFromSearchParams,
} from "../lib/io/open-remote-source";

export function OpenRemoteClient() {
	const router = useRouter();
	const params = useSearchParams();
	const t = useTranslations("editorMisc.openRemote");
	const [status, setStatus] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const ref = remoteSourceFromSearchParams(params);
		if (!ref) {
			setError(t("missing"));
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				const opened = await importRemoteSourceToLocalEditor(ref, (msg) => {
					if (!cancelled) setStatus(msg);
				});
				if (cancelled) return;
				router.replace(`/document/${opened.id}`);
			} catch (err) {
				console.error(err);
				if (!cancelled) {
					setError(
						err instanceof Error
							? err.message
							: t("openFailed"),
					);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [params, router, t]);

	return (
		<div data-document-root>
			<LocalPrivacyBanner />
			<main className="document-index">
				<h1>{t("title")}</h1>
				{error ? (
					<>
						<p className="document-muted">{error}</p>
						<p>
							<Link href="/document">{t("back")}</Link>
						</p>
					</>
				) : (
					<p className="document-muted">{status ?? t("opening")}</p>
				)}
			</main>
		</div>
	);
}
