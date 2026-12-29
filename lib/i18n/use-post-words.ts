"use client";

import { useMemo } from "react";
import { useLocale, useTranslations } from "use-intl";
import type { PostNowOutcome } from "@/lib/clip/review-actions";
import { type ApprovedRow, type ApprovedState, postedTo, wentOutTo } from "@/lib/pipeline/approved-list";
import { platformInfo } from "@/lib/posting/platforms";

/**
 * What the app says of an approved post, in the reader's language: where it stands, what Post now
 * came to, and why an account did not get it. The review window, Publish → Approved and Upcoming
 * say it with the same words. Reasons are the posting service's own.
 */
export interface PostWords {
	/** "Main channel (YouTube) and Shorts (TikTok)". */
	accounts: (ids: readonly string[]) => string;
	/** Where a post stands, in sentences. */
	state: (row: ApprovedRow & { selected_account_ids?: string[] | null }, state: ApprovedState) => string;
	/** The same in a few words, for a list. */
	brief: (row: ApprovedRow, state: ApprovedState) => string;
	/** Why accounts did not get it, a line for each. */
	reasons: (row: ApprovedRow) => string[];
	/** What Post now came to: one line, or the reasons under it. */
	outcome: (outcome: PostNowOutcome) => { ok: boolean; lines: string[] };
}

export function usePostWords(known: ReadonlyArray<{ id: string; name: string; platform: string }>): PostWords {
	const t = useTranslations("pipelinePublish.approvedPosts");
	const tQueue = useTranslations("pipelinePublish.upcoming");
	const locale = useLocale();
	return useMemo(() => {
		const name = (id: string) => {
			const account = known.find((a) => a.id === id);
			return account ? `${account.name} (${platformInfo(account.platform).label})` : tQueue("accountFallback");
		};
		const accounts = (ids: readonly string[]) => new Intl.ListFormat(locale, { type: "conjunction" }).format([...new Set(ids.map(name))]);
		const when = (at: unknown) => new Date(at as string).toLocaleString(locale, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
		const why = (failed: PostNowOutcome["failed"]) => failed.map((f) => t("reason", { account: name(f.accountId), reason: f.error || t("brief.failed") }));
		return {
			accounts,
			state: (row, state) => {
				if (state === "scheduled") return t("state.scheduled", { when: when(row.scheduled_for) });
				if (state === "posted") return t("state.posted", { accounts: accounts(wentOutTo(row)) });
				const { sent } = postedTo(row.post_result);
				if (state === "failed" && sent.length) return t("state.failedSome", { accounts: accounts(sent) });
				return t(`state.${state}`);
			},
			brief: (row, state) => {
				if (state === "scheduled" || state === "posted") return when(row.scheduled_for ?? row.updated_at);
				const { sent } = postedTo(row.post_result);
				return state === "failed" && sent.length ? t("brief.failedSome", { accounts: accounts(sent) }) : t(`brief.${state}`);
			},
			reasons: (row) => {
				const { failed } = postedTo(row.post_result);
				if (failed.length) return why(failed);
				if ((row.post_result as { skipped?: unknown } | null)?.skipped) return [t("cannotPost")];
				return typeof row.error === "string" && row.error ? [row.error] : [];
			},
			outcome: ({ sent, failed, refused, noAnswer }) => {
				if (noAnswer) return { ok: false, lines: [t("noAnswer")] };
				if (refused !== undefined || !(sent.length || failed.length)) return { ok: false, lines: [t("notPosted"), ...(refused ? [refused] : [])] };
				if (!failed.length) return { ok: true, lines: [t("state.posted", { accounts: accounts(sent) })] };
				return { ok: false, lines: [sent.length ? t("state.failedSome", { accounts: accounts(sent) }) : t("state.failed"), ...why(failed)] };
			},
		};
	}, [known, locale, t, tQueue]);
}
