"use client";

/**
 * "Ask our team" in the AI Director: the
 * person's thread with the site's team, and the form that sends a question to
 * the team's HighLevel inbox. Who may ask is the site owner's choice (admin →
 * Site); a guest never reaches our server, so their view comes from the page
 * (lib/support-chat/page.tsx) and only says how to sign up.
 */

import { ArrowLeft, Send } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "@/lib/plan/grants";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { plansOnSale } from "@/lib/plan/tiers";
import {
	SUPPORT_QUESTION_MAX,
	type SupportAccess,
	type SupportThreadView,
	supportAccess,
	supportAudienceFromPage,
} from "@/lib/support-chat/access";
import { getEditorHost } from "@/packages/editor-host";

const THREAD_URL = "/api/highlevel-chat/thread";
/** While a question waits for an answer and the view is open. */
const WAITING_POLL_MS = 15_000;
/** While the Director is open. */
const IDLE_POLL_MS = 120_000;

function guestAccess(): SupportAccess {
	return supportAccess(supportAudienceFromPage(), "guest", true);
}

/**
 * The thread, polled (never pushed: the site uses no Realtime). Only while the
 * Director is open; faster while the Help view is open and a question waits.
 */
export function useAskTeam(directorOpen: boolean, viewOpen: boolean) {
	const signedIn = getEditorHost().storage.account && !getEditorHost().identity.promptForAccount;
	const [thread, setThread] = useState<SupportThreadView | null>(() =>
		signedIn ? null : { access: guestAccess(), messages: [], unread: 0, left: 0 },
	);
	const busy = useRef(false);

	const refresh = useCallback(
		async (read = false) => {
			if (!signedIn || busy.current) return;
			busy.current = true;
			try {
				const res = await fetch(`${THREAD_URL}${read ? "?read=1" : ""}`, { credentials: "include", cache: "no-store" });
				if (res.ok) setThread((await res.json()) as SupportThreadView);
			} catch {
				/* the next poll tries again */
			} finally {
				busy.current = false;
			}
		},
		[signedIn],
	);

	const waiting = thread?.messages.at(-1)?.direction === "in";
	useEffect(() => {
		if (!signedIn || !directorOpen) return;
		void refresh(viewOpen);
		const every = viewOpen && waiting ? WAITING_POLL_MS : IDLE_POLL_MS;
		const id = setInterval(() => void refresh(viewOpen), every);
		return () => clearInterval(id);
	}, [signedIn, directorOpen, viewOpen, waiting, refresh]);

	const access = thread?.access ?? { can: false, why: "hidden" };
	return {
		thread,
		refresh,
		/** Draw the header button and the offer under replies. */
		visible: !(access.can === false && access.why === "hidden"),
		canAsk: access.can,
		unread: thread?.unread ?? 0,
	};
}

export function AskTeamView({
	thread,
	draft,
	directorReply,
	onBack,
	onSent,
}: {
	thread: SupportThreadView | null;
	/** The question to start from (the person's last message to the Director). */
	draft: string;
	/** What the Director last said, offered as context. */
	directorReply: string | null;
	onBack: () => void;
	onSent: () => Promise<void> | void;
}) {
	const t = useTranslations("tourHub.team");
	const locale = useLocale();
	const [question, setQuestion] = useState(draft);
	const [includeReply, setIncludeReply] = useState(Boolean(directorReply));
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const questionId = useId();

	useEffect(() => setQuestion(draft), [draft]);
	useEffect(() => {
		listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
	}, [thread?.messages.length]);

	const access = thread?.access;
	const send = async () => {
		const q = question.trim();
		if (!q || sending) return;
		setSending(true);
		setError(null);
		try {
			const res = await fetch("/api/highlevel-chat/ask", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					question: q,
					page: typeof window !== "undefined" ? window.location.pathname : null,
					directorReply: includeReply ? directorReply : null,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				setError(data.error ?? t("sendFailed"));
				return;
			}
			setQuestion("");
			await onSent();
		} catch {
			setError(t("sendFailed"));
		} finally {
			setSending(false);
		}
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col px-3 py-3" data-testid="ask-team-view">
			<div className="mb-2 flex items-center justify-between gap-2">
				<button
					type="button"
					onClick={onBack}
					className="flex items-center gap-1 text-1 font-medium text-text-secondary hover:text-text-primary"
				>
					<ArrowLeft size={12} />
					{t("backToDirector")}
				</button>
				<span className="truncate text-10px text-text-muted">{t("heading")}</span>
			</div>

			{!thread ? (
				<p className="text-1 text-text-muted">{t("loading")}</p>
			) : access && !access.can ? (
				<div className="rounded-xl border border-border bg-background-tertiary p-3 text-1 text-text-primary">
					{access.needs && !plansOnSale() ? (
						// It needs a plan, and none is sold since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS).
						<p>{t("notOffered")}</p>
					) : access.why === "sign_up" ? (
						<>
							<p>{access.needs ? t(access.needs === "team" ? "signUpTeam" : "signUpPaid") : t("signUp")}</p>
							<a
								href="/login?next=/app"
								className="mt-2 inline-block rounded-full bg-primary px-3 py-1 text-11px font-medium text-primary-foreground hover:bg-primary/90"
							>
								{t("signUpButton")}
							</a>
						</>
					) : (
						<>
							<p>{t(access.needs === "team" ? "upgradeTeam" : "upgradePaid")}</p>
							<button
								type="button"
								onClick={() => openCheckoutForProduct(access.needs === "team" ? TEAM_PRODUCT_ID : STARTER_PRODUCT_ID)}
								className="mt-2 rounded-full bg-primary px-3 py-1 text-11px font-medium text-primary-foreground hover:bg-primary/90"
							>
								{t("upgradeButton")}
							</button>
						</>
					)}
				</div>
			) : (
				<>
					<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
						{thread.messages.length === 0 ? (
							<p className="text-1 text-text-muted">{t("intro")}</p>
						) : (
							<ul className="flex flex-col gap-2">
								{thread.messages.map((m) => (
									<li key={m.id} className={`flex flex-col ${m.direction === "in" ? "items-end" : "items-start"}`}>
										<span className="mb-0.5 text-10px text-text-muted">
											{m.direction === "in" ? t("you") : t("team")} ·{" "}
											{new Date(m.at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}
										</span>
										<p
											className={`max-w-[85%] whitespace-pre-wrap rounded-xl px-3 py-1.5 text-1 ${
												m.direction === "in" ? "bg-primary text-primary-foreground" : "bg-background-tertiary text-text-primary"
											}`}
										>
											{m.body}
										</p>
									</li>
								))}
								{thread.messages.at(-1)?.direction === "in" && (
									<li className="text-10px text-text-muted">{t("waiting")}</li>
								)}
							</ul>
						)}
					</div>
					<div className="mt-2 shrink-0 border-t border-border pt-2">
						<label className="sr-only" htmlFor={questionId}>
							{t("questionLabel")}
						</label>
						<textarea
							id={questionId}
							value={question}
							onChange={(e) => setQuestion(e.target.value.slice(0, SUPPORT_QUESTION_MAX))}
							rows={3}
							placeholder={t("placeholder")}
							className="w-full resize-none rounded-lg border border-border bg-background px-2 py-1.5 text-1 text-text-primary placeholder:text-text-muted focus:border-primary focus:outline-none"
						/>
						{directorReply && (
							<label className="mt-1 flex items-center gap-1.5 text-10px text-text-secondary">
								<input type="checkbox" checked={includeReply} onChange={(e) => setIncludeReply(e.target.checked)} />
								{t("includeReply")}
							</label>
						)}
						<p className="mt-1 text-10px text-text-muted">{t("alsoSent")}</p>
						{error && (
							<p role="alert" className="mt-1 text-1 text-error">
								{error}
							</p>
						)}
						<div className="mt-1.5 flex items-center justify-between gap-2">
							<span className="text-10px text-text-muted">{thread.left === null ? null : t("left", { count: thread.left })}</span>
							<button
								type="button"
								onClick={() => void send()}
								disabled={sending || !question.trim() || (thread.left !== null && thread.left <= 0)}
								className="flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-11px font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
							>
								<Send size={12} />
								{sending ? t("sending") : t("send")}
							</button>
						</div>
					</div>
				</>
			)}
		</div>
	);
}
