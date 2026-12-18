import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Suspense } from "react";
import { useTranslations } from "use-intl";
import { ObsPlaylistPlayer } from "@/app/(embeds)/live/obs/player/obs-playlist-player";
import { BrowserPluginsMeta, browserPluginsForPage } from "@/lib/site/browser-plugins-page";
import { searchText } from "@/src/search";

/**
 * Whether the site's owner switched plugins on for its pages: the player then
 * draws the clips a plugin draws (packages/actioneditor-editor/services/plugins/player.ts).
 * The token is not sent: this is the same answer for every playlist.
 * The answer reaches the page as the BrowserPluginsMeta tag below; a player
 * route without the tag runs no plugin in a browser.
 */
const getObsPlayerPage = createServerFn({ method: "GET" }).handler(async () => ({
	browserPlugins: await browserPluginsForPage().catch(() => false),
}));

/**
 * /live/obs/player?ot=<token>: a playlist playing in OBS. The token in the
 * address is all the page has; the player trades it for the playlist itself.
 */
export const Route = createFileRoute("/live/obs/player")({
	validateSearch: (search: Record<string, unknown>) => ({
		ot: searchText(search.ot),
	}),
	loader: () => getObsPlayerPage(),
	component: ObsPlayerPage,
});

function ObsPlayerPage() {
	const t = useTranslations("appPages.obsPlayer");
	const { ot } = Route.useSearch();
	const { browserPlugins } = Route.useLoaderData();
	if (!ot) {
		return <div style={{ color: "#fff", fontFamily: "sans-serif", padding: 24 }}>{t("missingToken")}</div>;
	}
	return (
		<>
			<BrowserPluginsMeta on={browserPlugins} />
			<Suspense fallback={null}>
				<ObsPlaylistPlayer initialOt={ot} />
			</Suspense>
		</>
	);
}
