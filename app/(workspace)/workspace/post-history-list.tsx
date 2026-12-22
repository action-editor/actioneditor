"use client";

/**
 * The Upcoming bar's History tab: what was sent to each posting service and
 * what it answered (GET /api/posting/history), newest first, with Cancel on a
 * post that is still waiting at its service.
 */

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import type { SocialPlannerPost } from "@/lib/posting/planner-targets";
import { UPCOMING_CHANGED_EVENT } from "./upcoming-list";

export function PostHistoryList() {
	const t = useTranslations("socialAccounts.scheduledPosts");
	const locale = useLocale();
	const [posts, setPosts] = useState<SocialPlannerPost[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [cancelling, setCancelling] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/posting/history?limit=50", { cache: "no-store" });
			const json = (await res.json().catch(() => ({}))) as { posts?: SocialPlannerPost[]; error?: string };
			if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
			setPosts(json.posts ?? []);
			setError(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		}
	}, []);

	useEffect(() => {
		void load();
		const again = () => void load();
		window.addEventListener(UPCOMING_CHANGED_EVENT, again);
		return () => window.removeEventListener(UPCOMING_CHANGED_EVENT, again);
	}, [load]);

	const cancel = async (id: string) => {
		setCancelling(id);
		try {
			const res = await fetch(`/api/posting/history?id=${encodeURIComponent(id)}`, { method: "DELETE" });
			const json = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
			await load();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setCancelling(null);
		}
	};

	if (posts === null && !error) return <p className="px-3 py-2 text-1 text-gray-11">…</p>;

	return (
		<div className="max-h-[50vh] overflow-y-auto border-b border-gray-a4">
			{error ? (
				<p role="alert" className="px-3 py-2 text-1 text-red-11">
					{t("error", { error })}
				</p>
			) : null}
			{posts && posts.length === 0 ? <p className="px-3 py-2 text-1 text-gray-11">{t("empty")}</p> : null}
			<ul className="divide-y divide-gray-a3">
				{(posts ?? []).map((r) => {
					const canCancel = r.status === "pending" || (r.status === "succeeded" && !r.postUrl && new Date(r.scheduledFor) > new Date());
					return (
						<li key={r.id} className="px-3 py-2 flex flex-col gap-0.5">
							<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-1">
								<StatusBadge status={r.status} />
								<span className="text-gray-11">{new Date(r.scheduledFor).toLocaleString(locale)}</span>
								<span className="text-gray-12">{r.accountLabel}</span>
								<span className="text-gray-11">{r.source}</span>
								{canCancel ? (
									<button
										type="button"
										disabled={cancelling === r.id}
										onClick={() => void cancel(r.id)}
										className="ml-auto text-red-11 hover:underline disabled:opacity-40"
									>
										{t("cancel")}
									</button>
								) : null}
							</div>
							{r.summary ? <p className="text-1 text-gray-12 line-clamp-2 whitespace-pre-wrap">{r.summary}</p> : null}
							{r.lastError ? <p className="text-1 text-red-11 line-clamp-3">{t("error", { error: r.lastError })}</p> : null}
							{r.postUrl ? (
								<a href={r.postUrl} target="_blank" rel="noopener noreferrer" className="text-1 text-gray-11 underline self-start">
									{t("viewPost")}
								</a>
							) : null}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function StatusBadge({ status }: { status: string }) {
	const t = useTranslations("socialAccounts.scheduledPosts.status");
	const styles: Record<string, string> = {
		pending: "bg-gray-a3 text-gray-11",
		in_progress: "bg-blue-a3 text-blue-11",
		succeeded: "bg-green-a3 text-green-11",
		failed: "bg-red-a3 text-red-11",
		cancelled: "bg-gray-a3 text-gray-11",
	};
	return (
		<span className={`uppercase tracking-wide px-1.5 py-0.5 rounded ${styles[status] ?? "bg-gray-a3 text-gray-11"}`}>
			{t.has(status as never) ? t(status as never) : status.replace("_", " ")}
		</span>
	);
}
