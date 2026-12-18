"use client";

import { useTranslations } from "use-intl";

/**
 * Monetization → Clipping: outside clipping platforms, by name, each opening
 * its campaign directory.
 */
const CLIPPING_PLATFORMS: { name: string; url: string }[] = [
	{ name: "Clipping.net", url: "https://clipping.net/c/discover" },
	{ name: "Clipster", url: "https://www.clipster.com/discover" },
	{ name: "Reellu", url: "https://reellu.com/clippers.html" },
	{ name: "Content Rewards", url: "https://contentrewards.com/c/discover/clipping" },
	{ name: "ClipFlip", url: "https://www.clipflip.io/creator" },
	{ name: "Vyro", url: "https://vyro.com/campaigns" },
];

export function ClippingPlatformsList() {
	const t = useTranslations("monetization.clipping");
	return (
		<div data-tour="campaigns-panel" className="px-5 pb-5 flex flex-col gap-3">
			<p className="text-11px text-text-muted">
				{t("intro")}
			</p>
			<ul data-clipping-platforms className="flex flex-col gap-1.5">
				{CLIPPING_PLATFORMS.map((p) => (
					<li key={p.url}>
						<a
							href={p.url}
							target="_blank"
							rel="noreferrer"
							className="text-2 text-primary hover:underline"
						>
							{p.name}
						</a>
					</li>
				))}
			</ul>
		</div>
	);
}
