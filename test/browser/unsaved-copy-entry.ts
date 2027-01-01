/**
 * Browser bundle entry for what becomes of a change when the editor's page goes away.
 *
 * The real host of the editor (editor-host.tsx) with the real editor in it, as an account's or a guest's. The page
 * around it is the only part left out: it needs a signed-in session, and reads the template's row on the server, which
 * the spec hands over here instead (`open`), or answers the site's router (`openPage`).
 */
import { sceneEngine } from "@actioneditor/core";
import { TooltipProvider } from "@actioneditor/ui";
import { createRootRoute, createRoute, createRouter, RouterContextProvider, RouterProvider } from "@tanstack/react-router";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { OpenReelEditorHost } from "../../app/(workspace)/workspace/media/editor/[templateId]/editor-host";
import { loadTemplateIntoStore } from "../../lib/ai-director/load-template-into-store";
import { GUEST_EDITOR_CONTEXT, setEditorSessionMode } from "../../lib/editor/session";
import { authorTemplateFromSpec } from "../../lib/editor/template-author";
import messages from "../../lib/i18n/messages/en";
import { getHostOpenTemplate } from "../../packages/actioneditor-editor/editor/host-open-template";
import { autoSaveManager } from "../../packages/actioneditor-editor/services/auto-save";
import { editorAddText } from "../../packages/actioneditor-editor/services/mcp-editor-ops/graphics";
import { editorBegin, editorOpen } from "../../packages/actioneditor-editor/services/mcp-editor-ops/lifecycle";
import { editorSaveTemplate } from "../../packages/actioneditor-editor/services/mcp-editor-ops/render-save";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

export interface OpenedRow {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	updatedAt: string | null;
	isBuiltin?: boolean;
	isOwned?: boolean;
	guest?: boolean;
}

/** As src/routes/workspace/media/editor/$templateId.tsx makes it, without the addresses nothing here asks. */
const ACCOUNT_CONTEXT = {
	templatesApiBase: "/api/editor/shotstack-templates",
	templatesApiQuery: "",
	browserRenderUrl: "/api/editor/shotstack/browser-render",
	browserRenderFields: {},
	editorUrlPrefix: "/app/media/editor",
	backUrl: "/app/media",
	resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
	userId: "user-1",
};

const firstTitle = () =>
	useEngineStore
		.getState()
		.getTitleEngine()
		?.getAllTextClips()
		.sort((a, b) => a.startTime - b.startTime)[0];

let root: Root | null = null;

type HostProps = React.ComponentProps<typeof OpenReelEditorHost>;

/** What the page of a template hands the editor. A new context every time, as the route has it. */
const hostProps = (row: OpenedRow): HostProps => ({
	templateId: row.id,
	templateName: row.name,
	isBuiltin: row.isBuiltin ?? false,
	isOwned: row.isOwned ?? true,
	initialEdit: row.edit,
	initialUpdatedAt: row.updatedAt,
	context: { ...(row.guest ? GUEST_EDITOR_CONTEXT : ACCOUNT_CONTEXT) } as HostProps["context"],
	guest: row.guest ?? false,
});

/** Shows a page with what the site's layout has around it, the texts and the tooltips, and answers when it can be worked in. */
async function show(page: React.ReactNode): Promise<void> {
	const el = document.createElement("div");
	el.style.height = "100vh";
	document.body.appendChild(el);
	root = createRoot(el);
	root.render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(TooltipProvider, null, page),
		),
	);
	// The timeline is there once the engines are up.
	while (!document.querySelector(".openreel-editor [data-tour='timeline']") || !firstTitle()) {
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** Opens the editor on a template. */
async function open(row: OpenedRow): Promise<void> {
	setEditorSessionMode(row.guest ? "guest" : "account");
	const router = createRouter({ routeTree: createRootRoute() });
	await show(
		React.createElement(
			RouterContextProvider,
			{ router } as unknown as React.ComponentProps<typeof RouterContextProvider>,
			React.createElement(OpenReelEditorHost, hostProps(row)),
		),
	);
}

/** The router of `openPage`. */
let site: { invalidate(): Promise<void> } | null = null;

/** Opens the template in the address as the site does: its router reads the row, and hears of every change of the address. */
async function openPage(): Promise<void> {
	setEditorSessionMode("account");
	const rootRoute = createRootRoute();
	const route = createRoute({
		getParentRoute: () => rootRoute,
		path: "/app/media/editor/$templateId",
		// As src/routes/workspace/media/editor/$templateId.tsx has them.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		loader: async ({ params }): Promise<OpenedRow> => {
			const row = await (await fetch(`/page/${params.templateId}`)).json();
			return { id: row.id, name: row.name, edit: row.edit, updatedAt: row.updated_at, isBuiltin: row.is_builtin, isOwned: row.mine && !row.is_builtin };
		},
		component: () => React.createElement(OpenReelEditorHost, hostProps(route.useLoaderData() as OpenedRow)),
	});
	const router = createRouter({ routeTree: rootRoute.addChildren([route]) });
	site = router;
	await show(React.createElement(RouterProvider, { router } as never));
}

/** The canvas of every project an agent starts here. */
const UPRIGHT = { width: 1080, height: 1920 };

/** An AI app that works in the open editor, as the relay runs its tools here (services/mcp-relay-handlers.ts). */
const agent = {
	begin: (name: string) => editorBegin({ name, ...UPRIGHT }),
	open: (templateId: string) => editorOpen(ACCOUNT_CONTEXT as never, { templateId }),
	addText: (text: string) => editorAddText({ text, start: 0, duration: 4 }),
	save: (args: Record<string, unknown>) => editorSaveTemplate(ACCOUNT_CONTEXT as never, args),
	author: (name: string, text: string) =>
		authorTemplateFromSpec({ name, ...UPRIGHT, elements: [{ type: "text", text }] }, ACCOUNT_CONTEXT as never),
};

const api = {
	open,
	openPage,
	agent,
	title: () => firstTitle()?.text ?? null,
	retitle(text: string) {
		const clip = firstTitle();
		if (!clip) throw new Error("no title");
		useProjectStore.getState().updateTextContent(clip.id, text);
	},
	undo: async () => void (await useProjectStore.getState().undo()),
	unsaved: () => autoSaveManager.hasUnsavedProjectChanges(),
	/** The editor knows the size of the project's 3D object: it has drawn it. */
	measured: () => !!sceneEngine.getAllObjectClips()[0]?.boundsMeters,
	steps: () => useProjectStore.getState().clipUndoStack.length,
	/** The size of the project's video, once it was read from the file: until then it counts as the canvas's. */
	videoSize: () => {
		const meta = useProjectStore.getState().project.mediaLibrary.items.find((m) => m.type === "video")?.metadata;
		return meta && !meta.sizeAssumed ? `${meta.width}x${meta.height}` : null;
	},
	/** Another template in the same page, as the AI chat and the browser's Back open one. */
	openInPlace: (id: string) => loadTemplateIntoStore({ templateId: id, context: ACCOUNT_CONTEXT as never }),
	/** Another template from the editor's menu or tabs. */
	openFromMenu: async (id: string) => void (await getHostOpenTemplate()?.(id)),
	/** Something on the site writes the address as it is, through the router, which then catches up with it. */
	writeAddress: () => window.history.replaceState(window.history.state, "", window.location.href),
	/** The language was changed, or a cookie written: the page is asked for its data again. */
	refresh: async () => void (await site?.invalidate()),
	/** Another page of the site, without a reload. */
	leave: () => root?.unmount(),
};

export type UnsavedCopyHarness = typeof api;
(window as unknown as { __unsaved: UnsavedCopyHarness }).__unsaved = api;
