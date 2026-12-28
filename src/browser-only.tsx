/**
 * The parts of the app that only ever do anything in the browser: the editor,
 * in-browser AI, the relay that claims work for this tab, the Available/Busy
 * bar and the tours.
 *
 * Routes import them from here. Each is loaded in the browser only, so the
 * server neither draws it (the editor's own HTML was one line until its
 * JavaScript ran anyway) nor carries its code: the editor and the AI, video
 * and document libraries behind it are most of what would otherwise be in the
 * server bundle (src/web/vite-client-only.ts leaves them out).
 *
 * The pages further down are here for the same reason, and a second one:
 * each imports the editor's stores, which make a project (and so a random
 * id) as they load. A Workers-style host refuses that outside a request, so
 * drawing these pages on the server failed there. None is a page a search
 * engine or a link preview reads: its title still comes from the route.
 */
import dynamic from "@/src/web/dynamic";

export const OpenReelEditorHost = dynamic(
	() =>
		import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host").then((m) => m.OpenReelEditorHost),
	{ ssr: false },
);

export const McpRelayMount = dynamic(
	() => import("@/app/(workspace)/workspace/mcp-relay-mount").then((m) => m.McpRelayMount),
	{ ssr: false },
);

export const BrowserAiBoot = dynamic(
	() => import("@/packages/actioneditor-editor/components/browser-ai/BrowserAiBoot").then((m) => m.BrowserAiBoot),
	{ ssr: false },
);

export const AutomationStatusBar = dynamic(
	() => import("@/app/(workspace)/workspace/automation-status-bar").then((m) => m.AutomationStatusBar),
	{ ssr: false },
);

export const ExperienceTourProvider = dynamic(
	() => import("@/app/(workspace)/workspace/tour-provider").then((m) => m.ExperienceTourProvider),
	{ ssr: false },
);

/** /worker: the page a worker box's Chrome holds open. */
export const WorkerBoot = dynamic(() => import("@/app/(embeds)/worker/worker-boot").then((m) => m.WorkerBoot), {
	ssr: false,
});

export const WorkerPlannerMount = dynamic(
	() => import("@/app/(embeds)/worker/worker-planner-mount").then((m) => m.WorkerPlannerMount),
	{ ssr: false },
);

/** The same on a machine's main page, which opens another pipeline when a run of it comes. */
export const WorkerPlannerHost = dynamic(
	() => import("@/app/(embeds)/worker/worker-planner-host").then((m) => m.WorkerPlannerHost),
	{ ssr: false },
);

/** The hidden page that holds one editor session (a tab's or a box's). */
export const EditorSessionBoot = dynamic(
	() =>
		import("@/app/(workspace)/workspace/media/editor-session/editor-session-boot").then((m) => m.EditorSessionBoot),
	{ ssr: false },
);

/** /ext/settings: HighLevel's settings page. It reads everything itself in the browser. */
export const GhlSettingsPage = dynamic(() => import("@/app/(embeds)/ext/settings/page"), { ssr: false });

/** /connect/<account id>: connecting social accounts. */
export const ConnectSocialsPage = dynamic(() => import("@/app/(auth)/connect/[userId]/page"), { ssr: false });

/** /social/<id>: a shared social plan, and the password form in front of a locked one. */
export const SocialClient = dynamic(
	() => import("@/app/(shared)/social/[socialId]/social-client").then((m) => m.SocialClient),
	{ ssr: false },
);

export const PlanPasswordForm = dynamic(
	() => import("@/app/(shared)/social/[socialId]/social-client").then((m) => m.PlanPasswordForm),
	{ ssr: false },
);

/** /host/editor: the editor inside WordPress. */
export const WpEditorPage = dynamic(() => import("@/integrations/wordpress/host").then((m) => m.WpEditorPage), {
	ssr: false,
});

/** /recorder: the recording pop-out. */
export const RecorderPage = dynamic(() => import("@/app/(embeds)/recorder/page"), { ssr: false });

/** /guest/live: a guest's livestream player. */
export const GuestLivePlayer = dynamic(
	() => import("@/components/guest-editor/guest-live-player").then((m) => m.GuestLivePlayer),
	{ ssr: false },
);

/** /upload: the login-free upload page. */
export const UploadClient = dynamic(() => import("@/app/(shared)/upload/upload-client").then((m) => m.UploadClient), {
	ssr: false,
});

/** /workspace/uploads: the list of uploads, with its previews. */
export const UploadsClient = dynamic(
	() => import("@/app/(workspace)/workspace/uploads/uploads-client").then((m) => m.UploadsClient),
	{ ssr: false },
);

/** /ai-window: the pop-out that runs in-browser AI. */
export const AiWindowHostView = dynamic(
	() => import("@/packages/actioneditor-editor/components/browser-ai/AiWindowHost").then((m) => m.AiWindowHostView),
	{ ssr: false },
);

/** /document/open: opens a document from an address, with the spreadsheet and PDF readers behind it. */
export const OpenRemoteClient = dynamic(
	() => import("@/app/(workspace)/document/open/open-remote-client").then((m) => m.OpenRemoteClient),
	{ ssr: false },
);

/** /set/<set id>: a set's 3D tour. */
export const SetTourClient = dynamic(
	() => import("@/app/(shared)/set/[setId]/set-tour-client").then((m) => m.SetTourClient),
	{ ssr: false },
);
