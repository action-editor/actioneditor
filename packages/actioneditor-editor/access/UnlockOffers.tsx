"use client";

/**
 * The Unlock buttons on a locked lesson or board: the site owner's access products on sale that open it, cheapest
 * first. A button opens the site's own checkout (components/checkout-host.tsx)
 * without leaving the editor; once paid, `onUnlocked` reloads what was locked.
 * Shows nothing when nothing is on sale for it.
 *
 * For a course or board from a remote source (`source`: Action Editor, or
 * another site the owner allowed), the offers are that site's and a button
 * opens the popup that links the member's account there and pays
 * (learn-popup.ts); the lock is read again when it closes.
 */

import { useFormatter, useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { type AccessOffer, buyNowPath, type SalesPage } from "@/lib/access/types";
import { guestSignInHref } from "@/lib/editor/session";
import { isRemoteLearnSource } from "@/lib/learn/sources";
import { type LearnSource, learnApiBase } from "@/lib/learn/types";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";
import { learnRemoteHost, openLearnPopup } from "./learn-popup";

const PRIMARY =
	"rounded-md bg-primary px-4 py-2 text-2 font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50 disabled:cursor-not-allowed";

/** What sells a locked course or board: the offers that open it, its sales page, and whether the server knows the member. */
export interface UnlockAnswer {
	offers: AccessOffer[];
	page: SalesPage | null;
	/** Where someone who bought it elsewhere (a book) claims it; this site's products only. */
	claims: { name: string; path: string }[];
	signedIn: boolean;
	/** The offers could not be read. */
	failed: boolean;
}

/** Reads the offers for `course:<id>` or `board:<id>`; null until they are in. */
export function useUnlockOffers(target: string, source?: LearnSource): UnlockAnswer | null {
	const [answer, setAnswer] = useState<UnlockAnswer | null>(null);
	useEffect(() => {
		let live = true;
		setAnswer(null);
		fetch(`${learnApiBase(source)}/access/offers?for=${encodeURIComponent(target)}`, { credentials: "include", cache: "no-store" })
			.then(async (r) => {
				if (!r.ok) throw new Error(String(r.status));
				const data = (await r.json()) as Partial<UnlockAnswer>;
				if (!live) return;
				setAnswer({
					offers: Array.isArray(data.offers) ? data.offers : [],
					page: data.page ?? null,
					claims: !source && Array.isArray(data.claims) ? data.claims : [],
					signedIn: data.signedIn === true,
					failed: false,
				});
			})
			.catch(() => {
				if (live) setAnswer({ offers: [], page: null, claims: [], signedIn: false, failed: true });
			});
		return () => {
			live = false;
		};
	}, [target, source]);
	return answer;
}

type OfferProps = {
	signedIn: boolean;
	onUnlocked: () => void;
	source?: LearnSource;
};

/** The Unlock buttons for a locked lesson: reads its offers, then lists them. */
export function UnlockOffers({ target, ...rest }: OfferProps & { /** `course:<id>` or `board:<id>`. */ target: string }) {
	const answer = useUnlockOffers(target, rest.source);
	return answer ? <OfferList offers={answer.offers} {...rest} /> : null;
}

/** One Unlock button per offer. */
export function OfferList({ offers, signedIn, onUnlocked, source }: OfferProps & { offers: AccessOffer[] }) {
	const remote = isRemoteLearnSource(source);
	// Another remote than Action Editor: named by its host.
	const host = learnRemoteHost(source);
	const [blocked, setBlocked] = useState(false);
	const t = useTranslations("access");
	const format = useFormatter();

	// The checkout host says when a payment went through: read the lock again.
	useEffect(() => {
		const onChanged = () => onUnlocked();
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, onChanged);
		return () => window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, onChanged);
	}, [onUnlocked]);

	if (offers.length === 0) return null;
	return (
		<ul className="flex w-full max-w-md flex-col gap-2" aria-label={t("offers")}>
			{offers.map((offer) => {
				const price = format.number(Number(offer.amount), { style: "currency", currency: offer.currency });
				return (
					<li key={offer.productId} className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 text-left">
						<div className="flex flex-col gap-0.5">
							<p className="text-3 font-semibold text-text-primary">{offer.name}</p>
							{offer.summary ? <p className="text-2 text-text-secondary">{offer.summary}</p> : null}
						</div>
						{remote ? (
							<button
								type="button"
								className={PRIMARY}
								onClick={() => setBlocked(!openLearnPopup(offer.productId, onUnlocked, source))}
							>
								{host ? (
									<>
										<span className="block text-1 font-normal opacity-80">{host}</span>
										{offer.billing === "monthly" ? t("unlockMonthly", { price }) : t("unlockOnce", { price })}
									</>
								) : (
									t("unlockOnActionEditor", { price: offer.billing === "monthly" ? t("perMonth", { price }) : price })
								)}
							</button>
						) : signedIn ? (
							<button type="button" className={PRIMARY} onClick={() => openCheckoutForProduct(offer.productId)}>
								{offer.billing === "monthly" ? t("unlockMonthly", { price }) : t("unlockOnce", { price })}
							</button>
						) : (
							<a href={guestSignInHref({ next: buyNowPath(offer.productId) ?? undefined, updates: false })} className={`${PRIMARY} text-center`}>
								{t("signInToUnlock", { price: offer.billing === "monthly" ? t("perMonth", { price }) : price })}
							</a>
						)}
					</li>
				);
			})}
			{blocked ? (
				<li role="alert" className="text-2 text-red-11">
					{t("popupBlocked")}
				</li>
			) : null}
		</ul>
	);
}
