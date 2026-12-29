/** Beside starting a plan: that the site researches everybody's first one for nothing (lib/business/client-plan-store.ts claudeFor), or what an account is good for. Nothing to say to someone who is signed in and had theirs. */

import { useTranslations } from "use-intl";
import { planSignUpHref } from "@/lib/pages/plan-browser";
import type { StartOffer } from "@/src/screens/shared-plan-server";

export function PlanOffer({ offer, path }: { offer: StartOffer; /** Where signing up comes back to. */ path: string }) {
	const t = useTranslations("publicPages.planIndex.offer");
	if (offer.signedIn && !offer.free) return null;
	return (
		<div className="mt-6 space-y-2 border-t border-gray-5 pt-6 text-2 text-gray-12" data-plan-offer>
			<p>{t(!offer.free ? "why" : offer.signedIn ? "freeMember" : "free")}</p>
			{offer.signedIn ? null : (
				<a className="inline-block font-semibold text-gray-12 underline underline-offset-2" href={planSignUpHref(path)}>
					{t("signUp")}
				</a>
			)}
		</div>
	);
}
