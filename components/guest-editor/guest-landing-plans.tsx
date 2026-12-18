"use client";

/**
 * The plan cards on the landing page (guest-landing.tsx): Free, then every
 * plan on sale (none since 2026-12-11, lib/plan/tiers.ts UPGRADE_TIERS), in
 * the reader's language. A client component only so it can
 * share the plan names, taglines and feature lines the upgrade grid reads
 * (components/plan-text.ts); it renders on the server like the page around it,
 * so the copy is still in the HTML.
 */

import { useTranslations } from "use-intl";
import { DevelopedBy } from "@/components/developed-by";
import { usePlanText } from "@/components/plan-text";
import { GUEST_BENEFITS, guestSignInHref } from "@/lib/editor/session";
import { UPGRADE_TIERS } from "@/lib/plan/tiers";
import { UPGRADE_PLAN_PARAM, UPGRADE_PLAN_PATH } from "@/lib/plan/upgrade-link";

/** Keys under `plans.featureUpgrade.guestBenefits`, in the order of GUEST_BENEFITS. */
const GUEST_BENEFIT_KEYS = ["saveAnywhere", "hostedStorage", "ownHighLevel"] as const;

/**
 * A plan's buy button. A visitor here has no account and checkout needs one,
 * so it leads to sign-up and from there to the plan picker with this plan's
 * checkout already open (components/upgrade-plan-from-link.tsx).
 */
function buyHref(productId: string): string {
	return guestSignInHref({ next: `${UPGRADE_PLAN_PATH}?${UPGRADE_PLAN_PARAM}=${productId}` });
}

/** GUEST_BENEFITS in the reader's language (the sign-up prompt's lines), each falling back to its English. */
export function useGuestBenefits(): string[] {
	const t = useTranslations("plans.featureUpgrade.guestBenefits");
	return GUEST_BENEFITS.map((english, i) => {
		const key = GUEST_BENEFITS.length === GUEST_BENEFIT_KEYS.length ? GUEST_BENEFIT_KEYS[i] : undefined;
		if (!key || !t.has(key)) return english;
		return t(key);
	});
}

export function GuestLandingPlans({ signUpHref }: { signUpHref: string }) {
	const t = useTranslations("guest.landing");
	const benefits = useGuestBenefits();
	const plan = usePlanText();

	/** A price label ("$20 / month") with the period set smaller, so it stays on one line in a narrow card. */
	const price = (label: string) => {
		const { amount, period } = plan.price(label);
		return (
			<p className="ael-plan-price">
				{amount}
				{period ? <span>{` ${period}`}</span> : null}
			</p>
		);
	};

	// The fine print is about cancelling a paid plan: none while nothing is on sale.
	const fine = UPGRADE_TIERS.length > 0 ? [t("fineCancel")] : [];

	return (
		<>
			{/* Free alone takes one card up to 420px wide, not a quarter of the row (guest-landing-css.ts). */}
			<div className={UPGRADE_TIERS.length > 0 ? "ael-plans" : "ael-plans ael-plans-one"}>
				<div className="ael-plan">
					<h3>{plan.name("free", "Free")}</h3>
					{price("$0")}
					<p className="ael-plan-tag">{t("freeTag")}</p>
					<ul>
						{GUEST_BENEFITS.map((b, i) => (
							<li key={b}>{benefits[i]}</li>
						))}
					</ul>
					<a className="ael-btn ael-btn-ghost ael-plan-buy" href={signUpHref} rel="nofollow">
						{t("signUpFree")}
					</a>
					<DevelopedBy className="ael-dev" />
				</div>
				{UPGRADE_TIERS.map((tier) => (
					<div className="ael-plan" key={tier.productId}>
						<h3>{plan.name(tier.productId, tier.name)}</h3>
						{price(tier.priceLabel)}
						<p className="ael-plan-tag">{plan.tagline(tier.productId, tier.tagline)}</p>
						<ul>
							{tier.features.map((line) => (
								<li key={line}>{plan.feature(line)}</li>
							))}
						</ul>
						<a className="ael-btn ael-btn-primary ael-plan-buy" href={buyHref(tier.productId)} rel="nofollow">
							{t("buyNow")}
						</a>
					</div>
				))}
			</div>
			{fine.length > 0 ? <p className="ael-fine">{fine.join(" ")}</p> : null}
		</>
	);
}
