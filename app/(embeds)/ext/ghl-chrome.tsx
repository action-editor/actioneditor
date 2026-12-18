"use client";

import Link from "@/src/web/link";
import { usePathname, useSearchParams } from "@/src/web/navigation";
import { ghlContextQs } from "@/lib/ghl/ext-helpers";

function tabHref(
	path: string,
	sp: URLSearchParams,
	extra?: { inspiration?: string },
): string {
	return `${path}${ghlContextQs({
		location_id: sp.get("location_id") || sp.get("locationId") || "",
		company_id: sp.get("company_id") || sp.get("companyId") || "",
		inspiration: extra?.inspiration,
	})}`;
}

export function GhlChrome() {
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const inspirationOn =
		searchParams.get("inspiration") === "1" &&
		pathname.startsWith("/ext/media");
	const tabs = [
		{
			label: "Settings",
			href: tabHref("/ext/settings", searchParams),
			active: pathname.startsWith("/ext/settings"),
		},
		{
			label: "Editor",
			href: tabHref("/ext/media", searchParams),
			active: pathname.startsWith("/ext/media") && !inspirationOn,
		},
		{
			label: "Research",
			href: tabHref("/ext/media", searchParams, { inspiration: "1" }),
			active: inspirationOn,
		},
	];

	return (
		<nav
			className="light"
			aria-label="HighLevel"
			style={{
				display: "flex",
				alignItems: "center",
				gap: 4,
				padding: "6px 10px",
				borderBottom: "1px solid var(--gray-4)",
				background: "var(--gray-1)",
				fontFamily: "var(--font-ui)",
				flexShrink: 0,
			}}
		>
			{tabs.map((tab) => (
				<Link
					key={tab.label}
					href={tab.href}
					style={{
						padding: "6px 12px",
						borderRadius: "var(--radius-4)",
						fontSize: "var(--font-size-13px)",
						fontWeight: tab.active ? 650 : 500,
						textDecoration: "none",
						color: tab.active ? "var(--gray-12)" : "var(--gray-11)",
						background: tab.active ? "var(--gray-3)" : "transparent",
					}}
				>
					{tab.label}
				</Link>
			))}
		</nav>
	);
}
