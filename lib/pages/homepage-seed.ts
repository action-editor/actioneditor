/**
 * The starter homepage: what "/" shows on a site whose owner has saved none
 * for the reader's language (and what "Go back to the starter page" in /admin
 * returns to). Short on purpose, with the site's own name and nobody's
 * marketing: every site writes its homepage in /admin → Pages, and
 * actioneditor.com's is saved in its own database like any other.
 *
 * Its text is `guest.landing` in the reader's language. `t` reads a key under
 * it: use-intl's translator in a page, or a lookup in one language's messages
 * on the server (lib/pages/store.ts, for /admin).
 *
 * The block ids are fixed, so a saved homepage made from the starter keeps them.
 */

import type { PageBlock } from "./types";

/** `name`: the site's, for the header and the headline. `supportEmail`: the footer's Contact support address; null leaves the link out. */
export function homepageSeed(t: (key: string) => string, { name, supportEmail }: { name: string; supportEmail: string | null }): PageBlock[] {
	return [
		{
			id: "header",
			type: "header",
			props: { logo: "", logoAlt: name, links: [], signUpLabel: t("signUpFree"), openLabel: t("openEditor") },
		},
		{
			id: "hero",
			type: "hero",
			props: {
				eyebrow: t("eyebrow"),
				headline: name,
				lead: t("lead"),
				openLabel: t("openEditor"),
				signUpLabel: t("signUpFree"),
				note: t("note"),
				picture: "",
				shotAlt: "",
			},
		},
		{
			id: "editor",
			type: "editor",
			props: { liveNote: t("liveNote"), fullScreenLabel: t("openFullScreen"), stageLabel: t("stageLabel") },
		},
		{
			id: "plans",
			type: "plans",
			props: { title: t("plansTitle"), sub: t("plansSub"), subNoPlans: t("plansSubFree") },
		},
		{
			id: "end",
			type: "cta",
			props: { title: t("endTitle"), sub: t("endSub"), openLabel: t("openEditor"), signUpLabel: t("signUpFree") },
		},
		{
			id: "footer",
			type: "footer",
			props: {
				links: [
					...(supportEmail ? [{ label: t("contactSupport"), href: `mailto:${supportEmail}` }] : []),
					{ label: t("privacy"), href: "/privacy" },
					{ label: t("licenses"), href: "/licenses" },
				],
				note: "",
			},
		},
	];
}
