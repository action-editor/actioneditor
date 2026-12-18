import { createFileRoute } from "@tanstack/react-router";
import { GhlSettingsPage } from "@/src/browser-only";
import { ghlSearch } from "@/src/screens/ext";

/**
 * /ext/settings: HighLevel's settings page, where a person signs in. It is
 * not behind the editor gate, and reads everything itself in the browser.
 */
export const Route = createFileRoute("/ext/settings")({
	validateSearch: ghlSearch,
	component: GhlSettingsRoute,
});

function GhlSettingsRoute() {
	return <GhlSettingsPage />;
}
