import { siteName } from "@/lib/site/name";
import { siteSettings } from "@/lib/site/settings";

/**
 * GET — the web app manifest when the site has its own icons (/admin → Design):
 * its name, the icons, and the brand colour
 * as the window's colour. Linked from every page by the root route; 404 without
 * icons (the root route links none then).
 */
export async function GET() {
	const design = siteSettings().design;
	const icons = design?.icons;
	if (!icons) return new Response("Not found", { status: 404 });
	const name = siteName();
	const theme = design?.colors.brand ?? design?.colors.accent ?? undefined;
	return new Response(
		JSON.stringify({
			name,
			// Phones show about 12 characters under an icon: whole words that fit, else the first word.
			short_name: shortName(name),
			start_url: "/",
			display: "standalone",
			...(theme ? { theme_color: theme } : {}),
			background_color: design?.colors.page ?? "#ffffff",
			icons: [
				{ src: icons.png192, sizes: "192x192", type: "image/png" },
				{ src: icons.png512, sizes: "512x512", type: "image/png" },
				{ src: icons.png512, sizes: "512x512", type: "image/png", purpose: "maskable" },
			],
		}),
		{ headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=300" } },
	);
}

function shortName(name: string): string {
	if (name.length <= 12) return name;
	const words = name.split(/\s+/);
	let out = words[0] ?? name;
	for (const w of words.slice(1)) {
		if (`${out} ${w}`.length > 12) break;
		out = `${out} ${w}`;
	}
	return out.slice(0, 12);
}
