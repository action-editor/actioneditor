"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@actioneditor/ui";
import { useFormatter, useTranslations } from "use-intl";
import { CreditPackOffers } from "@/components/credit-pack-offers";
import { useEffect, useState } from "react";
import { DevelopedBy } from "@/components/developed-by";
import { priceLine, usePlanText } from "@/components/plan-text";
import { GUEST_BENEFITS, guestSignInHref } from "@/lib/editor/session";
import { logGuestEvent } from "@/lib/guest/events";
import type { Feature } from "@/lib/plan/grants";
import {
	ENTITLEMENTS_CHANGED_EVENT,
	FEATURE_COPY,
	logUpgradeEvent,
	SIGNUP_COPY,
	TRIAL_COPY,
	type UpgradeRequest,
	upgradeOffersForFeature,
	upgradeOffersForSocial,
	upgradeOffersForStorage,
} from "@/lib/plan/upgrade-offers";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { OwnHighLevelPitch } from "@/packages/actioneditor-editor/editor/OwnHighLevelPitch";

type RefreshState = "idle" | "checking" | "unlocked" | "still-locked" | "error";

/** Keys under `plans.featureUpgrade.guestBenefits`, in the order of GUEST_BENEFITS. */
const GUEST_BENEFIT_KEYS = ["saveAnywhere", "hostedStorage", "ownHighLevel"] as const;

/** The upgrade prompt for one locked feature. Loaded only once a prompt opens. */
export default function FeatureUpgradeDialog({
	feature,
	trial,
	storage,
	social,
	signup,
	onClose,
}: {
	feature: Feature;
	/** Set when this opened because the free trial credits ran out. */
	trial?: UpgradeRequest["trial"];
	/** Set when this opened because storage is full: plans with more room. */
	storage?: UpgradeRequest["storage"];
	/** Set when the plan's social account limit is reached. */
	social?: UpgradeRequest["social"];
	/** Set for a guest: ask for a free account first, with the plans under it. */
	signup?: UpgradeRequest["signup"];
	onClose: () => void;
}) {
	const [refresh, setRefresh] = useState<RefreshState>("idle");
	const [plansOpen, setPlansOpen] = useState(false);
	const t = useTranslations("plans.featureUpgrade");
	const format = useFormatter();
	const plan = usePlanText();
	const has = (key: string) => t.has(key as never);
	const get = (key: string, values?: Record<string, string | number>) => t(key as never, values as never);
	// FEATURE_COPY's English, in the reader's language where there is a key.
	const featureCopy = {
		title: has(`featureCopy.${feature}.title`) ? get(`featureCopy.${feature}.title`) : FEATURE_COPY[feature].title,
		body: has(`featureCopy.${feature}.body`) ? get(`featureCopy.${feature}.body`) : FEATURE_COPY[feature].body,
	};
	// A guest's prompt can name what they asked for ("API keys") in place of the feature.
	const copy = signup?.title ? { ...featureCopy, title: signup.title } : featureCopy;
	/** "1.2 GB" / "500 MB", with the number in the reader's locale. */
	const storageSize = (n: number) =>
		n >= 1024 ** 3
			? `${format.number(n / 1024 ** 3, { maximumFractionDigits: 1 })} GB`
			: `${format.number(Math.round(n / 1024 ** 2))} MB`;
	/** "They reset on Nov 14." in the reader's language, or nothing. */
	const resetSentence = (resetsAt: string | null | undefined) => {
		if (!resetsAt) return "";
		const at = new Date(resetsAt.length === 10 ? `${resetsAt}T12:00:00Z` : resetsAt);
		if (Number.isNaN(at.getTime())) return "";
		return t("trialResets", { date: format.dateTime(at, { month: "short", day: "numeric", timeZone: "UTC" }) });
	};
	const trialLine = (tr: NonNullable<typeof trial>) => {
		const credits = has(`trialCredits.${tr.bucket}`) ? get(`trialCredits.${tr.bucket}`) : TRIAL_COPY[tr.bucket];
		const used = t(tr.bucket === "director_revision" ? "trialUsed" : "trialUsedMonthly", { credits });
		return [used, resetSentence(tr.resetsAt)].filter(Boolean).join(" ");
	};
	const guestBenefit = (english: string, i: number) => {
		const key = GUEST_BENEFITS.length === GUEST_BENEFIT_KEYS.length ? GUEST_BENEFIT_KEYS[i] : undefined;
		if (!key || !has(`guestBenefits.${key}`)) return english;
		return get(`guestBenefits.${key}`);
	};
	const signupCopy = (reason: keyof typeof SIGNUP_COPY) =>
		has(`signupCopy.${reason}`) ? get(`signupCopy.${reason}`) : SIGNUP_COPY[reason];
	const offers = storage
		? upgradeOffersForStorage(storage.maxBytes)
		: social
			? upgradeOffersForSocial(social.limit)
			: upgradeOffersForFeature(feature);
	const bucket = trial?.bucket;
	/** Nothing on sale for this (lib/plan/tiers.ts UPGRADE_TIERS): no cards, no checkout, no "check again". */
	const noOffers = offers.length === 0;

	useEffect(() => {
		if (signup) logGuestEvent("signup_prompt_shown", { feature, reason: signup.reason });
		else logUpgradeEvent("upgrade_prompt_shown", { feature, bucket });
	}, [feature, bucket, signup]);

	if (signup) {
		return (
			<Dialog open onOpenChange={(open) => !open && onClose()}>
				<DialogContent
					data-signup-prompt={signup.reason}
					className="sm:max-w-xl max-h-[85vh] bg-background flex flex-col overflow-y-auto"
				>
					<DialogHeader>
						<DialogTitle>{t("signupTitle", { title: copy.title })}</DialogTitle>
						<DialogDescription>
							{/* A cloud detail already says it runs on our servers and needs an account. */}
							{signup.detail && signup.reason === "cloud"
								? signup.detail
								: `${signup.detail ? `${signup.detail} ` : ""}${signupCopy(signup.reason)}`}
						</DialogDescription>
					</DialogHeader>
					<ul className="list-disc pl-5 text-2 text-text-secondary flex flex-col gap-1">
						{GUEST_BENEFITS.map((b, i) => (
							<li key={b}>{guestBenefit(b, i)}</li>
						))}
					</ul>
					<div className="flex flex-wrap items-center gap-3">
						<a
							href={guestSignInHref()}
							onClick={() => logGuestEvent("signup_prompt_clicked", { feature, reason: signup.reason })}
							className="text-2 px-4 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 font-semibold"
						>
							{t("signUpFree")}
						</a>
						<a
							href={guestSignInHref({ updates: false })}
							className="text-2 px-4 py-2 rounded-md border border-border text-text-primary hover:bg-background-secondary"
						>
							{t("logIn")}
						</a>
						<button
							type="button"
							onClick={onClose}
							className="text-1 text-text-muted underline hover:no-underline"
						>
							{t("keepEditingAsGuest")}
						</button>
					</div>
					<DevelopedBy className="self-start text-text-primary" />
					{noOffers ? null : (
						<button
							type="button"
							onClick={() => setPlansOpen((v) => !v)}
							className="self-start text-1 text-text-muted underline hover:no-underline"
						>
							{plansOpen ? t("hidePaidPlans") : t("seePaidPlans")}
						</button>
					)}
					{plansOpen && !noOffers ? (
						<ul className="grid gap-3 sm:grid-cols-2">
							{offers.map((offer) => (
								<li
									key={offer.productId}
									data-product-id={offer.productId}
									className="flex flex-col gap-2 rounded-lg border border-border bg-background-secondary p-3"
								>
									<p className="text-2 font-semibold text-text-primary">
										{plan.offerName(offer.productId, offer.name)}
									</p>
									<p className="text-2 text-text-primary">{priceLine(plan.price(offer.priceLabel))}</p>
									<p className="text-1 text-text-muted">{plan.tagline(offer.productId, offer.tagline)}</p>
								</li>
							))}
						</ul>
					) : null}
				</DialogContent>
			</Dialog>
		);
	}

	const checkPlan = async () => {
		setRefresh("checking");
		try {
			const res = await fetch("/api/entitlements/refresh", { method: "POST" });
			const body = (await res.json()) as { features?: string[] };
			if (!res.ok || !Array.isArray(body.features)) throw new Error();
			// Open editors re-read their locks from this.
			window.dispatchEvent(
				new CustomEvent(ENTITLEMENTS_CHANGED_EVENT, { detail: { features: body.features } }),
			);
			// A storage upgrade adds room, not a feature: say to try again either way.
			setRefresh(storage || social || body.features.includes(feature) ? "unlocked" : "still-locked");
		} catch {
			setRefresh("error");
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="sm:max-w-3xl max-h-[85vh] bg-background flex flex-col overflow-y-auto">
				<DialogHeader>
					<DialogTitle>
						{t(noOffers ? "notOfferedTitle" : "upgradeTitle", {
							title: storage ? t("moreStorage") : social ? t("moreSocialAccounts") : copy.title,
						})}
					</DialogTitle>
					<DialogDescription>
						{social
							? social.limit === 0
								? t(noOffers ? "socialNotOffered" : "socialNeedsPlan")
								: social.platform
									? t("socialLimitPlatform", { used: social.used, limit: social.limit, platform: social.platform })
									: t("socialLimit", { used: social.used, limit: social.limit })
							: storage
							? t(noOffers ? "storageFullNoPlans" : "storageFull", {
									used: storageSize(storage.usedBytes),
									max: storageSize(storage.maxBytes),
								})
							: [trial ? trialLine(trial) : "", copy.body].filter(Boolean).join(" ")}
					</DialogDescription>
				</DialogHeader>
				{social ? <OwnHighLevelPitch signedIn /> : null}
				{/* Cloud work a plan would cover can also run on bought credits (Admin → Access credit packs). */}
				{!storage && !social && (feature === "comfy" || feature === "cloud_compute") ? <CreditPackOffers /> : null}
				{noOffers ? null : (
					<ul className="grid gap-3 sm:grid-cols-2">
						{offers.map((offer) => (
							<li
								key={offer.productId}
								data-product-id={offer.productId}
								className="flex flex-col gap-3 rounded-lg border border-border bg-background-secondary p-4"
							>
								<div>
									<p className="text-2 font-semibold text-text-primary">
										{plan.offerName(offer.productId, offer.name)}
									</p>
									<p className="text-3 font-semibold text-text-primary mt-1">
										{priceLine(plan.price(offer.priceLabel))}
									</p>
									<p className="text-1 text-text-muted mt-1">{plan.tagline(offer.productId, offer.tagline)}</p>
								</div>
								<ul className="text-1 text-text-secondary flex flex-col gap-1 list-disc pl-4">
									{offer.features.map((f) => (
										<li key={f}>{plan.feature(f)}</li>
									))}
								</ul>
								<button
									type="button"
									onClick={() => {
										logUpgradeEvent("upgrade_prompt_clicked", { feature, bucket, productId: offer.productId });
										openCheckoutForProduct(offer.productId);
									}}
									className="mt-auto w-full text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80"
								>
									{t("choose")}
								</button>
							</li>
						))}
					</ul>
				)}
				{noOffers ? null : (
					<div className="flex flex-wrap items-center gap-3 text-1 text-text-muted">
						<button
							type="button"
							onClick={() => void checkPlan()}
							disabled={refresh === "checking"}
							className="underline hover:no-underline disabled:opacity-50"
						>
							{refresh === "checking" ? t("checkingPlan") : t("checkAgain")}
						</button>
						{refresh === "unlocked" ? (
							<span className="text-green-11">{t("unlocked")}</span>
						) : null}
						{refresh === "still-locked" ? (
							<span>{t("stillLocked")}</span>
						) : null}
						{refresh === "error" ? <span>{t("checkError")}</span> : null}
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
