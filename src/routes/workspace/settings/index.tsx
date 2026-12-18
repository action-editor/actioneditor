import { createFileRoute, redirect } from "@tanstack/react-router";
import { StorageConnectDone } from "@/components/storage-connect-done";
import { settingsForward } from "@/lib/account/settings-forward";

/**
 * /app/settings: not a page any more (lib/account/settings-forward.ts). A
 * person's own settings are in the editor's Settings and the owner's under
 * /admin. This forwards to the editor with Settings open; only a storage
 * sign-in's own tab stops here, to report its result and close.
 */
export const Route = createFileRoute("/workspace/settings/")({
	beforeLoad: ({ location }) => {
		const to = settingsForward(new URLSearchParams(location.searchStr));
		if (to.kind === "redirect") throw redirect({ href: to.href });
	},
	component: StorageConnectDone,
});
