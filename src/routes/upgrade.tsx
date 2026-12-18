import { publicSite } from "@/lib/site/public-site";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { BillingPanel } from "@/components/billing-panel";
import { UpgradePlanFromLink } from "@/components/upgrade-plan-from-link";
import { UpgradePlanGrid } from "@/components/upgrade-plan-grid";
import { plansOnSale } from "@/lib/plan/tiers";
import "@/app/theme/marketing.css";

/**
 * Plan picker for people who cannot open the editor (expired trial).
 * Lives at the root so it is not wrapped in the signed-in app's layout, which
 * calls `requireExperienceContext`.
 *
 * The buttons open the checkout sheet (every payment method that is on:
 * PayPal, USDC, …), and the account's billing sits below the grid at
 * `#billing`.
 */
export const Route = createFileRoute("/upgrade")({
	component: UpgradePage,
});

function UpgradePage() {
	const t = useTranslations("appPages.upgrade");
	// Nothing on sale since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS): the Free card, and billing for an old plan.
	const onSale = plansOnSale();
	return (
		<div className="cra-container min-h-screen antialiased">
			<header className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-5 sm:px-6">
				<a href="/" aria-label="Action Editor">
					{/* biome-ignore lint/performance/noImgElement: the landing page's 328px logo, twice the size it is shown at */}
					<img src="/landing/logo.webp" alt="Action Editor" width={328} height={60} className="h-ui-30 w-auto dark:hidden" />
					{/* biome-ignore lint/performance/noImgElement: the same logo for the dark theme */}
					<img
						src="/action-editor-logo-dark.png"
						alt="Action Editor"
						width={1006}
						height={184}
						className="hidden h-ui-30 w-auto dark:block"
					/>
				</a>
				<a
					href="/app"
					className="rounded-xl border border-gray-7 bg-gray-1 px-4 py-2 text-2 font-semibold text-gray-12 hover:bg-gray-3"
				>
					{t("openEditor")}
				</a>
			</header>
			<main className="mx-auto max-w-6xl px-4 pb-20 pt-8 sm:px-6 sm:pt-12">
				<div className="mx-auto mb-12 max-w-2xl text-center">
					<span className="inline-block rounded-full bg-indigo-3 px-3 py-1 text-1 font-bold uppercase tracking-wider text-indigo-11">
						{t("eyebrow")}
					</span>
					<h1 className="mt-4 text-9 font-extrabold tracking-tight text-gray-12 md:text-display-1">{t(onSale ? "title" : "titleNone")}</h1>
					<p className="mt-4 text-4 text-gray-11">{t(onSale ? "intro" : "introNone")}</p>
				</div>
				<UpgradePlanGrid tone="light" />
				<UpgradePlanFromLink />
				{onSale ? (
					<p className="mt-6 text-center text-2 text-gray-11">{t("cancelNote")}</p>
				) : null}
				<section id="billing" className="mt-12 scroll-mt-8">
					<BillingPanel tone="light" />
				</section>
				<p className="mt-8 text-center text-2 text-gray-11">
					{t("alreadyPaid")}{" "}
					<a href="/login?next=/upgrade" className="font-semibold text-indigo-11 hover:text-indigo-11">
						{t("logIn")}
					</a>
					{publicSite().supportEmail ? (
						<>
							<span className="mx-2 text-gray-8">·</span>
							<a href={`mailto:${publicSite().supportEmail}`} className="hover:text-gray-12">
								{t("contactSupport")}
							</a>
						</>
					) : null}
					<span className="mx-2 text-gray-8">·</span>
					<a href="/privacy" className="hover:text-gray-12">
						{t("privacy")}
					</a>
					<span className="mx-2 text-gray-8">·</span>
					<a href="/licenses" className="hover:text-gray-12">
						{t("licenses")}
					</a>
				</p>
			</main>
		</div>
	);
}
