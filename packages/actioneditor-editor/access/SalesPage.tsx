"use client";

/**
 * The sales page of a locked board or course, over the editor's main area:
 * its name, the Unlock
 * buttons, the text its owner wrote (/admin → Community or Training) and a
 * course's lessons by title. A board's threads are never here: the server does not
 * send them to someone who may not read the board. The editor stays mounted
 * underneath, and once the unlock is paid for the board or course opens in
 * this page's place.
 */

import { Lock, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type { ReactNode } from "react";
import { isRemoteLearnSource } from "@/lib/learn/sources";
import type { LearnSource } from "@/lib/learn/types";
import { LessonBody } from "../training/LessonBody";
import { LinkActionEditor } from "./LinkActionEditor";
import { learnRemoteHost } from "./learn-popup";
import { OfferList, useUnlockOffers } from "./UnlockOffers";

export function SalesPage({
	target,
	title,
	summary,
	source,
	linked,
	onUnlocked,
	onClose,
	children,
}: {
	/** `course:<id>` or `board:<id>`. */
	target: string;
	/** From the rail's list: shown at once, and when the site it comes from has no sales pages yet. */
	title: string;
	summary: string;
	source?: LearnSource;
	/** A remote source: whether the member linked their account on that source's site. */
	linked: boolean;
	onUnlocked: () => void;
	onClose: () => void;
	/** What is inside, under the owner's text: a course's lessons. */
	children?: ReactNode;
}) {
	const t = useTranslations("access");
	const remote = isRemoteLearnSource(source);
	const answer = useUnlockOffers(target, source);
	const name = answer?.page?.title || title;
	const intro = answer?.page?.summary || summary;
	const offers = answer?.offers ?? [];

	return (
		<section data-tour="sales-page" aria-label={name} className="absolute inset-0 z-21 flex flex-col overflow-hidden bg-background">
			<div className="shrink-0 flex items-center gap-2 border-b border-border bg-background-secondary px-3 py-2">
				<p className="flex-1 min-w-0 truncate text-2 text-text-muted">{remote ? (learnRemoteHost(source) ?? t("fromActionEditor")) : name}</p>
				<button
					type="button"
					onClick={onClose}
					className="flex items-center gap-1 rounded-md px-2 py-1 text-2 text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
				>
					<X size={14} aria-hidden="true" />
					{t("sales.back")}
				</button>
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto">
				<article className="mx-auto flex max-w-3xl flex-col gap-6 px-5 pt-8 pb-24">
					<header className="flex flex-col gap-2">
						<p className="flex items-center gap-1.5 text-1 font-semibold uppercase tracking-wider text-primary">
							<Lock size={12} aria-hidden="true" />
							{target.startsWith("board:") ? t("sales.lockedCommunity") : t("sales.lockedTraining")}
						</p>
						<h1 className="text-6 font-bold text-text-primary">{name}</h1>
						{intro ? <p className="text-3 text-text-secondary">{intro}</p> : null}
					</header>
					{/* The price first: the main area is short, and the text below can be long. */}
					<div
						aria-busy={!answer}
						className="flex flex-col items-center gap-3 rounded-xl border border-border bg-background-secondary p-6 text-center"
					>
						{!answer ? <p className="text-2 text-text-muted">{t("sales.loading")}</p> : null}
						{offers.length ? (
							<OfferList offers={offers} signedIn={answer?.signedIn === true} onUnlocked={onUnlocked} source={source} />
						) : answer ? (
							<p className="text-2 text-text-secondary">{answer.failed ? t("sales.error") : t("sales.notOnSale")}</p>
						) : null}
						{answer?.claims.map((c) => (
							<a key={c.path} href={c.path} target="_blank" rel="noreferrer" className="text-2 text-primary underline underline-offset-2">
								{t("sales.claim", { name: c.name })}
							</a>
						))}
						{remote ? (
							<LinkActionEditor linked={linked} source={source} onChanged={onUnlocked} />
						) : answer && !answer.signedIn ? (
							<p className="text-2 text-text-muted">
								{t("sales.alreadyMember")}{" "}
								<a href="/login" className="text-primary underline underline-offset-2">
									{t("sales.signIn")}
								</a>
							</p>
						) : null}
					</div>
					{answer?.page?.body ? <LessonBody markdown={answer.page.body} title={name} /> : null}
					{children}
				</article>
			</div>
		</section>
	);
}
