import { createFileRoute } from "@tanstack/react-router";
import { WpEditorSpike } from "@/integrations/wordpress/host";
import { requireHostSurface } from "@/src/screens/host-surface";

/**
 * The transport check for the WordPress host surface: lists a site's Media
 * Library, reads a file, saves one back and uploads a test file of any size,
 * with the timings. Opened with the same address fragment as /host/editor
 * (change the path of a launch address). For testing browsers and hosts; not
 * linked from anywhere, and absent in production.
 */
export const Route = createFileRoute("/host/check")({
	loader: () => requireHostSurface(),
	head: () => ({
		meta: [{ title: "Action Editor for WordPress: transport check" }, { name: "robots", content: "noindex" }],
	}),
	component: WpEditorSpike,
});
