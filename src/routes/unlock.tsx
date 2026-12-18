import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { unlockProductParam } from "@/lib/learn/types";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";
import "@/app/theme/marketing.css";

/**
 * /unlock?product=access_<id>: paying for one of this site's access products in
 * a popup another site opened. The
 * member arrives signed in from linking their account (/api/ae/link/start on
 * that site); the checkout opens at once, and once paid the window closes, so
 * the page behind reads its locks again.
 */
export const Route = createFileRoute("/unlock")({
	validateSearch: (search: Record<string, unknown>) => ({
		product: typeof search.product === "string" ? search.product : undefined,
	}),
	component: UnlockPage,
});

function UnlockPage() {
	const t = useTranslations("access");
	const product = unlockProductParam(Route.useSearch().product);
	const [done, setDone] = useState(false);

	useEffect(() => {
		if (!product) return;
		// The checkout host (root layout) starts listening in its own effect; give it a moment.
		const timer = window.setTimeout(() => openCheckoutForProduct(product), 400);
		const onPaid = () => {
			setDone(true);
			window.setTimeout(() => window.close(), 1500);
		};
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, onPaid);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, onPaid);
		};
	}, [product]);

	return (
		<main className="cra-container mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-6 text-center antialiased">
			<h1 className="text-7 font-extrabold text-gray-12">{t("unlockPageTitle")}</h1>
			{!product ? (
				<p className="text-3 text-gray-11">{t("unlockPageMissing")}</p>
			) : done ? (
				<p role="status" className="text-3 text-gray-11">
					{t("unlockPageDone")}
				</p>
			) : (
				<>
					<p className="text-3 text-gray-11">{t("unlockPageIntro")}</p>
					<button
						type="button"
						onClick={() => openCheckoutForProduct(product)}
						className="rounded-xl bg-indigo-9 px-5 py-2.5 text-2 font-bold text-white hover:bg-indigo-10"
					>
						{t("unlockPageOpen")}
					</button>
				</>
			)}
			<button type="button" onClick={() => window.close()} className="text-2 text-gray-11 underline hover:text-gray-12">
				{t("unlockPageClose")}
			</button>
		</main>
	);
}
