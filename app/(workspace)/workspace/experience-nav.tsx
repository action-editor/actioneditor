"use client";

import Link from "@/src/web/link";
import { usePathname } from "@/src/web/navigation";

const LINKS = [
	{ segment: "media", label: "Media Editor" },
	{ segment: "integrations", label: "Integrations" },
] as const;

export function ExperienceNav() {
	const pathname = usePathname();
	const base = `/app`;

	return (
		<nav className="flex flex-wrap gap-2 border-b border-gray-a4 pb-4 mb-6" aria-label="Experience sections">
			{LINKS.map(({ segment, label }) => {
				const href = `${base}/${segment}`;
				// `/app` alone is the media home.
				const here = pathname === "/app" ? "/app/media" : pathname;
				const active = here === href || here.startsWith(`${href}/`);
				return (
					<Link
						key={segment}
						href={href}
						className={`text-3 px-3 py-1.5 rounded-md transition-colors ${
							active ? "bg-gray-a4 text-gray-12 font-medium" : "text-gray-11 hover:bg-gray-a3 hover:text-gray-12"
						}`}
					>
						{label}
					</Link>
				);
			})}
		</nav>
	);
}
