/**
 * WordPress's public surface in the browser: the pages a WordPress site opens (/host/editor and the
 * transport check at /host/check). Browser-safe: it reaches the site's own REST routes and this
 * app's /api/hosts routes over fetch, never server modules. The editor itself never imports this:
 * the /host/editor page installs what the site adds as the editor's external host
 * (packages/editor-host, ./components/external-host.ts).
 */
export { WpEditorPage } from "./components/wp-editor-page";
export { WpEditorSpike } from "./components/wp-editor-spike";
