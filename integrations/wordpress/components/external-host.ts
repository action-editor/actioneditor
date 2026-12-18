import type { EditorHostExternal } from "@/packages/editor-host";
import { WORDPRESS_HOST_APP_ID } from "../index";
import { saveExportToWp } from "../host/host-session";
import type { WpProjectSync } from "../host/project-sync";
import { WpAccountPanel } from "./wp-account";
import { WpMediaSource } from "./wp-media-source";

/**
 * What a WordPress site adds to the editor, as the editor asks for it (packages/editor-host,
 * `getExternalHost()`): the site's name, exports saved to its Media Library, its account panel and
 * media, and projects kept on the site. Installed by the /host/editor page once the site answered.
 */
export function wordpressExternalHost(args: { site: string; sync: WpProjectSync }): EditorHostExternal {
	return {
		app: WORDPRESS_HOST_APP_ID,
		label: args.site,
		saveExport: saveExportToWp,
		AccountPanel: WpAccountPanel,
		MediaSource: WpMediaSource,
		projects: args.sync,
	};
}
