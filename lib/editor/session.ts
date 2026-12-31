/**
 * Who the editor is running for: a signed-in account, or a guest on
 * actioneditor.com with nothing but this browser. Pure and browser-safe: the
 * editor bundle (`packages/actioneditor-editor`) imports this, never a server module.
 *
 * A guest's work stays on the device: media in IndexedDB (`openreel-db`),
 * projects in `openreel-local-projects`, and only a small index plus panel
 * state in localStorage. Every server-backed feature shows a sign-up prompt
 * instead of an upgrade prompt (see `requestSignup` in lib/plan/upgrade-offers.ts).
 */

import { desktopBridge } from "../desktop/bridge";
import { PROJECT_HOME } from "../site/project-home";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { setEditorHost } from "@/packages/editor-host";
import { ACCOUNT_EDITOR_HOST, desktopEditorHost, guestEditorHost } from "./hosts";

export type EditorSessionMode = "guest" | "account";

/** Which site the editor is on (or "embedded" in another site's frame); decides the sign-in links and whether Log out shows. */
export type EditorSurface = "action-editor" | "cra" | "embedded";

let sessionMode: EditorSessionMode = "account";

/**
 * Set once by the editor host from its `guest` prop, before the editor mounts.
 * Installs the matching EditorHost (packages/editor-host) too, so the two
 * never disagree. The desktop app's bundled copy is a guest session with a
 * host of its own.
 */
export function setEditorSessionMode(mode: EditorSessionMode): void {
	sessionMode = mode;
	if (mode === "account") setEditorHost(ACCOUNT_EDITOR_HOST);
	else setEditorHost(isDesktopBuild() ? desktopEditorHost() : guestEditorHost());
}

export function getEditorSessionMode(): EditorSessionMode {
	return sessionMode;
}

/**
 * Who the session is for. Editor code does not branch on this: it asks the
 * group its branch is about through `getEditorHost()` (packages/editor-host),
 * and test/guest-session-ratchet.test.ts keeps the calls at zero. Kept for
 * tests and for the hosts' own wiring.
 */
export function isGuestSession(): boolean {
	return sessionMode === "guest";
}

/** The public site: where the Claude artifact sends someone, and the desktop app until the person chose another site. */
export const ACTION_EDITOR_SITE = PROJECT_HOME;

/**
 * The copy of the editor that ships inside the desktop app and runs with no
 * network (`PUBLIC_DESKTOP=1`, set only by scripts/desktop/build-web.mjs).
 * It is the guest editor with nothing behind it: no accounts, no API. Its
 * sign-up and log-in links lead to the live site, in the same window.
 */
export function isDesktopBuild(): boolean {
	return process.env.PUBLIC_DESKTOP === "1";
}

/** The page the guest editor lives on (actioneditor.com/ rewrites here). */
export const GUEST_EDITOR_PATH = "/guest";

/** localStorage keys. Only small things live here; media never does. */
export const GUEST_PROJECTS_KEY = "ec.guest.projects";
export const GUEST_PANEL_KEY = "ec.guest.panel";
export const GUEST_ID_KEY = "ec.guest.id";

/** Prefix of a template id that lives only in this browser. */
export const LOCAL_TEMPLATE_PREFIX = "local_";

export function isLocalTemplateId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_TEMPLATE_PREFIX);
}

/** Prefix of a pipeline that lives only in this browser (services/local-pipelines.ts). */
export const LOCAL_PIPELINE_PREFIX = "lpipe_";

export function isLocalPipelineId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_PIPELINE_PREFIX);
}

/** Fired after a pipeline saved in this browser is created, changed or copied to an account. */
export const LOCAL_PIPELINES_CHANGED_EVENT = "ec:local-pipelines-changed";

/** Prefix of a livestream playlist that lives only in this browser (services/local-livestreams.ts). */
export const LOCAL_LIVESTREAM_PREFIX = "llive_";

export function isLocalLivestreamId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_LIVESTREAM_PREFIX);
}

/** Fired in the tab that created, changed or deleted a livestream playlist saved in this browser. */
export const LOCAL_LIVESTREAMS_CHANGED_EVENT = "ec:local-livestreams-changed";

/**
 * The player page for a playlist saved in this browser. It reads the playlist
 * and its files from this browser's own storage, so it only plays in the
 * browser (or the desktop app) the playlist was made in.
 */
export function localLivePlayerPath(playlistId: string): string {
	return `/guest/live?id=${encodeURIComponent(playlistId)}`;
}

/**
 * A playlist item's src that names a file under Sources, "This computer"
 * (services/local-sources.ts), instead of a URL.
 */
export const LOCAL_SOURCE_SCHEME = "local-source://";

export function localSourceRef(sourceId: string): string {
	return `${LOCAL_SOURCE_SCHEME}${sourceId}`;
}

/** The "This computer" file id a `local-source://` src names, or null for any other src. */
export function localSourceIdOf(src: string | null | undefined): string | null {
	if (!src || !src.startsWith(LOCAL_SOURCE_SCHEME)) return null;
	const id = src.slice(LOCAL_SOURCE_SCHEME.length).trim();
	return id || null;
}

/**
 * A media src that names a blob in this browser's IndexedDB instead of a URL.
 * Written into a local template on save; resolved back to the blob on open.
 */
export const LOCAL_MEDIA_SCHEME = "local://";

export function localMediaUrl(mediaId: string): string {
	return `${LOCAL_MEDIA_SCHEME}${mediaId}`;
}

/** The blob id a `local://` src names, or null for any other src. */
export function localMediaIdOf(src: string | null | undefined): string | null {
	if (!src || !src.startsWith(LOCAL_MEDIA_SCHEME)) return null;
	const id = src.slice(LOCAL_MEDIA_SCHEME.length).trim();
	return id || null;
}

/** Where the account lands after sign-in, carrying the guest project to offer. */
export function signInNextPath(localProjectId?: string | null): string {
	const params = new URLSearchParams({ from: "guest" });
	if (localProjectId) params.set("project", localProjectId);
	return `/app?${params}`;
}

/** The sign-in start, on the actioneditor.com surface. */
export function guestSignInHref(
	opts: { localProjectId?: string | null; /** Land here instead of the editor. */ next?: string } = {},
): string {
	const params = new URLSearchParams({
		next: opts.next ?? signInNextPath(opts.localProjectId),
		site: "action-editor",
	});
	// The bundled desktop copy has no login of its own: the site the app signs
	// in to does it, in the same window. A project on this computer is not in
	// that site's browser storage, so the hand-off to offer it is left out.
	if (isDesktopBuild()) {
		const online = new URLSearchParams({ next: opts.next ?? "/app", site: "action-editor" });
		return `${desktopBridge()?.site?.current ?? ACTION_EDITOR_SITE}/login?${online}`;
	}
	return `/login?${params}`;
}

/**
 * Opens the live site's recorder for the Claude artifact. The artifact keeps
 * its media in its own browser storage, which no other site can write to, so
 * the recorder takes no sign-in and uploads nothing: it keeps the takes in its
 * tab to be saved to this computer, and the artifact adds the saved files.
 */
export function openArtifactRecorder(modes: string[]): void {
	openLink(`${ACTION_EDITOR_SITE}/recorder?${new URLSearchParams({ modes: modes.join(","), guest: "1", from: "artifact" })}`);
}

/** A link click, not window.open: a sandboxed frame may follow a link to a new tab. */
function openLink(href: string): void {
	if (typeof document === "undefined") return;
	const a = document.createElement("a");
	a.href = href;
	a.target = "_blank";
	a.rel = "noopener";
	document.body.append(a);
	a.click();
	a.remove();
}

/**
 * Where the Claude artifact's page starts after `openEditorAddress` reloads it
 * (read once by src/artifact/main.tsx). Its router keeps the address in
 * memory, since the artifact serves one page and nothing else.
 */
export const ARTIFACT_START_ADDRESS_KEY = "ae.artifact.startAddress";

/**
 * Open another editor address (a template, or the guest editor itself) with a
 * fresh page, as a link would. In the Claude artifact a page load would leave
 * its only page ("not found"), so the address is kept and the page reloaded
 * to start there.
 */
export function openEditorAddress(href: string, opts: { replace?: boolean } = {}): void {
	if (typeof window === "undefined") return;
	if (document.getElementById("claude-artifacts-manifest")) {
		try {
			sessionStorage.setItem(ARTIFACT_START_ADDRESS_KEY, new URL(href, window.location.href).pathname);
		} catch {
			/* starts at the guest editor's latest project instead */
		}
		window.location.reload();
		return;
	}
	if (opts.replace) window.location.replace(href);
	else window.location.href = href;
}

/** True for the guest editor's context: its templates live in this browser, not behind a route. */
export function isGuestEditorContext(context: Pick<MediaEditorContext, "templatesApiBase">): boolean {
	return context.templatesApiBase.startsWith("/api/guest/");
}

/**
 * The guest editor's context. Its template and render bases name no route:
 * they are under /api/guest/, which the guest fetch guard lets through, so a
 * request built from them would reach the server and get a 404. Nothing a
 * guest does builds one. A guest's projects are read and written in this
 * browser (packages/actioneditor-editor/services/local-projects.ts, and for an
 * agent's editor_open and editor_save_template, guest-local-template.ts), and
 * nothing reads browserRenderUrl.
 */
export const GUEST_EDITOR_CONTEXT: MediaEditorContext = {
	templatesApiBase: "/api/guest/templates",
	templatesApiQuery: "",
	browserRenderUrl: "/api/guest/render",
	browserRenderFields: {},
	editorUrlPrefix: GUEST_EDITOR_PATH,
	backUrl: GUEST_EDITOR_PATH,
};

/**
 * Every blank template, signed in or guest. The size is explicit because the
 * two readers disagree without one: pipeline auto-assign files a sizeless edit
 * under 9:16 while the editor opens it at 1920×1080, so a "9:16" template
 * showed a 16:9 canvas.
 */
export const BLANK_TEMPLATE_EDIT: Record<string, unknown> = {
	timeline: { tracks: [] },
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
};

/**
 * What a free account adds over guest mode, in the order the sign-up screens
 * show them (editor/GuestBenefits.tsx, with the two affiliate links). No cloud credits: the Free plan stopped advertising them on
 * 2026-12-11; an install with a
 * backend still meters them (lib/plan/trial-credits.ts).
 */
export const GUEST_BENEFITS: readonly string[] = [
	"Keep track of your work across your devices",
	"Post to your social accounts through your own HighLevel (affiliate link) or Upload-Post (affiliate link) accounts",
];

/** A stable anonymous id for guest analytics. Never sent anywhere else. */
export function guestId(): string {
	if (typeof window === "undefined") return "";
	try {
		const have = window.localStorage.getItem(GUEST_ID_KEY);
		if (have) return have;
		const id = `g_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
		window.localStorage.setItem(GUEST_ID_KEY, id);
		return id;
	} catch {
		return "";
	}
}

/** Whether the guest account panel was closed before (it never re-opens on its own). */
export function guestPanelDismissed(): boolean {
	if (typeof window === "undefined") return true;
	try {
		return Boolean(window.localStorage.getItem(GUEST_PANEL_KEY));
	} catch {
		return true;
	}
}

export function markGuestPanelDismissed(): void {
	try {
		window.localStorage.setItem(GUEST_PANEL_KEY, String(Date.now()));
	} catch {
		/* private mode */
	}
}
