import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { BrowserPluginsMeta, browserPluginsForPage } from "@/lib/site/browser-plugins-page";
import { GuestLivePlayer } from "@/src/browser-only";
import { guestEditorEnabled, isActionEditorSurface } from "@/sites";
import { getTranslations } from "@/src/web/intl-server";
import { searchText } from "@/src/search";

/**
 * /guest/live?id=<playlist id>: the player window for a livestream playlist
 * saved in this browser. Everything it plays is read from this browser's own
 * storage by the page (components/guest-editor/guest-live-player.tsx); the
 * server sends the same page to everyone and learns nothing of the playlist.
 * Served wherever the guest editor is, and in the desktop app's bundled copy.
 */
const getGuestLivePage = createServerFn({ method: "GET" })
	.validator((data: { site?: string }) => data)
	.handler(async ({ data }) => {
		const host = getRequestHeader("host") ?? "";
		if (!guestEditorEnabled() || !isActionEditorSurface(host, data.site)) throw notFound();
		const t = await getTranslations("appPages.metadata");
		// Whether the site's owner switched plugins on for its pages: the player then
		// draws the clips a plugin draws. The same answer for every playlist.
		// It reaches the page as the BrowserPluginsMeta tag below; without the tag a
		// player in a browser runs no plugin (packages/actioneditor-editor/services/plugins/player.ts).
		return { title: t("guestLiveTitle"), browserPlugins: await browserPluginsForPage().catch(() => false) };
	});

export const Route = createFileRoute("/guest/live")({
	validateSearch: (search: Record<string, unknown>) => ({
		id: searchText(search.id),
		site: searchText(search.site),
	}),
	// Only `site` goes to the server: the playlist id stays in the browser.
	loaderDeps: ({ search }) => ({ site: search.site }),
	loader: ({ deps }) => getGuestLivePage({ data: { site: deps.site } }),
	head: ({ loaderData }) => ({
		meta: [...(loaderData ? [{ title: loaderData.title }] : []), { name: "robots", content: "noindex, nofollow" }],
	}),
	component: GuestLivePage,
});

function GuestLivePage() {
	const { id } = Route.useSearch();
	const { browserPlugins } = Route.useLoaderData();
	return (
		<div style={{ position: "fixed", inset: 0, margin: 0, background: "#000", overflow: "hidden" }}>
			<BrowserPluginsMeta on={browserPlugins} />
			<GuestLivePlayer playlistId={id ?? null} />
		</div>
	);
}
