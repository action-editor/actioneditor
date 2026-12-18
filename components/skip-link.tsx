"use client";

import { useTranslations } from "use-intl";
import { usePathname } from "@/src/web/navigation";
import { useEffect, useState } from "react";

/**
 * "Skip to main content": the first Tab stop on every page (WCAG 2.4.1).
 * Hidden until focused. It jumps to `#main-content` or `[data-main-content]`
 * when a page marks one (the editor marks its preview area), else to the
 * page's `<main>` / `[role="main"]`, so pages that already have
 * a <main> need nothing. On a page with no such target it renders nothing,
 * rather than a Tab stop that goes nowhere; the target can mount after this
 * (client pages, the editor), so it keeps looking until one appears.
 */
const TARGETS = ["#main-content", "[data-main-content]", "main", '[role="main"]'];

/** The target's fragment, giving it an id and a programmatic focus stop if it lacks them. */
function prepareTarget(): string | null {
	// In priority order, not document order: a page's own #main-content wins over a <main> around it.
	const target = TARGETS.map((s) => document.querySelector<HTMLElement>(s)).find(Boolean);
	if (!target) return null;
	if (!target.id) target.id = "main-content";
	// A <main> or <div> is not focusable by default; -1 lets the jump move
	// focus there (so the next Tab continues from it) without adding a Tab stop.
	if (!target.hasAttribute("tabindex")) {
		target.setAttribute("tabindex", "-1");
		target.setAttribute("data-skip-target", "");
	}
	return `#${target.id}`;
}

export function SkipLink() {
	const t = useTranslations("a11y");
	const pathname = usePathname();
	const [href, setHref] = useState<string | null>(null);

	useEffect(() => {
		void pathname;
		const found = prepareTarget();
		setHref(found);
		if (found) return;
		const observer = new MutationObserver(() => {
			const next = prepareTarget();
			if (!next) return;
			setHref(next);
			observer.disconnect();
		});
		observer.observe(document.body, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [pathname]);

	if (!href) return null;

	return (
		<a
			href={href}
			// The target may have re-mounted since (the editor swaps layouts): mark it again.
			onFocus={() => setHref(prepareTarget() ?? href)}
			className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[2147483647] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-primary-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
		>
			{t("skipToContent")}
		</a>
	);
}
