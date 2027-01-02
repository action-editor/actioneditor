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
import { originOf, type TemplateOrigin } from "../../lib/bulk-generate/lineage";
import { withGenerationLock } from "../../lib/editor/generation-queue";
import { GUEST_EDITOR_CONTEXT, setEditorSessionMode } from "../../lib/editor/session";
import { authorTemplateFromSpec } from "../../lib/editor/template-author";
import messages from "../../lib/i18n/messages/en";
import { isRowPreviewActive } from "../../packages/actioneditor-editor/editor/generate/row-preview";
import { editorOnScreen, getHostOpenTemplate } from "../../packages/actioneditor-editor/editor/host-open-template";
import { previewMergeRow } from "../../packages/actioneditor-editor/editor/merge-row-actions";
import { autoSaveManager } from "../../packages/actioneditor-editor/services/auto-save";
import { editorAddText } from "../../packages/actioneditor-editor/services/mcp-editor-ops/graphics";
import { editorBegin, editorOpen, editorState } from "../../packages/actioneditor-editor/services/mcp-editor-ops/lifecycle";
import { editorSaveTemplate } from "../../packages/actioneditor-editor/services/mcp-editor-ops/render-save";
import { guestEditorHost } from "../../packages/actioneditor-editor/services/guest-local-template";
import { listLocalTemplates, readLocalTemplate } from "../../packages/actioneditor-editor/services/local-projects";
import { defaultMcpRelayHandlers } from "../../packages/actioneditor-editor/services/mcp-relay-handlers";
import { useEditorTabsStore } from "../../packages/actioneditor-editor/stores/editor-tabs-store";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useGenerateVideoStore } from "../../packages/actioneditor-editor/stores/generate-video-store";
import { useMergeDataStore } from "../../packages/actioneditor-editor/stores/merge-data-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useSettingsStore } from "../../packages/actioneditor-editor/stores/settings-store";
import { useShotstackMetadataStore } from "../../packages/actioneditor-editor/stores/shotstack-metadata-store";

export interface OpenedRow {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	updatedAt: string | null;
	origin?: TemplateOrigin;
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
	origin: row.origin,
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
let site: { invalidate(): Promise<void>; state: { matches: Array<{ isFetching: unknown }> } } | null = null;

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
			return { id: row.id, name: row.name, edit: row.edit, updatedAt: row.updated_at, origin: originOf(row), isBuiltin: row.is_builtin, isOwned: row.mine && !row.is_builtin };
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
	/** A row of the Merge Data table: put on the canvas, taken off, or the list of them. Answers what it says when it is refused. */
	row: (args: Record<string, unknown>): Promise<unknown> => defaultMcpRelayHandlers.editor_preview_merge_row(args, () => {}).catch((err: Error) => err.message),
	shownRow: async () => (await editorState()).shownRow ?? null,
	author: (name: string, text: string) =>
		authorTemplateFromSpec({ name, ...UPRIGHT, elements: [{ type: "text", text }] }, ACCOUNT_CONTEXT as never),
};

/** An AI app in a guest's tab, by the table that tab runs every tool from: a guest's are done another way in part. */
const guestAgent = {
	begin: (name: string) => defaultMcpRelayHandlers.editor_begin({ name, ...UPRIGHT }, () => {}),
	open: (templateId: string) => defaultMcpRelayHandlers.editor_open({ templateId }, () => {}),
};

/**
 * The AI app is there before the editor has opened the template: it is a page that was loaded again, and the next call
 * comes meanwhile. The store holds an empty project until then.
 */
async function callWhileOpening(row: OpenedRow, call: () => Promise<unknown>): Promise<void> {
	const opened = open(row);
	while (!guestEditorHost() && !editorOnScreen()) await new Promise((r) => setTimeout(r, 1));
	if (firstTitle()) throw new Error("the template is open already");
	await call();
	await opened;
}

/** The projects kept on this device, and the texts on each one's timeline. */
async function onThisDevice(): Promise<Record<string, string[]>> {
	const rows = await Promise.all((await listLocalTemplates()).map(({ id }) => readLocalTemplate(id)));
	const texts = (edit: unknown) => [...JSON.stringify((edit as { timeline?: unknown }).timeline).matchAll(/"text":"([^"]+)"/g)].map((m) => m[1]);
	return Object.fromEntries(rows.flatMap((row) => (row ? [[row.id, [...new Set(texts(row.edit))]]] : [])));
}

const api = {
	open,
	openPage,
	agent,
	guestAgent,
	callWhileOpening,
	onThisDevice,
	title: () => firstTitle()?.text ?? null,
	titles: () => useEngineStore.getState().getTitleEngine()?.getAllTextClips().map((clip) => clip.text).sort(),
	retitle(text: string) {
		const clip = firstTitle();
		if (!clip) throw new Error("no title");
		useProjectStore.getState().updateTextContent(clip.id, text);
	},
	/** A person adds a text. What an AI app adds (`agent.addText`) keeps the project in its hands. */
	addText(text: string) {
		const { project, createTextClip } = useProjectStore.getState();
		const row = project.timeline.tracks.find((track) => track.type === "text");
		if (!row || !createTextClip(row.id, 0, text, 4)) throw new Error("no text row");
	},
	/** The first title shows what this column of the table says. */
	bindTitle(field: string) {
		const id = firstTitle()?.id ?? "";
		useEngineStore.getState().getTitleEngine()?.updateTextClip(id, { mergeKey: field });
		useProjectStore.getState().updateTextContent(id, firstTitle()?.text ?? "");
	},
	/** How large the first title is. */
	size: () => firstTitle()?.style.fontSize,
	enlarge: (fontSize: number) => void useProjectStore.getState().updateTextStyle(firstTitle()?.id ?? "", { fontSize }),
	undo: async () => void (await useProjectStore.getState().undo()),
	redo: async () => void (await useProjectStore.getState().redo()),
	/** A row of the Merge Data table on the canvas, as its picker puts one there. Null takes it off. */
	async showRow(values: Record<string, string> | null, id = "row-1") {
		const row = values && { id, values };
		if (row) useMergeDataStore.getState().setData({ rows: [row] });
		await previewMergeRow(row);
	},
	/** The editor's rail shows this pipeline: the table is its, and a template saved as something new is filed under it. */
	onPipeline(pipelineId: string) {
		useMergeDataStore.getState().setPipelineId(pipelineId);
		useGenerateVideoStore.setState({ pipelineId });
	},
	/** The open template has a tab, as an account's has, and that has the picker of its rows. */
	showTab(id: string) {
		const tabs = useEditorTabsStore.getState();
		tabs.upsertTab({ sessionId: "tab-1", templateId: id, name: id, surface: "tab", status: "live", realmOnline: true, lastEditAt: "" });
		tabs.setActiveSession("tab-1");
	},
	/** Whether a row is on the canvas, and the one its picker and the Save menu say is. */
	rowShown: () => isRowPreviewActive(),
	rowPicked: () => useMergeDataStore.getState().loadedRowId,
	/** A Generate run: it has a template of its own in the store until it ends, and puts back what it found. */
	generate: (id: string, meanwhile?: () => unknown) =>
		withGenerationLock(async () => {
			await loadTemplateIntoStore({ templateId: id, context: ACCOUNT_CONTEXT as never });
			await meanwhile?.();
		}),
	/** "Clone" in the project menu. */
	clone: () => (window as unknown as { __mediaEditorCloneTemplate: () => Promise<void> }).__mediaEditorCloneTemplate(),
	/** The save an export on another machine makes first, and the template it says it went to. */
	saveForExport: () =>
		(window as unknown as { __mediaEditorHostSave: (save: { attach: boolean; inPlace: boolean }) => Promise<string | undefined> }).__mediaEditorHostSave({
			attach: false,
			inPlace: true,
		}),
	/** Another tab comes to the front, and this one again. */
	hideTab() {
		for (const state of ["hidden", "visible"]) {
			Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
			document.dispatchEvent(new Event("visibilitychange"));
		}
	},
	/** What a merge field shows without a row, as a panel beside the canvas sets it: the project itself is not touched. */
	setFallback: (field: string, text: string) => useShotstackMetadataStore.getState().updateMergeValue(field, text),
	/** The files in the project's library. */
	files: () => useProjectStore.getState().project.mediaLibrary.items.length,
	unsaved: () => autoSaveManager.hasUnsavedProjectChanges(),
	/** Settings → General. */
	autoSave: (on: boolean) => useSettingsStore.getState().setAutoSave(on),
	/** The editor knows the size of the project's 3D object: it has drawn it. */
	measured: () => !!sceneEngine.getAllObjectClips()[0]?.boundsMeters,
	steps: () => useProjectStore.getState().clipUndoStack.length,
	/** The size of the project's video, once it was read from the file: until then it counts as the canvas's. */
	videoSize: () => {
		const meta = useProjectStore.getState().project.mediaLibrary.items.find((m) => m.type === "video")?.metadata;
		return meta && !meta.sizeAssumed ? `${meta.width}x${meta.height}` : null;
	},
	/** The colour a third down the middle of the preview, clear of the title. */
	colourShown: () => {
		const canvas = document.querySelector<HTMLCanvasElement>("[data-ae-preview-canvas]");
		const pixel = canvas?.getContext("2d")?.getImageData(canvas.width / 2, canvas.height / 3, 1, 1).data;
		return pixel ? [...pixel.slice(0, 3)].join() : null;
	},
	/** Another template in the same page, as the AI chat and the browser's Back open one. */
	openInPlace: (id: string) => loadTemplateIntoStore({ templateId: id, context: ACCOUNT_CONTEXT as never }),
	/** Another template from the editor's menu or tabs. */
	openFromMenu: async (id: string) => void (await getHostOpenTemplate()?.(id)),
	/** Something on the site writes the address as it is, through the router, which then catches up with it. */
	writeAddress: () => window.history.replaceState(window.history.state, "", window.location.href),
	/** The language was changed, or a cookie written: the page is asked for its data again, and has the answer. */
	async refresh() {
		await site?.invalidate();
		while (site?.state.matches.some((match) => match.isFetching)) await new Promise((r) => setTimeout(r, 10));
	},
	/** Another page of the site, without a reload. */
	leave: () => root?.unmount(),
};

export type UnsavedCopyHarness = typeof api;
(window as unknown as { __unsaved: UnsavedCopyHarness }).__unsaved = api;
