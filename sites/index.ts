/**
 * The site this project serves (one site per project: actioneditor.com). Core reaches the site only
 * through this file: proxy.ts for the front door, the layouts for metadata and the login handoff,
 * the editor for site-wide switches. Client-safe: it reads only PUBLIC_* settings and the
 * site's own data.
 */
export {
	actionEditorReturnOrigin,
	agentBridgeEnabled,
	frontDoorPath,
	guestEditorEnabled,
	isActionEditorHost,
	isActionEditorSurface,
	siteOwnHosts,
} from "./action-editor/host";
export { site } from "./action-editor/site";
