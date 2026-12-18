import { createFileRoute } from "@tanstack/react-router";
import { ComingSoonClient } from "@/app/(marketing)/coming-soon/coming-soon-client";
import { headFromMetadata } from "@/src/web/metadata";
import { googleFontLinks } from "@/src/font-links";
import "@/app/(marketing)/coming-soon/styles.css";

/** /coming-soon: the early-access page of Content Rewards AI. */
export const Route = createFileRoute("/coming-soon")({
	head: () => {
		const head = headFromMetadata({
			title: "Content Rewards AI — Coming Soon",
			description:
				"Something powerful is coming. AI-powered video creation, automated clipping campaigns, and monetization — all in one platform. Sign up for early access.",
		});
		return {
			meta: head.meta,
			// Load Google Fonts
			links: [...head.links, ...googleFontLinks("family=Inter:wght@300;400;600;700&family=Playfair+Display:wght@700")],
		};
	},
	component: ComingSoonClient,
});
