"use client";

import { useTranslations } from "use-intl";
import React, { useEffect, useRef, useState, useCallback } from "react";
import type { Feature } from "@/lib/plan/grants";
import {
	type EditorCapabilities,
	ENTITLEMENTS_CHANGED_EVENT,
	UNKNOWN_CAPABILITIES,
} from "@/lib/plan/upgrade-offers";
import type { MediaEditorContext } from "../../media-editor-context";
import { isActionEditorHost } from "@/sites";
import { GuestHandoffBanner, guestHandoffFromSearch } from "@/components/guest-editor/handoff-banner";
import { type PptxSourceRef, takePptxImportFromSearch } from "@/lib/template/pptx-import";
import { PptxImportDialog } from "@/packages/actioneditor-editor/editor/PptxImportDialog";
import { fetchRemoteSourceFile } from "@/app/(workspace)/document/lib/io/open-remote-source";
import {
	BLANK_TEMPLATE_EDIT,
	type EditorSurface,
	isLocalTemplateId,
	openEditorAddress,
} from "@/lib/editor/session";
import {
	attachLocalMediaBlobs,
	cloneLocalTemplate,
	deleteLocalTemplate,
	listLocalTemplates,
	type LocalLibraryEntry,
	localMediaEntries,
	newLocalTemplateId,
	writeLocalTemplate,
} from "@/packages/actioneditor-editor/services/local-projects";
import {
	keepLibraryForSave,
	restoreKeptLibrary,
	watchGuestLibrary,
} from "@/packages/actioneditor-editor/services/guest-library-keep";
import { nameLocalMedia } from "@/packages/actioneditor-editor/services/local-media-names";
import { getExternalHost } from "@/packages/editor-host";
import type { ClipNotice, ShotstackEdit, ORProject } from "@/lib/template/converter";
import { shotstackToOpenReel } from "@/lib/template/converter";
import { autoSaveManager } from "@/packages/actioneditor-editor/services/auto-save";
import { reportClipNotices } from "@/packages/actioneditor-editor/services/clip-notices";
import {
	heldTemplateVersion,
	noteHeldSessionTemplate,
	noteSessionMatchesTemplate,
	noteTemplateVersion,
} from "@/packages/actioneditor-editor/services/editor-session-realm";
import { toast } from "@/packages/actioneditor-editor/stores/notification-store";
import {
	decideOnNewerRow,
	decideRefusedSave,
	editFingerprint,
	historyBaseFor,
	isTemplateChangedResponse,
	noteHistoryBase,
	noteTemplateSynced,
	recordSavedRow,
	saveFailureReason,
	syncedTemplate,
	TemplateConflictError,
} from "@/lib/template/sync";
import { countSave, savesEnded, takeSaveTurn } from "@/lib/template/save-turn";
import { currentVersionFromRefusal } from "@/lib/template/version";
import { TemplateConflictBanner, type TemplateConflict } from "./template-conflict-banner";
import { UnsavedCopyBanner } from "./unsaved-copy-banner";
import { useUnsavedCopy } from "./use-unsaved-copy";
import {
	assertSaveTarget,
	belongsToTemplate,
	bindProjectToTemplate,
	boundTemplateFor,
} from "@/packages/actioneditor-editor/services/project-template-binding";
import {
	EDITOR_ON_SCREEN_KEY,
	type EditorOnScreen,
	type OpenTemplateMeta,
	openTemplateMeta,
} from "@/packages/actioneditor-editor/editor/host-open-template";
import { setOpenTemplateLineage } from "@/packages/actioneditor-editor/editor/open-template-lineage";
import { ensureTTSLoaded, generateTTS } from "@/lib/editor/service-bridge";
import { exportAndUpload, uploadCaptionSrtsForEdit, uploadMediaBlob, type ExportProgress } from "@/lib/editor/export-bridge";
import { adoptTemplateMetadata, fetchTemplateRow } from "@/lib/ai-director/load-template-into-store";
import type { TemplateOrigin } from "@/lib/bulk-generate/lineage";
import { useShotstackMetadataStore } from "@/packages/actioneditor-editor/stores/shotstack-metadata-store";
import {
	serializeHistory,
	restoreEditHistory,
	savedHistoryJson,
	historyTrimNote,
	lastHistoryTrim,
	EDIT_HISTORY_MERGE_KEY,
} from "@/packages/actioneditor-editor/stores/history-persistence";
import {
	OPENREEL_EXT_MERGE_KEY,
	ExtensionsTooLargeError,
	assertExtensionsWithinBudget,
} from "@/lib/editor/extensions";
import { atMostEvery } from "@/lib/editor/at-most-every";
import { buildProjectEdit, isShownRow, keepLocalFiles, loadProjectEdit, rowShown, takeRowOff } from "@/lib/editor/project-edit";
import { forgetUnsavedCopies } from "@/packages/actioneditor-editor/services/unsaved-copy";
import { useInternalUserId, usePagePresence } from "../../components/use-page-presence";
import { reportDeviceActivity } from "@/lib/device/activity";
import { reconstructTemplateGraphics } from "@/lib/editor/reconstruct-template-graphics";
import { fetchMediaBlobShared } from "@/lib/media/blob-fetch";
import { measureVideoSize, withVideoSize } from "@/lib/media/measure-video-size";
import { useUIStore } from "@/packages/actioneditor-editor/stores/ui-store";
import {
	EAGER_MEDIA_FETCH_MS,
	isEagerlyFetchableMediaUrl,
} from "@/lib/editor/media-url";
import { drawHtmlClips } from "@/lib/editor/html-clip-raster";

interface Props {
	templateId: string;
	templateName: string;
	isBuiltin: boolean;
	/** True when the signed-in user owns this row (not a builtin or a shared copy). */
	isOwned?: boolean;
	initialEdit: Record<string, unknown>;
	/**
	 * The row's `updated_at` as the page read it. Every save names the version
	 * it was based on, so a tab left open cannot write over a newer save.
	 */
	initialUpdatedAt?: string | null;
	/** Where the template comes from, as its row says. A project kept on this device has none. */
	origin?: TemplateOrigin;
	context: MediaEditorContext;
	entitled?: boolean;
	entitledVia?: "paid" | "project_member" | null;
	currentProductId?: string | null;
	canConnectSocial?: boolean;
	capabilities?: EditorCapabilities;
	/**
	 * Signed out on actioneditor.com: the guest editor (components/guest-editor)
	 * or the demo behind the sign-up card (components/action-editor-backdrop).
	 * Templates save to this browser only, no presence is sent, and the guest
	 * fetch guard answers every API call with 401.
	 */
	guest?: boolean;
}

/** Which site this tab is on, for the account panel's links. */
/**
 * Key the motion graphics a composed template carries as recipes
 * (lib/template/converter.ts `motionByClipId`). Runs after `loadProject`; a
 * failure leaves the clips parked in their zones, never the editor unloaded.
 * True when it keyed a clip, which changed the project.
 */
async function keyPendingMotionGraphics(orProject: unknown): Promise<boolean> {
	try {
		const { applyPendingMotion } = await import(
			"@/packages/actioneditor-editor/editor/motion/pending-motion"
		);
		const keyed = await applyPendingMotion(orProject as never);
		if (keyed.errors.length) {
			console.warn("[OpenReelEditorHost] Some motion graphics did not key:", keyed.errors);
		}
		return keyed.applied > 0;
	} catch (err) {
		console.warn("[OpenReelEditorHost] Motion graphics could not be keyed:", err);
		return false;
	}
}

function detectSurface(): EditorSurface {
	if (typeof window === "undefined") return "embedded";
	if (isActionEditorHost(window.location.host)) return "action-editor";
	try {
		if (window.self !== window.top) return "embedded";
	} catch {
		return "embedded";
	}
	return "cra";
}

type SaveState = "idle" | "saving" | "saved" | "error";

/** What a save is asked to do (`handleSave`, which says what each of them means). */
interface SaveOptions {
	targetTemplateId?: string;
	forRow?: string;
	attach?: boolean;
	rethrow?: boolean;
	callerReports?: boolean;
	expectedVersion?: string;
	resolvingConflict?: boolean;
	stay?: boolean;
	inPlace?: boolean;
	copyName?: string;
	uploadWaitMs?: number;
}

/** An account's template goes to the server whole, so the saves a change brings about are at least this far apart. */
const ACCOUNT_SAVE_GAP_MS = 10_000;
/** What the saves the editor makes by itself bring with them no more often than this: "Saved" in the corner, a new thumbnail. */
const WITH_AUTO_SAVES_MS = 60_000;

function editorHref(context: MediaEditorContext, templateId: string): string {
	const search =
		typeof window !== "undefined" && window.location.search
			? window.location.search
			: context.templatesApiQuery
				? `?${context.templatesApiQuery}`
				: "";
	return `${context.editorUrlPrefix}/${templateId}${search}`;
}

/** The account's template the address names. */
function templateInAddress(): string | undefined {
	return window.location.pathname.match(/\/media\/editor\/([^/?#]+)/)?.[1];
}

/**
 * Name the template that is open now in the address, past the router. It listens to `window.history`, and would read
 * the template's row once more to hand it to this editor, which has it open.
 */
function showInAddress(context: MediaEditorContext, templateId: string, write: "pushState" | "replaceState"): void {
	if (window.location.pathname.split("/").includes(templateId)) return;
	// With what the router keeps in every entry: it finds its way back by it.
	const state = { ...window.history.state, templateId };
	try {
		History.prototype[write].call(window.history, state, "", editorHref(context, templateId));
	} catch (err) {
		console.warn("[OpenReelEditorHost] the address still names the template before this one:", err);
	}
}

/** An agent's work is in the store and not saved yet, as far as it has said (services/mcp-editor-ops/shared.ts `markMcpOwnsStore`). */
function mcpOwnsStore(): boolean {
	const since = (window as unknown as { __mcpEditorOwnsStore?: number }).__mcpEditorOwnsStore;
	return typeof since === "number" && Date.now() - since < 30 * 60_000;
}

/** A template as the page read it, or read again. */
interface TemplateAsRead {
	templateId: string;
	templateName: string;
	edit: Record<string, unknown>;
	updatedAt: string | null;
}

/**
 * The template as it is saved by now. Who leaves the editor and comes straight back is handed the one from before
 * their last save, which was still on its way when the page read it.
 */
async function asSavedByNow(page: TemplateAsRead, context: MediaEditorContext): Promise<TemplateAsRead> {
	await savesEnded();
	const held = syncedTemplate(page.templateId)?.updatedAt;
	if (!held || (page.updatedAt && new Date(page.updatedAt) >= new Date(held))) return page;
	try {
		const row = await fetchTemplateRow(page.templateId, context);
		if (!row.edit) return page;
		return { ...page, templateName: row.name || page.templateName, edit: row.edit, updatedAt: row.updated_at ?? null };
	} catch (err) {
		// Opened as the page read it, and noted so: a save of it is refused, and the person is asked.
		console.warn("[OpenReelEditorHost] the template was saved since the page read it, and could not be read again:", err);
		return page;
	}
}

async function attachSavedTemplateToPipeline(
	opts: {
		templateId: string;
		name: string;
		width?: number;
		height?: number;
		edit?: Record<string, unknown>;
	},
): Promise<void> {
	try {
		const {
			maybeAssignSavedTemplateToSelectedPipeline,
		} = await import(
			"@/packages/actioneditor-editor/editor/assign-saved-template-pipeline"
		);
		const { canvasRatioId } = await import("@/lib/bulk-generate/row-templates");
		const { ratioIdFromShotstackEdit } = await import(
			"@/lib/bulk-generate/assign-saved-template"
		);
		const ratioId =
			typeof opts.width === "number" &&
			typeof opts.height === "number" &&
			opts.width > 0 &&
			opts.height > 0
				? canvasRatioId(opts.width, opts.height)
				: ratioIdFromShotstackEdit(opts.edit);
		await maybeAssignSavedTemplateToSelectedPipeline({
			templateId: opts.templateId,
			name: opts.name,
			ratioId,
		});
	} catch (err) {
		console.warn("[OpenReelEditorHost] Pipeline auto-assign failed:", err);
	}
}

type AssetMigrationResult = { original: string; migrated: string; changed: boolean };

/** Re-hosting requests under way, by the addresses asked for. */
const assetMigrationsUnderWay = new Map<string, Promise<AssetMigrationResult[] | null>>();

/**
 * Ask the server to re-host these addresses. A load that runs again while the
 * first one's request is still out (the editor initializes again when its
 * inputs change) joins that request: two at once made two copies of each file.
 * Null when the request failed.
 */
function requestAssetMigration(
	endpoint: string,
	urls: Array<{ url: string; filename?: string }>,
): Promise<AssetMigrationResult[] | null> {
	const key = urls.map((u) => u.url).sort().join("\n");
	const underWay = assetMigrationsUnderWay.get(key);
	if (underWay) return underWay;
	const request = (async () => {
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ urls }),
		});
		if (!res.ok) {
			console.warn("[OpenReelEditorHost] URL migration endpoint failed:", res.status);
			return null;
		}
		return ((await res.json()) as { results: AssetMigrationResult[] }).results;
	})().finally(() => assetMigrationsUnderWay.delete(key));
	assetMigrationsUnderWay.set(key, request);
	return request;
}

/**
 * Migrate Supabase asset URLs to permanent GHL URLs in the
 * background, AFTER the editor is interactive. The migration endpoint does a
 * server-side download + re-upload, so awaiting it on the load path stalls the
 * editor. URLs that are already GHL are skipped (no work, no double-download).
 * The original (pre-migration) URLs stay valid for the in-session preview /
 * blob hydration; once migrated we patch the live stores so Save persists the
 * permanent URLs.
 */
async function migrateAssetUrlsInBackground(orProject: ORProject): Promise<void> {
	try {
		const { urlNeedsMigration } = await import("@/lib/storage/urls");
		const urlsToMigrate: Array<{ url: string; filename?: string; itemIndex: number; rawClipId?: string }> = [];

		orProject.mediaLibrary.items.forEach((item, idx) => {
			if (item.originalUrl && urlNeedsMigration(item.originalUrl)) {
				urlsToMigrate.push({ url: item.originalUrl, filename: item.name, itemIndex: idx });
			}
		});

		const rawClips = orProject._shotstack?.rawClipData ?? {};
		for (const [clipId, raw] of Object.entries(rawClips)) {
			const origAsset = (raw as Record<string, unknown>).originalAsset as Record<string, unknown> | undefined;
			const src = origAsset?.src as string | undefined;
			if (src && urlNeedsMigration(src)) {
				const mediaIdx = orProject.mediaLibrary.items.findIndex((m) => m.originalUrl === src);
				if (mediaIdx === -1) {
					urlsToMigrate.push({ url: src, filename: `asset_${clipId.slice(0, 8)}`, itemIndex: -1, rawClipId: clipId });
				}
			}
		}

		if (urlsToMigrate.length === 0) return; // all already GHL — nothing to do

		console.log(`[OpenReelEditorHost] Migrating ${urlsToMigrate.length} Supabase URLs to GHL (background)...`);
		const uniqueUrls = [...new Map(urlsToMigrate.map((u) => [u.url, u])).values()];
		const migrateUrl = "/api/templates/migrate-asset-url";

		const results = await requestAssetMigration(migrateUrl, uniqueUrls.map((u) => ({ url: u.url, filename: u.filename })));
		if (!results) return;
		const urlMap = new Map(results.map((r) => [r.original, r]));
		if (![...urlMap.values()].some((r) => r.changed)) return;

		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const patch = () => {
			// Patch the in-memory project + raw clip sources.
			for (const entry of urlsToMigrate) {
				const result = urlMap.get(entry.url);
				if (!result?.changed) continue;
				if (entry.itemIndex >= 0) {
					const item = orProject.mediaLibrary.items[entry.itemIndex];
					if (item) {
						(orProject.mediaLibrary.items as Array<typeof item>)[entry.itemIndex] = { ...item, originalUrl: result.migrated };
					}
				}
				if (entry.rawClipId) {
					const raw = rawClips[entry.rawClipId] as Record<string, unknown> | undefined;
					const origAsset = raw?.originalAsset as Record<string, unknown> | undefined;
					if (origAsset && origAsset.src === entry.url) origAsset.src = result.migrated;
				}
			}
			for (const [, raw] of Object.entries(rawClips)) {
				const origAsset = (raw as Record<string, unknown>).originalAsset as Record<string, unknown> | undefined;
				if (origAsset?.src) {
					const result = urlMap.get(origAsset.src as string);
					if (result?.changed) origAsset.src = result.migrated;
				}
			}

			// Patch the live stores so Save persists permanent URLs. Skip while a
			// generation run owns the store (it re-resolves URLs itself); the
			// deferred loadProject already carries the migrated orProject.
			if (useProjectStore.getState().generationInProgress) return;

			const cur = useProjectStore.getState().project;
			if (cur) {
				const updatedItems = cur.mediaLibrary.items.map((item) => {
					if (!item.originalUrl) return item;
					const r = urlMap.get(item.originalUrl);
					return r?.changed ? { ...item, originalUrl: r.migrated } : item;
				});
				useProjectStore.setState({
					project: { ...cur, mediaLibrary: { ...cur.mediaLibrary, items: updatedItems } },
				});
			}

			const meta = useShotstackMetadataStore.getState().getMetadata();
			if (meta.rawClipData) {
				for (const raw of Object.values(meta.rawClipData)) {
					const origAsset = (raw as Record<string, unknown>).originalAsset as Record<string, unknown> | undefined;
					if (origAsset?.src) {
						const r = urlMap.get(origAsset.src as string);
						if (r?.changed) origAsset.src = r.migrated;
					}
				}
				useShotstackMetadataStore.getState().setMetadata({ ...meta });
			}
		};
		// For the save below to write, and nobody's change all the same. In one
		// step: the raw clip sources are the open project's own objects.
		autoSaveManager.carryProjectSaved(patch, { toSave: true });
		if (useProjectStore.getState().generationInProgress) return;

		console.log("[OpenReelEditorHost] Background URL migration complete");
		// Save the new addresses now, not at the next autosave tick: a tab closed
		// before it left the template on the old ones, to be moved again at the
		// next open. The tick saves only a template that autosaves, and only
		// when nothing holds its saves.
		void autoSaveManager.runTick().catch(() => {});
	} catch (migrationErr) {
		console.warn("[OpenReelEditorHost] Background URL migration failed:", migrationErr);
	}
}

/**
 * Before a save: an address that expires is moved to one that lasts, in the
 * open project, so the template never keeps a link that stops working. The
 * background migration above has done it for what was there at the open; this
 * catches what came since. Never throws: the save goes on with what it has.
 */
async function replaceExpiringUrls(): Promise<void> {
	try {
		const { urlNeedsMigration } = await import("@/lib/storage/urls");
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const expiring = useProjectStore
			.getState()
			.project.mediaLibrary.items.filter((item) => item.originalUrl && urlNeedsMigration(item.originalUrl));
		if (expiring.length === 0) return;
		console.warn(`[OpenReelEditorHost] ${expiring.length} media items have expiring URLs — migrating before save`);
		const results = await requestAssetMigration(
			"/api/templates/migrate-asset-url",
			expiring.map((item) => ({ url: item.originalUrl!, filename: item.name })),
		);
		const moved = new Map((results ?? []).filter((r) => r.changed).map((r) => [r.original, r.migrated]));
		if (moved.size === 0) return;
		const { project } = useProjectStore.getState();
		const items = project.mediaLibrary.items.map((item) => {
			const to = item.originalUrl && moved.get(item.originalUrl);
			return to ? { ...item, originalUrl: to } : item;
		});
		useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
	} catch (err) {
		console.warn("[OpenReelEditorHost] Save-time URL migration failed:", err);
	}
}

/**
 * Hydrate deferred (large video) source blobs in the background after the
 * editor is interactive. Until each blob lands, Preview streams frames from the
 * item's remote URL; once hydrated we patch the live store so scrub/playback
 * uses the faster local blob. Fetches sequentially so we never hold several
 * multi-hundred-MB videos in memory at once (the spike we're avoiding).
 */
async function hydrateDeferredVideoBlobs(
	items: Array<{ id: string; originalUrl?: string }>,
	orProject: ORProject,
	setProgress: (p: { done: number; total: number } | null) => void,
): Promise<void> {
	if (items.length === 0) return;
	const { useProjectStore } = await import(
		"@/packages/actioneditor-editor/stores/project-store"
	);
	const total = items.length;
	let done = 0;
	setProgress({ done, total });
	for (const item of items) {
		if (item.originalUrl) {
			try {
				// Shared: the project may be replaced while this runs (unsaved changes
				// brought back), and what takes its place waits for the same download.
				const blob = await fetchMediaBlobShared(item.originalUrl);
				const size = await measureVideoSize(blob);
				// Patch the in-memory project (used by a deferred loadProject if a
				// generation run held the store when this editor first loaded).
				const oi = orProject.mediaLibrary.items.findIndex((m) => m.id === item.id);
				if (oi !== -1) {
					(orProject.mediaLibrary.items as Array<typeof orProject.mediaLibrary.items[number]>)[oi] = withVideoSize(
						{ ...orProject.mediaLibrary.items[oi], blob, isPlaceholder: false },
						size,
					);
				}

				// Patch the live store so Preview switches from URL streaming to the
				// local blob. Skip while a generation run owns the store — it
				// re-fetches blobs itself and the deferred loadProject carries ours.
				const st = useProjectStore.getState();
				if (!st.generationInProgress) {
					const cur = st.project;
					if (cur) {
						const updated = cur.mediaLibrary.items.map((m) =>
							m.id === item.id ? withVideoSize({ ...m, blob, isPlaceholder: false }, size) : m,
						);
						const next = {
							...cur,
							mediaLibrary: { ...cur.mediaLibrary, items: updated },
						};
						// A file arriving is not an edit: an untouched project stays saved.
						autoSaveManager.carryProjectSaved(() => useProjectStore.setState({ project: next }));
					}
				}
			} catch (err) {
				console.warn(
					`[OpenReelEditorHost] Background video hydrate failed for ${item.id}:`,
					err,
				);
			}
		}
		done++;
		setProgress({ done, total });
	}
	setProgress(null);
}

/**
 * The editor on the page's template. It opens others in place and then writes the address itself, so the page is asked
 * for a template once: what it sends of one that is open here already (the language changed, a cookie was written, or
 * the router has caught up with the address) is never loaded over what is open. A link of the site to another template
 * starts the editor anew on that one.
 */
export function OpenReelEditorHost(props: Props) {
	const openIdRef = useRef(props.templateId);
	const [page, setPage] = useState({ templateId: props.templateId, editor: 0 });
	if (page.templateId !== props.templateId) {
		const open = openIdRef.current === props.templateId;
		setPage({ templateId: props.templateId, editor: open ? page.editor : page.editor + 1 });
	}
	return <TemplateEditor key={page.editor} {...props} openIdRef={openIdRef} />;
}

/**
 * Wrapper that loads the OpenReel editor in a client-side boundary. All
 * browser-only APIs (WebCodecs, WebGPU, WASM, IndexedDB) are dynamically
 * imported so SSR doesn't choke.
 */
function TemplateEditor({
	openIdRef: activeTemplateIdRef,
	context,
	entitled = false,
	entitledVia = null,
	currentProductId = null,
	canConnectSocial = false,
	capabilities = UNKNOWN_CAPABILITIES,
	guest = false,
	...page
}: Props & { openIdRef: React.RefObject<string> }) {
	// As the page was opened: what it sends later of the template is older than what is on screen.
	const [opened] = useState(page);
	const t = useTranslations("editorMisc.editorHost");
	// Callbacks below read the latest translator without listing it as a dependency.
	const tRef = useRef(t);
	tRef.current = t;
	const [editorReady, setEditorReady] = useState(false);
	const [hostInitStatus, setHostInitStatus] = useState<"loadingTemplate" | "preparingGraphics">("loadingTemplate");
	const [loadError, setLoadError] = useState<string | null>(null);
	const [saveState, setSaveState] = useState<SaveState>("idle");
	const [saveError, setSaveError] = useState<string | null>(null);
	const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
	const [mediaHydration, setMediaHydration] = useState<{ done: number; total: number } | null>(null);
	const projectRef = useRef<ORProject | null>(null);
	const storesLoadedRef = useRef(false);
	const [activeTemplateId, setActiveTemplateId] = useState(opened.templateId);
	const [activeTemplateName, setActiveTemplateName] = useState(opened.templateName);
	const [activeBuiltin, setActiveBuiltin] = useState(opened.isBuiltin);
	const [activeOwned, setActiveOwned] = useState(opened.isOwned ?? false);
	/** The editor was left: a save still on its way ends without touching the page. */
	const leftRef = useRef(false);
	/** Something else is being opened here: nor does a save take the page elsewhere then. */
	const leavingRef = useRef(0);

	// Record this editor tab as a device session (so it appears in the Devices
	// panel) and enable push-on-change activity reporting from the export flow.
	const signedInUserId = useInternalUserId();
	const presenceUserId = guest ? null : signedInUserId;
	usePagePresence({ userId: presenceUserId });

	// What is changed and not saved yet is kept in this browser, and offered at
	// the next open. Before the effect that sets auto-save's saver, further down.
	const unsaved = useUnsavedCopy({
		templateId: activeTemplateId,
		name: activeTemplateName,
		kept: !guest || isLocalTemplateId(activeTemplateId),
		ready: editorReady,
		context,
	});
	const { noteSaveSent, drop: dropUnsaved } = unsaved;

	const setBilling = useUIStore((s) => s.setBilling);

	useEffect(() => {
		setBilling({ entitled, entitledVia, currentProductId, canConnectSocial });
	}, [entitled, entitledVia, currentProductId, canConnectSocial, setBilling]);

	// Guest or account, and which site: the editor's gates, the account panel
	// and the Sources tab read these from the store, never from props.
	const setSessionMode = useUIStore((s) => s.setSessionMode);
	const setSurface = useUIStore((s) => s.setSurface);
	useEffect(() => {
		setSessionMode(guest ? "guest" : "account");
		setSurface(detectSurface());
		if (guest) {
			// Exports and imports go to this computer; there is no account storage.
			void import("@/packages/actioneditor-editor/stores/project-media-store").then(
				({ useProjectMediaStore }) => useProjectMediaStore.getState().useGuestDestinations(),
			);
		}
	}, [guest, setSessionMode, setSurface]);

	/** Saves go to this browser: a guest, or an account opening a local template. */
	const savesLocally = guest || isLocalTemplateId(activeTemplateId);
	/**
	 * The open template is saved by itself. Not a built-in, or somebody else's:
	 * the first Save makes a copy and moves the editor there, which a tick must
	 * never do. A copy of its changes waits in this browser (use-unsaved-copy.ts).
	 */
	const canAutoSave = savesLocally || (activeOwned && !activeBuiltin);

	// Just signed up from the guest editor: offer the project left on this computer.
	const [guestHandoffId, setGuestHandoffId] = useState<string | null>(null);
	useEffect(() => {
		if (guest) return;
		setGuestHandoffId(guestHandoffFromSearch(window.location.search));
	}, [guest]);

	// "Make a video from this deck" on a page without the editor arrives here with
	// the deck in the address. Taken off once read: the editor carries the query
	// to the template it opens next, which would import the deck again.
	const [pptxFromAddress, setPptxFromAddress] = useState<PptxSourceRef | null>(null);
	useEffect(() => {
		const { source, rest } = takePptxImportFromSearch(window.location.search);
		if (!source) return;
		window.history.replaceState(window.history.state, "", `${window.location.pathname}${rest}${window.location.hash}`);
		setPptxFromAddress(source);
	}, []);

	const setCapabilities = useUIStore((s) => s.setCapabilities);
	useEffect(() => {
		setCapabilities(capabilities);
		// After an upgrade, the prompt re-reads the plan and says what it found.
		const onChanged = (event: Event) => {
			const features = (event as CustomEvent<{ features?: Feature[] }>).detail?.features;
			if (Array.isArray(features)) setCapabilities({ ...capabilities, features });
		};
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, onChanged);
		return () => window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, onChanged);
	}, [capabilities, setCapabilities]);

	// Tell the merge-data store which template this is, so "rename everywhere"
	// from the inspector can reach the pipeline's other ratio templates — and
	// knows to rewrite *this* one from memory rather than from a stale save.
	useEffect(() => {
		activeTemplateIdRef.current = activeTemplateId;
		void import("@/packages/actioneditor-editor/editor/live-editor-template").then(
			({ setLiveEditorTemplateId }) => {
				setLiveEditorTemplateId(activeTemplateId);
			},
		);
	}, [activeTemplateId, activeTemplateIdRef]);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const { useMergeDataStore } = await import(
				"@/packages/actioneditor-editor/stores/merge-data-store"
			);
			if (cancelled) return;
			useMergeDataStore.getState().setEditorContext({
				templateId: activeTemplateId,
			});
		})();
		return () => {
			cancelled = true;
		};
	}, [activeTemplateId]);

	/** Set while a newer version saved elsewhere is waiting on the person's choice. */
	const [conflict, setConflict] = useState<TemplateConflict | null>(null);
	const conflictRef = useRef<TemplateConflict | null>(null);
	const enterConflict = useCallback((next: TemplateConflict) => {
		if (leftRef.current) return;
		conflictRef.current = next;
		setConflict(next);
		// Nothing is written to the row while the two versions disagree; the
		// crash-recovery copy of this tab's edits goes on.
		autoSaveManager.holdProjectSaves(true);
	}, []);
	const leaveConflict = useCallback(() => {
		if (!conflictRef.current) return;
		conflictRef.current = null;
		setConflict(null);
		autoSaveManager.holdProjectSaves(false);
	}, []);
	useEffect(() => {
		leftRef.current = false;
		return () => {
			leftRef.current = true;
			// The choice goes with the editor: it must not hold the saves of the next one.
			leaveConflict();
		};
	}, [leaveConflict]);
	/** Reload the open template from its row; set once the loader below exists. */
	const loadNewerRef = useRef<(() => Promise<void>) | null>(null);

	/**
	 * The store holds this template's project now. Called in the step that put it there: from here on saves go to it,
	 * and a reload of the page opens it. Every in-place load says so (lib/ai-director/load-template-into-store.ts), a
	 * person's, an agent's and the AI chat's alike.
	 */
	const follow = useCallback(
		(meta: OpenTemplateMeta) => {
			if (leftRef.current) return;
			const other = meta.id !== activeTemplateIdRef.current;
			// A choice left open was about the template before this one.
			leaveConflict();
			activeTemplateIdRef.current = meta.id;
			setActiveTemplateId(meta.id);
			setActiveTemplateName(meta.name);
			setActiveBuiltin(meta.isBuiltin);
			setActiveOwned(meta.isOwned);
			// The account's pages cannot open a project of this device: a reload there goes back to the one before it.
			if (guest || !isLocalTemplateId(meta.id)) showInAddress(context, meta.id, guest ? "replaceState" : "pushState");
			if (guest && other) getExternalHost()?.projects?.opened?.(meta.id);
		},
		[context, guest, leaveConflict, activeTemplateIdRef],
	);

	/** An agent's project stays in the store as the editor opens: it is saved to its own template, which may be another one than the page's. */
	const followStore = useCallback(async () => {
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const { id, name } = useProjectStore.getState().project;
		const home = boundTemplateFor(id);
		if (!home || belongsToTemplate(id, activeTemplateIdRef.current)) return;
		if (isLocalTemplateId(home)) return follow({ id: home, name, isBuiltin: false, isOwned: true });
		follow(openTemplateMeta(home, await fetchTemplateRow(home, context), context.userId));
	}, [context, follow, activeTemplateIdRef]);

	// `context` holds only request-scoped URLs/ids that are stable for the life of this
	// editor tab, and loading the editor is a deliberate one-time operation (see the
	// `editorInitializing` gate below). Depending on `context` identity would re-run a
	// heavy init and can clobber an in-flight generation run.
	// biome-ignore lint/correctness/useExhaustiveDependencies: one-time editor load; see above.
	const initializeEditor = useCallback(async () => {
		try {
			// Signal that a one-time editor load is in flight BEFORE any heavy async
			// work. The generation pipeline waits on this so a slow load (low-powered
			// machines) can never finish after a run started and clobber its project.
			// Clear any stale `editorInitialized` from a prior mount in the same tab.
			{
				const { useProjectStore } = await import(
					"@/packages/actioneditor-editor/stores/project-store"
				);
				const s = useProjectStore.getState();
				s.setEditorInitializing?.(true);
				s.setEditorInitialized?.(false);
			}

			setHostInitStatus("loadingTemplate");
			const asRead = { ...opened, edit: opened.initialEdit, updatedAt: opened.initialUpdatedAt ?? null };
			const { origin } = opened;
			const { templateId, templateName, edit: loadEdit, updatedAt } = guest
				? asRead
				: await asSavedByNow(asRead, context);
			setActiveTemplateName(templateName);
			// Which version of the row this tab holds, and the edit at that version: a
			// save names the version, and a refused save compares the edit (lib/template/sync.ts).
			// Not of an agent's project, which stays in the store as it is (below).
			if (!guest && updatedAt && !mcpOwnsStore()) {
				noteTemplateVersion(templateId, updatedAt);
				noteTemplateSynced(templateId, updatedAt, loadEdit);
			}
			// Said once the editor is up (below), when the toast can be read.
			const loadNotices: ClipNotice[] = [];
			const orProject = shotstackToOpenReel(loadEdit as ShotstackEdit, {
				projectName: templateName,
				projectId: templateId,
				onClipNotice: (notice) => loadNotices.push(notice),
			});

			// The titles are built below with a reflow that measures their wrapping.
			// A fresh page has none of their faces yet, so it measured the fallback
			// and the next save kept what that moved. Start loading them now, while
			// the media is fetched, and wait before the titles are built.
			const templateFontsReady = import("@/lib/fonts/render-fonts")
				.then((m) => m.ensureTemplateFonts(orProject, { timeoutMs: 4000 }))
				.catch(() => []);

			// Media saved on this device: a `local://` src names a blob in
			// IndexedDB, so put the blob back before anything tries to fetch it.
			if (orProject.mediaLibrary.items.some((item) => item.originalUrl?.startsWith("local://"))) {
				(orProject.mediaLibrary as { items: typeof orProject.mediaLibrary.items }).items =
					await attachLocalMediaBlobs(orProject.mediaLibrary.items);
				// And their names: the edit names such a file only by its src, so
				// the save lists them beside it (services/local-media-names.ts).
				(orProject.mediaLibrary as { items: typeof orProject.mediaLibrary.items }).items =
					await nameLocalMedia(orProject.mediaLibrary.items, templateId);
			}
			// A guest's library media that no clip used is kept on This computer
			// and listed with the project (services/guest-library-keep.ts): the
			// items still there go back in the library, on the same blobs.
			if (guest) {
				(orProject.mediaLibrary as { items: typeof orProject.mediaLibrary.items }).items =
					await restoreKeptLibrary(orProject.mediaLibrary.items, templateId);
			}

			// Overlap the two heavy "second gate" steps with the media fetch / TTS
			// work below: pre-parse the large EditorInterface bundle and start
			// engine initialization now instead of waiting for this whole function
			// to resolve first. Both are idempotent (the dynamic import is cached;
			// engine `initialize()` no-ops if already initializing/initialized), so
			// EditorInterface's own init simply reuses the in-flight work.
			void import("@/packages/actioneditor-editor/editor/EditorInterface").catch(() => {
				/* the LazyEditorInterface fallback will surface any real load error */
			});
			void import("@/packages/actioneditor-editor/stores/engine-store")
				.then(({ useEngineStore }) => useEngineStore.getState().initialize())
				.catch((e) =>
					console.warn("[OpenReelEditorHost] Engine warm-up failed:", e),
				);

			// URL migration (Supabase → permanent GHL) is deferred to the
			// background after the editor is interactive — see
			// `migrateAssetUrlsInBackground`, fired below once editorReady is set.
			// The original URLs remain valid for in-session preview + hydration.

			// Fetch remote media (TTS audio, video, images) into blobs so the
			// OpenReel engines can decode and play them.
			//
			// Source videos can be hundreds of MB to several GB (e.g. a 60-min
			// recording). Buffering all of them into memory before the editor
			// appears is the dominant first-load cost. So split the work:
			//   • eager  — images + audio (small): block editor load on these.
			//   • deferred — videos: hydrate in the BACKGROUND after the editor
			//     is interactive. Until a video's blob lands, Preview streams
			//     frames straight from its remote URL (see decodeClipFrame /
			//     mediabunny UrlSource fallbacks), so the timeline is usable
			//     immediately and just gets faster once hydrated.
			const itemsToFetch = orProject.mediaLibrary.items.filter(
				(item) => item.originalUrl && !item.blob,
			);
			const eagerItems = itemsToFetch.filter(
				(item) =>
					item.type !== "video" && isEagerlyFetchableMediaUrl(item.originalUrl),
			);
			const deferredVideoItems = itemsToFetch.filter((item) => item.type === "video");

			if (eagerItems.length > 0) {
				const results = await Promise.allSettled(
					eagerItems.map(async (item) => {
						const controller = new AbortController();
						const timer = setTimeout(() => controller.abort(), EAGER_MEDIA_FETCH_MS);
						try {
							const res = await fetch(item.originalUrl!, { signal: controller.signal });
							if (!res.ok) throw new Error(`${res.status} fetching ${item.originalUrl}`);
							return { id: item.id, blob: await res.blob() };
						} finally {
							clearTimeout(timer);
						}
					}),
				);
				for (const result of results) {
					if (result.status !== "fulfilled") continue;
					const { id, blob } = result.value;
					const idx = orProject.mediaLibrary.items.findIndex((m) => m.id === id);
					if (idx !== -1) {
						(orProject.mediaLibrary.items as Array<typeof orProject.mediaLibrary.items[number]>)[idx] = {
							...orProject.mediaLibrary.items[idx],
							blob,
							isPlaceholder: false,
						};
					}
				}
			}


			// Generate TTS for clips that have text config but no audio URL.
			// Raw clip data preserves the original ShotStack asset fields.
			const rawClips = orProject._shotstack?.rawClipData ?? {};

			// Only the TTS service is needed during editor load (to synthesize
			// audio for text-to-speech clips that have no audio URL yet). STT and
			// FFmpeg are loaded lazily by their own call sites (transcription,
			// trimming), so we don't pay their multi-MB WASM cost on every editor
			// open. And skip even TTS when no clip actually needs it.
			const needsTts = Object.values(rawClips).some((raw) => {
				const origAsset = (raw as Record<string, unknown>).originalAsset as
					| Record<string, unknown>
					| undefined;
				return (
					!!origAsset &&
					String(origAsset.type).toLowerCase() === "text-to-speech" &&
					!origAsset.src &&
					!!String(origAsset.text || "")
				);
			});
			if (needsTts) {
				await ensureTTSLoaded();
			}
			const ttsUploadPromises: Array<Promise<void>> = [];
			// Generate all clips' TTS concurrently. The Kokoro bridge runs ONNX
			// inference in a single Web Worker that processes messages one at a
			// time, so concurrent calls are serialized safely inside the worker
			// while their main-thread work (duration decode, etc.) overlaps. Each
			// task writes its own media item index, so there's no shared-state
			// race. (Most templates have 0-1 TTS clips; this helps multi-TTS ones.)
			await Promise.all(
				Object.entries(rawClips).map(async ([clipId, raw]) => {
					const origAsset = (raw as Record<string, unknown>).originalAsset as Record<string, unknown> | undefined;
					if (!origAsset || String(origAsset.type).toLowerCase() !== "text-to-speech") return;
					if (origAsset.src) return; // already has audio URL (handled above)

					const ttsText = String(origAsset.text || "");
					if (!ttsText) return;

					// Find the clip's mediaId so we can attach the generated blob
					const clip = orProject.timeline.tracks
						.flatMap((t) => t.clips)
						.find((c) => c.id === clipId);
					if (!clip) return;

					const idx = orProject.mediaLibrary.items.findIndex((m) => m.id === clip.mediaId);
					if (idx === -1) return;

					try {
						const voice = String(origAsset.voice || origAsset.localVoice || "");
						const result = await generateTTS(ttsText, voice ? { voiceId: voice } : undefined);
						(orProject.mediaLibrary.items as Array<typeof orProject.mediaLibrary.items[number]>)[idx] = {
							...orProject.mediaLibrary.items[idx],
							blob: result.blob,
							originalUrl: orProject.mediaLibrary.items[idx].originalUrl || undefined,
							isPlaceholder: false,
							metadata: {
								...orProject.mediaLibrary.items[idx].metadata,
								duration: result.duration,
							},
						};
						const actualDuration = result.duration;
						if (actualDuration > 0) {
							const clipRef = orProject.timeline.tracks
								.flatMap((t) => t.clips)
								.find((c) => c.id === clipId);
							if (clipRef) {
								(clipRef as { duration: number; outPoint: number }).duration = actualDuration;
								(clipRef as { duration: number; outPoint: number }).outPoint = clipRef.inPoint + actualDuration;
							}
						}

						// Upload the TTS blob to persistent storage (GHL / Supabase)
						// so the template doesn't need to regenerate audio on next open.
						const capturedIdx = idx;
						const capturedClipId = clipId;
						ttsUploadPromises.push(
							uploadMediaBlob({
								blob: result.blob,
								filename: `tts_${clipId.slice(0, 8)}.wav`,
								contentType: "audio/wav",
								templateId,
								context,
							}).then((url) => {
								// Persist the URL so round-trip save embeds it as asset.src. The
								// open project has this very object, and nobody changed it.
								autoSaveManager.carryProjectSaved(
									() => {
										origAsset.src = url;
									},
									{ toSave: true },
								);
								const item = orProject.mediaLibrary.items[capturedIdx];
								if (item) {
									(orProject.mediaLibrary.items as Array<typeof orProject.mediaLibrary.items[number]>)[capturedIdx] = {
										...item,
										originalUrl: url,
									};
								}
								console.log(`[OpenReelEditorHost] TTS audio for clip ${capturedClipId} uploaded to ${url}`);
							}).catch((err) => {
								console.warn(`[OpenReelEditorHost] TTS upload failed for clip ${capturedClipId} (audio still works in-session):`, err);
							}),
						);
					} catch (err) {
						console.warn(`[OpenReelEditorHost] TTS generation failed for clip ${clipId}:`, err);
					}
				}),
			);

			// Fire uploads in the background — don't block editor load.
			// When uploads finish, patch the live Zustand stores so Save picks up the URLs.
			if (ttsUploadPromises.length > 0) {
				Promise.allSettled(ttsUploadPromises).then(async (results) => {
					const uploaded = results.filter((r) => r.status === "fulfilled").length;
					if (uploaded > 0) {
						console.log(`[OpenReelEditorHost] ${uploaded}/${results.length} TTS audio files persisted to storage`);
						try {
							const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
							// Skip patching while a generation run owns the shared store —
							// it would clobber the in-flight generated project. The URLs
							// are non-critical for in-session playback and Save re-resolves them.
							if (useProjectStore.getState().generationInProgress) {
								console.log("[OpenReelEditorHost] Skipping TTS store patch — generation in progress");
								return;
							}
							const currentProject = useProjectStore.getState().project;
							const updatedItems = currentProject.mediaLibrary.items.map((item) => {
								const orItem = orProject.mediaLibrary.items.find((m) => m.id === item.id);
								if (orItem?.originalUrl && !item.originalUrl) {
									return { ...item, originalUrl: orItem.originalUrl };
								}
								return item;
							});
							// An address arriving is not an edit: nobody has changed anything yet.
							autoSaveManager.carryProjectSaved(() =>
								useProjectStore.setState({
									project: {
										...currentProject,
										mediaLibrary: { ...currentProject.mediaLibrary, items: updatedItems },
									},
								}),
							);

							const meta = useShotstackMetadataStore.getState().getMetadata();
							if (meta.rawClipData) {
								useShotstackMetadataStore.getState().setMetadata({ ...meta });
							}
						} catch (err) {
							console.warn("[OpenReelEditorHost] Failed to patch stores after TTS upload:", err);
						}
					}
				});
			}

			projectRef.current = orProject;

			// The titles' faces, started above: the reflow below measures with them.
			await templateFontsReady;

			// Everything the saved template holds outside its ShotStack assets: the
			// SVGs, shapes and titles from the side-band records (with the extension
			// blob applied and merge-bound titles reflowed), and from the blob the
			// Lottie, sticker and 3D clips with their rows, masks, particles, speed,
			// colour, motion tracking, photo layers, motion specs, media flags and
			// clip crops. An agent's open, an idle wake, a tab switch and every
			// render come through this same function, so the template opens the same
			// way for a person as for an agent. The host's own copy restored neither
			// the Lottie, sticker and 3D clips nor the motion tracking, and the next
			// save wrote the template without them.
			await reconstructTemplateGraphics(orProject as never, {
				fetchSvgText: async (url) => {
					const controller = new AbortController();
					const timer = setTimeout(() => controller.abort(), EAGER_MEDIA_FETCH_MS);
					try {
						const res = await fetch(url, { signal: controller.signal });
						if (!res.ok) {
							console.warn(`[SVG] Failed to fetch ${url}: ${res.status}`);
							return null;
						}
						return await res.text();
					} finally {
						clearTimeout(timer);
					}
				},
			});

			if (orProject._shotstack?.htmlClipData) {
				setHostInitStatus("preparingGraphics");
				await drawHtmlClips(orProject);
			}
			const [{ useProjectStore }] = await Promise.all([
				import("@/packages/actioneditor-editor/stores/project-store"),
			]);

			const store = useProjectStore.getState();

			// Set when this load waited for a generation run: the editor is on screen by then.
			let editorOnScreen = false;
			// This template's clips, metadata and undo history arrive together, or not
			// at all: while a generation run or an MCP session holds the shared store,
			// its metadata and history are the ones that describe its project.
			const applyLoadedTemplate = async () => {
				const projectStore = useProjectStore.getState();
				// A row that an editor closed during a run has left on this template.
				takeRowOff();
				adoptTemplateMetadata(useShotstackMetadataStore as never, orProject._shotstack, [
					OPENREEL_EXT_MERGE_KEY,
					EDIT_HISTORY_MERGE_KEY,
				]);
				// A save of this project may only go to this template's row.
				bindProjectToTemplate(orProject.id, templateId);
				setOpenTemplateLineage({ templateId, ...origin });
				// With a library list of its own: what arrives later (a video's file and
				// size, an address that lasts) is also patched into `orProject`, in
				// place. In a list both had, that changed the open project before it
				// could be told from an edit.
				const opened = {
					...orProject,
					mediaLibrary: { ...orProject.mediaLibrary, items: [...orProject.mediaLibrary.items] },
				};
				projectStore.loadProject(opened as Parameters<typeof projectStore.loadProject>[0]);
				// The row's copy, unchanged: nothing for a tick to write back (and move
				// the row's version under an agent or another tab) until it changes.
				// Marked in the same step as the load, so no edit is counted with it.
				// Not when this open generated narration: its length and, once
				// uploaded, its file's URL are for the first tick to write, or every
				// open would generate and upload it again.
				const generatedNarration = ttsUploadPromises.length > 0;
				if (!generatedNarration) autoSaveManager.markProjectLoaded();
				else autoSaveManager.markProjectOpened();
				// The undo steps saved with the template (its EDIT_HISTORY merge field),
				// in the same step as the load: every save writes the stack as the
				// template's history. They used to come back after the keying below,
				// so a load with the editor on screen (deferred behind a generation
				// run) could save the empty stack meanwhile, or sync it into the merge
				// field this read from.
				const restored = restoreEditHistory(useProjectStore.getState(), savedHistoryJson(orProject._shotstack));
				noteHistoryBase(templateId, orProject._shotstack);
				if (restored > 0) {
					console.log(`[OpenReelEditorHost] Restored ${restored} history entries from EDIT_HISTORY merge field`);
				}
				const keyed = await keyPendingMotionGraphics(orProject);
				// Graphics composed as recipes are keyed on every open until a save
				// keeps them. Before the editor mounts no edit can land (an agent's
				// waits for `editorInitializing`), so the keyed copy still counts as
				// loaded. With the editor on screen (this load waited for a generation
				// run) a person may edit while it keys: the keying reads as a change.
				if (keyed && !editorOnScreen && !generatedNarration) autoSaveManager.markProjectLoaded();
				else if (keyed && !editorOnScreen) autoSaveManager.markProjectOpened();
			};

			// Belt-and-suspenders: if a generation run is already active, it owns the
			// shared store. Don't run the destructive loadProject now (it would wipe
			// out the run's project mid-flight — the cause of "Clip with ID ... not
			// found" on slow machines). Instead, DEFER it: load this editor's project
			// once the run releases the store. Without this, opening the editor while
			// a background generation run is active leaves it permanently blank.
			if (store.generationInProgress) {
				console.warn(
					"[OpenReelEditorHost] Deferring loadProject — a generation run owns the store; will load when it finishes.",
				);
				const unsubscribeGen = useProjectStore.subscribe(
					(s) => s.generationInProgress,
					(inProgress) => {
						if (inProgress) return;
						unsubscribeGen();
						if (mcpOwnsStore()) {
							console.warn(
								"[OpenReelEditorHost] Skipping deferred loadProject — MCP editor owns the store.",
							);
							void followStore().catch((err) => console.warn("[OpenReelEditorHost] the open project's template:", err));
							return;
						}
						editorOnScreen = true;
						void applyLoadedTemplate().catch((err) => {
							console.warn("[OpenReelEditorHost] Deferred template load failed:", err);
						});
						console.log(
							"[OpenReelEditorHost] Generation run finished — loaded deferred project.",
						);
					},
				);
			} else if (mcpOwnsStore()) {
				console.warn(
					"[OpenReelEditorHost] Skipping loadProject — MCP editor owns the store (would wipe in-flight authoring).",
				);
				await followStore().catch((err) => console.warn("[OpenReelEditorHost] the open project's template:", err));
			} else {
				await applyLoadedTemplate();
			}

			// Announce that the editor has done its one-time load. The generation
			// pipeline waits on this before snapshotting the editor session.
			store.setEditorInitializing?.(false);
			store.setEditorInitialized?.(true);
			reportClipNotices(loadNotices);

			storesLoadedRef.current = true;
			// Set cloud source URLs early so the storage-destination and project
			// lists can fetch as soon as the editor chrome mounts
			(window as unknown as Record<string, unknown>).__mediaEditorCloudSources = {
				projectMediaUrl: context.projectMediaUrl || null,
				userId: context.userId || null,
				ghlLocationsUrl: context.ghlLocationsUrl || "/api/ghl/locations/mine",
				ghlBrowseUrl: context.ghlBrowseUrl || "/api/ghl/media/browse",
				ghlBrowseSharedUrl: context.ghlBrowseSharedUrl || "/api/ghl/media/browse-shared",
				mediaSearchUrl: context.mediaSearchUrl || "/api/media/search",
				ghlActivation: context.ghlActivation || null,
			};
			setEditorReady(true);

			// Migrate any Supabase URLs to permanent GHL URLs in the
			// background (no-op when everything is already GHL). A guest has no
			// account to migrate into.
			if (!guest) {
				void migrateAssetUrlsInBackground(orProject);
			}

			// Hydrate the deferred (large) video source blobs in the background.
			// The editor is already interactive; Preview streams from the remote
			// URL until each blob lands, then switches to the local blob.
			void hydrateDeferredVideoBlobs(
				deferredVideoItems,
				orProject,
				setMediaHydration,
			);
		} catch (err) {
			console.error("[OpenReelEditorHost] Failed to initialize:", err);
			setLoadError(err instanceof Error ? err.message : tRef.current("unknownInitError"));
			// Clear the in-flight flag so a queued generation run doesn't wait
			// forever for a load that has failed.
			try {
				const { useProjectStore } = await import(
					"@/packages/actioneditor-editor/stores/project-store"
				);
				useProjectStore.getState().setEditorInitializing?.(false);
			} catch {
				/* store unavailable — ignore */
			}
		}
	}, [opened]);

	useEffect(() => {
		initializeEditor();
		return () => {
			// On unmount/re-init, mark the editor uninitialized so a generation run
			// started before the next load waits for the fresh host to be ready.
			void import("@/packages/actioneditor-editor/stores/project-store").then(
				({ useProjectStore }) => useProjectStore.getState().setEditorInitialized?.(false),
			);
		};
	}, [initializeEditor]);

	// Auto-sync clipUndoStack → EDIT_HISTORY merge field (debounced 2s)
	useEffect(() => {
		if (!editorReady) return;
		let timer: ReturnType<typeof setTimeout>;
		let unsubscribe: (() => void) | undefined;

		(async () => {
			const { useProjectStore } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			unsubscribe = useProjectStore.subscribe(
				(state) => state.clipUndoStack,
				(stack) => {
					clearTimeout(timer);
					timer = setTimeout(() => {
						const json = serializeHistory(stack);
						useShotstackMetadataStore.getState().updateMergeValue(EDIT_HISTORY_MERGE_KEY, json);
					}, 2000);
				},
			);
		})();

		return () => {
			clearTimeout(timer);
			unsubscribe?.();
		};
	}, [editorReady]);

	// `attach: false` saves without filing the template under the selected
	// pipeline. Only an explicit Save files it: the autosave and the saves
	// before open / clone / import run whichever pipeline the rail shows, so
	// switching pipelines then editing used to add the open template there.
	// `rethrow` is for callers that must know the save failed (the Save button,
	// autosave, a render that needs the saved copy): the failure is shown here
	// unless `callerReports` says the caller shows it itself (the Toolbar's
	// toast). `expectedVersion` saves over that version of the row, and
	// `resolvingConflict` is the banner's own save. A built-in, or somebody
	// else's template, is saved as a copy of one's own (named `copyName`), which
	// then opens; `stay` leaves that to the caller, who opens something else, and
	// with `inPlace` the editor goes on there without a page load, which would end
	// what the caller has under way (an export). `forRow` is the table row whose
	// own template it goes to: that one has the project as the row is shown on it.
	// A project that has no template yet (an agent started it here) gets one of
	// its own, and the editor goes on there. `uploadWaitMs` is how long a file on
	// its way up is waited for. Resolves with the template it was saved to, or
	// with nothing when it was not saved.
	const thumbnailPace = useRef(atMostEvery(WITH_AUTO_SAVES_MS));
	const savedShownAt = useRef(0);
	const saveRef = useRef<((opts?: SaveOptions) => Promise<string | undefined>) | null>(null);
	const saveProject = useCallback(async (opts?: SaveOptions): Promise<string | undefined> => {
		if (!storesLoadedRef.current) return;
		if (conflictRef.current && !opts?.resolvingConflict) {
			// A newer version is waiting on the person's choice. Saving now is the
			// overwrite the banner exists to prevent.
			const err = new TemplateConflictError(conflictRef.current.name);
			if (opts?.rethrow) throw err;
			return;
		}
		// Autosave is the one caller passing rethrow alone. It saves a few seconds
		// after each change, so it says "Saved" once a minute and not that it is saving.
		const personAsked =
			opts?.rethrow !== true || !!opts?.callerReports || !!opts?.resolvingConflict;
		// What is changed under a table row may suit that row alone, so it is not
		// saved by itself. Asked before anything is waited for: the row is taken off
		// as the editor is left.
		const underRow = () => rowShown() && !opts?.targetTemplateId;
		if (!personAsked && underRow()) return;
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		await loadProjectEdit();
		/** Whether something stands in the open project's place. The person is told so; a save by itself is left for later. */
		const isCovered = (): boolean => {
			let by: "rowPreviewed" | "generateRendering" | null = underRow() ? "rowPreviewed" : null;
			// A generation run has its own project in the shared store, and this save
			// writes to the open template. The lock pauses autosave and restores the
			// session; this covers the button, and a run that found the editor still
			// loading and so has nothing to restore.
			if (useProjectStore.getState().generationInProgress && !opts?.targetTemplateId) by = "generateRendering";
			if (by && personAsked) throw new Error(tRef.current(by));
			return by !== null;
		};
		if (isCovered()) return;
		// What is in the store: the open template's project, one that has no template
		// yet, or another template's, for as long as it takes this editor to hear of
		// it. Without being asked it writes to no template but the open one, and not
		// to that when it is a built-in or somebody else's.
		const openProject = () => useProjectStore.getState().project.id;
		const startedWith = openProject();
		const loadsThen = autoSaveManager.loads;
		/** Another project was loaded since. It may go by the same id: a built-in opened again, while the save is of the copy made of it. */
		const isAnother = () => openProject() !== startedWith || autoSaveManager.loads !== loadsThen;
		const nowhereToSave = () =>
			!personAsked &&
			!opts?.targetTemplateId &&
			!!boundTemplateFor(openProject()) &&
			!(canAutoSave && belongsToTemplate(openProject(), activeTemplateId));
		if (nowhereToSave()) return;
		if (personAsked) setSaveState("saving");
		const showSaved = () => {
			if (!personAsked && Date.now() - savedShownAt.current < WITH_AUTO_SAVES_MS) return;
			savedShownAt.current = Date.now();
			setSaveState("saved");
			setTimeout(() => setSaveState("idle"), 2000);
		};
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		let endTurn: (() => void) | null = null;
		// The copy this save made of a template it may not write to, until it holds this tab's edit.
		let unfinishedCopy: string | null = null;
		try {
			if (savesLocally) {
				await keepLocalFiles();
			} else {
				// A file added from this computer is in the template row only once it
				// is uploaded (packages/actioneditor-editor/services/local-media-persist.ts).
				// A save a person asked for waits for the uploads under way and retries
				// the failed ones; every save names a clip whose file is still only in
				// this browser, where it used to be written as a placeholder unsaid.
				const { settleLocalMediaForSave } = await import(
					"@/packages/actioneditor-editor/services/local-media-persist"
				);
				await settleLocalMediaForSave({
					wait: personAsked,
					retry: personAsked,
					warnEveryTime: personAsked,
					waitMs: opts?.uploadWaitMs,
				});
				await replaceExpiringUrls();
			}
			// One save at a time: two at once name the same version of the row, and
			// the second was taken for somebody else's.
			endTurn = await takeSaveTurn();
			// Waiting for uploads and for its turn can take a while: a run may have
			// begun, or another project taken the place of the one to save.
			if (isCovered()) return;
			if (nowhereToSave()) return;
			if (isAnother()) {
				if (!personAsked) return;
				throw new Error("Refused to save: another project took the place of the one to save");
			}
			const {
				project: currentProject,
				items: libraryItems,
				edit,
				extensions,
				mergeValues,
				notices,
				leavesFilesOut,
			} = buildProjectEdit(savesLocally ? "device" : "row", opts?.forRow);
			// What this save writes, for marking it saved once the row has it: an
			// edit made while the save is on the network is not in it. In the step
			// that built the edit, so the two are of one project.
			const savedProjectHash = autoSaveManager.projectHash();
			// A save that takes long may find another project in this one's place. A run
			// only borrows the store, and puts this one back.
			const generating = () => useProjectStore.getState().generationInProgress;
			const isReplaced = () => !generating() && isAnother();
			/** Whether the page goes to the template this save made: not away from what was opened since, or is about to be. */
			const goesThere = () => !opts?.stay && !leftRef.current && !leavingRef.current && !generating() && !isReplaced();
			// The store and this callback's template id can disagree for as long as a
			// tab switch takes: the next template is in the store before the host has
			// re-rendered with its id. Writing then puts one template's edit over the
			// other's row, so refuse. A project on this device too: a guest's agent
			// opens one in place.
			if (!opts?.targetTemplateId) {
				assertSaveTarget(currentProject.id, activeTemplateId, "OpenReelEditorHost");
			}
			// Started here by an agent and never saved: until 2027-01 it was written
			// over the template that had been open before it.
			const isNew = !opts?.targetTemplateId && !boundTemplateFor(currentProject.id);
			const name = isNew ? opts?.copyName || currentProject.name.trim() || "Untitled Template" : activeTemplateName;
			// An oversized blob comes back from the save as an opaque 413, so it is
			// reported here, with the bucket named.
			if (extensions) assertExtensionsWithinBudget(extensions);
			for (const [field, value] of Object.entries(mergeValues)) {
				useShotstackMetadataStore.getState().updateMergeValue(field, value);
			}
			// The steps the caps left out (the oldest past them), said with each save:
			// they stay undoable in this tab but are not saved with the template.
			const historyNote = historyTrimNote(lastHistoryTrim());
			if (historyNote) console.warn(`[OpenReelEditorHost] ${opts?.targetTemplateId ?? activeTemplateId}: ${historyNote}`);
			reportClipNotices(notices);

			/** The template whose project this is: another one than this callback's for a new project, once it has its own. */
			let openId = activeTemplateId;
			/** The project lives there from here on, and the editor with it. */
			const startOn = (id: string, as = name) => {
				openId = id;
				bindProjectToTemplate(currentProject.id, id);
				noteHeldSessionTemplate(id);
				follow({ id, name: as, isBuiltin: false, isOwned: true });
			};
			let targetId = opts?.targetTemplateId?.trim() || activeTemplateId;

			// A template that lives in this browser: write it and stop. Narration
			// and captions keep their blobs in the project; nothing is uploaded.
			if (savesLocally) {
				const localId = isLocalTemplateId(targetId) && !isNew ? targetId : newLocalTemplateId();
				// A guest's library media that no clip uses goes to This computer now,
				// and the row lists it so the next open puts it back in the library.
				const inRun = generating();
				const keptLibrary = guest
					? await keepLibraryForSave(
							{ ...currentProject, mediaLibrary: { ...currentProject.mediaLibrary, items: libraryItems } },
							{ generating: inRun },
						)
					: undefined;
				if (localId === activeTemplateId) noteSaveSent(edit, savedProjectHash);
				const written = await writeLocalTemplate({
					id: localId,
					name,
					edit: edit as Record<string, unknown>,
					...(keptLibrary ? { library: keptLibrary } : {}),
					// What each file the edit holds by `local://` src is called; while a
					// generation run has the store, the row keeps the list it has.
					...(inRun ? {} : { media: localMediaEntries(libraryItems) }),
				});
				if (isNew) startOn(localId);
				autoSaveManager.markProjectSaved(savedProjectHash);
				// Opened from a WordPress site: the draft above is kept, then the site gets it.
				await getExternalHost()?.projects?.afterLocalSave({
					localId,
					name,
					edit: edit as Record<string, unknown>,
					savedAt: written.updatedAt,
					auto: !personAsked,
				});
				showSaved();
				if (localId !== openId && goesThere()) openEditorAddress(editorHref(context, localId));
				return localId;
			}

			// A built-in, or somebody else's template, is never written to. The row
			// is cloned, and the save goes on to write this tab's edit to the clone:
			// until 2027-01 it stopped there, and the copy opened without a change
			// that had been made.
			const copyName = opts?.copyName || `${name} (copy)`;
			const copyOpenTemplate = async (): Promise<string> => {
				const cloneRes = await fetch(`${context.templatesApiBase}/${activeTemplateId}/clone${qs}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name: copyName }),
				});
				if (!cloneRes.ok) throw new Error(`Clone failed: ${cloneRes.status}`);
				const cloneData = await cloneRes.json();
				const clonedId = cloneData.id || cloneData.templateId;
				if (!clonedId) throw new Error("No template ID returned from clone");
				unfinishedCopy = clonedId;
				return clonedId;
			};
			if (isNew) {
				const createRes = await fetch(`${context.templatesApiBase}${qs}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name, edit }),
				});
				if (!createRes.ok) throw new Error(`Create template failed: ${createRes.status}`);
				const created = await createRes.json();
				targetId = created.id || created.templateId;
				if (!targetId) throw new Error("No template ID returned from create");
				noteTemplateVersion(targetId, recordSavedRow(targetId, created, edit));
				startOn(targetId);
			} else if (activeBuiltin && !opts?.targetTemplateId) {
				targetId = await copyOpenTemplate();
			}

			// Synthesize narration (Kokoro) for text-to-speech clips, host the
			// audio, swap them to plain `audio` assets, and sync paired captions
			// to the generated word timings. Runs BEFORE the caption SRT step so
			// the SRT is built from the same timings (preview == render == captions).
			try {
				const { uploadNarrationForEdit } = await import("@/lib/narration/sync");
				await uploadNarrationForEdit(edit as unknown as Record<string, unknown>, targetId, context);
			} catch (err) {
				console.warn("[OpenReelEditorHost] Narration generation failed:", err);
			}

			// Generate + upload per-word SRTs for caption clips and rewrite them
			// to rich-caption assets with a HighLevel `src`. Runs client-side so
			// the editor reflects the final shape; the server save hook de-dupes
			// (reuses these URLs) and persists the caption_srt_assets DB column.
			try {
				await uploadCaptionSrtsForEdit(edit as unknown as Record<string, unknown>, targetId, context);
			} catch (err) {
				console.warn("[OpenReelEditorHost] Caption SRT upload failed:", err);
			}

			// The version this tab loaded or last saved rides the save, and the
			// route refuses it once the row has moved on. A tab left open used to
			// write its whole older copy over whatever had been saved since.
			// With it, the edit-history steps this tab has had: the route keeps
			// every other step in the row (one another session saved), which a
			// save over a row that moved on ("Keep mine") would otherwise drop.
			const historyBase = historyBaseFor(targetId);
			const patchEdit = (expected: string | null) =>
				fetch(`${context.templatesApiBase}/${targetId}${qs}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						edit,
						...(expected ? { expected_updated_at: expected } : {}),
						...(historyBase ? { history_base: historyBase } : {}),
					}),
				});
			if (targetId === activeTemplateId) noteSaveSent(edit, leavesFilesOut ? "" : savedProjectHash);
			const heldVersion =
				opts?.expectedVersion ??
				heldTemplateVersion(targetId) ??
				syncedTemplate(targetId)?.updatedAt ??
				null;
			let saveRes = await patchEdit(heldVersion);
			if (saveRes.status === 409) {
				const refusal = await saveRes.clone().json().catch(() => null);
				if (isTemplateChangedResponse(saveRes.status, refusal)) {
					// Moved on how? A rename or a change of projects moves updated_at
					// too; only a different edit is someone else's work.
					const rowRes = await fetch(`${context.templatesApiBase}/${targetId}${qs}`, {
						credentials: "include",
					});
					const row = rowRes.ok
						? ((await rowRes.json()) as { edit?: unknown; updated_at?: string; name?: string })
						: null;
					// The refusal names the save that won when the row cannot be read.
					const serverUpdatedAt =
						(typeof row?.updated_at === "string" ? row.updated_at : "") ||
						currentVersionFromRefusal(refusal) ||
						"";
					const decision = row
						? decideRefusedSave({
								serverFingerprint: editFingerprint(row.edit),
								syncedFingerprint: syncedTemplate(targetId)?.fingerprint,
								outgoingFingerprint: editFingerprint(edit),
								hasUnsavedChanges: autoSaveManager.hasUnsavedProjectChanges(),
								// The banner's "Keep mine" named the version it read: a
								// refusal there is a third save, and the person is asked again.
								alreadyRetried: !!opts?.expectedVersion,
							})
						: "conflict";
					if (decision === "retry" && serverUpdatedAt) {
						noteTemplateVersion(targetId, serverUpdatedAt);
						saveRes = await patchEdit(serverUpdatedAt);
					}
					if (
						saveRes.status === 409 &&
						isTemplateChangedResponse(409, await saveRes.clone().json().catch(() => null))
					) {
						const name =
							typeof row?.name === "string" && row.name.trim() ? row.name : activeTemplateName;
						if (decision === "load-newer" && targetId === openId) {
							setSaveState("idle");
							if (!leftRef.current && !isReplaced()) await loadNewerRef.current?.();
							return;
						}
						// The banner is about the template that is open: "Load newer" opens that again.
						if (targetId !== openId) throw new TemplateConflictError(name, false);
						if (!isReplaced()) {
							enterConflict({
								templateId: targetId,
								name,
								serverUpdatedAt: serverUpdatedAt || new Date().toISOString(),
							});
						}
						throw new TemplateConflictError(name);
					}
				}
			}
			if (!saveRes.ok && saveRes.status === 404 && !activeOwned && !isNew && !opts?.targetTemplateId) {
				targetId = await copyOpenTemplate();
				saveRes = await patchEdit(null);
			}
			if (!saveRes.ok) {
				const failure = (await saveRes.clone().json().catch(() => null)) as { error?: unknown } | null;
				const why = typeof failure?.error === "string" && failure.error ? ` ${failure.error}` : "";
				throw new Error(`Save failed: ${saveRes.status}${why}`);
			}
			// The row as it now stands is what this tab holds: the next save is
			// based on this version.
			const savedVersion = recordSavedRow(
				targetId,
				await saveRes.json().catch(() => null),
				edit,
			);
			if (savedVersion) noteTemplateVersion(targetId, savedVersion);
			const madeCopy = unfinishedCopy !== null;
			unfinishedCopy = null;
			// Saved somewhere new (Save as): that row holds this project now too.
			bindProjectToTemplate(currentProject.id, targetId);
			if (!isReplaced()) {
				autoSaveManager.markProjectSaved(savedProjectHash);
				// An agent's edits in this tab are in the row now too.
				noteSessionMatchesTemplate();
			}
			endTurn();
			if (opts?.resolvingConflict) leaveConflict();
			showSaved();
			if (targetId !== openId) {
				// "Save mine as a copy" keeps the copy out of the pipeline's groups, and a
				// table row's own template is that row's: no group is made from it.
				if (!opts?.resolvingConflict && !(opts?.targetTemplateId && opts.attach === false)) {
					await attachSavedTemplateToPipeline({
						templateId: targetId,
						name: madeCopy ? copyName : name,
						edit: edit as Record<string, unknown>,
					});
				}
				// What was changed while this save was on its way goes along, unless it was
				// changed for another table row. Should that fail, the copy has all but that,
				// and is not undone.
				const forRow = opts?.forRow;
				if (goesThere() && (!forRow || isShownRow(forRow)) && autoSaveManager.hasUnsavedProjectChanges()) {
					await saveRef
						.current?.({ targetTemplateId: targetId, forRow, attach: false, rethrow: true, resolvingConflict: opts?.resolvingConflict, stay: true })
						.catch((err) => console.warn("[OpenReelEditorHost] the last change is not in the copy:", err));
				}
				if (goesThere()) {
					if (opts?.inPlace) startOn(targetId, madeCopy ? copyName : name);
					else openEditorAddress(editorHref(context, targetId));
				}
				return targetId;
			}

			if (opts?.attach !== false) {
				await attachSavedTemplateToPipeline({
					templateId: targetId,
					name,
					edit: edit as Record<string, unknown>,
				});
			}

			// Fire-and-forget: capture a canvas thumbnail after save
			if (context.thumbnailUploadUrl) {
				const thumbUrl = context.thumbnailUploadUrl.replace(":id", targetId);
				const upload = () => {
					// Another template may be open by the time it is this one's turn.
					if (activeTemplateIdRef.current !== targetId) return;
					try {
						const canvas = document.querySelector<HTMLCanvasElement>(".openreel-editor canvas");
						if (canvas) {
							canvas.toBlob(async (blob) => {
								if (!blob) return;
								const fd = new FormData();
								fd.append("file", blob, "thumbnail.png");
								try { await fetch(thumbUrl, { method: "PUT", body: fd }); } catch { /* best-effort */ }
							}, "image/png");
						}
					} catch { /* ignore thumbnail errors */ }
				};
				void thumbnailPace.current.ask(upload, { now: personAsked });
			}
			return targetId;
		} catch (err) {
			console.error("[OpenReelEditorHost] Save failed:", err);
			if (unfinishedCopy) {
				// It has the template as it was, without this tab's edit.
				await fetch(`${context.templatesApiBase}/${unfinishedCopy}${qs}`, {
					method: "DELETE",
					credentials: "include",
				}).catch(() => undefined);
			}
			// "Save failed" alone leaves the user with nothing to act on, and some of
			// these are actionable — an oversized blob names the data to trim.
			const conflicted = err instanceof TemplateConflictError;
			const reason = err instanceof ExtensionsTooLargeError ? err.message : saveFailureReason(err);
			if (conflicted || opts?.callerReports) {
				// The banner says it, and stays, or the caller shows the reason (the
				// Toolbar's toast); a red toast beside either would only repeat it.
				setSaveState("idle");
			} else {
				setSaveError(reason);
				setSaveState("error");
				setTimeout(() => {
					setSaveState("idle");
					setSaveError(null);
				}, err instanceof ExtensionsTooLargeError ? 10000 : 6000);
			}
			// The Save button, autosave and a render waiting on the saved copy must
			// not read a failed save as done: the button flashed green, and autosave
			// recorded the project as saved and did not try again.
			// The caller reads the same reason the corner would have shown.
			if (opts?.rethrow) {
				throw conflicted || err instanceof ExtensionsTooLargeError
					? err
					: new Error(reason, { cause: err });
			}
		} finally {
			endTurn?.();
		}
	}, [activeTemplateId, activeTemplateName, activeBuiltin, activeOwned, canAutoSave, context, savesLocally, guest, enterConflict, leaveConflict, follow, noteSaveSent, activeTemplateIdRef]);
	const handleSave = useCallback((opts?: SaveOptions) => countSave(saveProject(opts)), [saveProject]);
	saveRef.current = handleSave;

	const handleUploadExport = useCallback(async (blob: Blob, format: string) => {
		reportDeviceActivity("Uploading a video");
		try {
			await exportAndUpload({
				exportBlob: blob,
				format,
				templateId: activeTemplateId,
				context,
				onProgress: setExportProgress,
			});
		} catch (err) {
			setExportProgress({
				phase: err instanceof Error ? err.message : tRef.current("uploadFailed"),
				progress: 0,
				complete: false,
				error: err instanceof Error ? err.message : tRef.current("uploadFailed"),
			});
		} finally {
			reportDeviceActivity(null);
		}
	}, [activeTemplateId, context]);

	const handleUploadBlob = useCallback(async (blob: Blob, filename: string, contentType: string): Promise<string> => {
		return uploadMediaBlob({ blob, filename, contentType, templateId: activeTemplateId, context });
	}, [activeTemplateId, context]);

	// Auto-save saves the project where it lives, on the cadence Settings →
	// General sets: this device for a guest, the template row for an owned
	// account template. What it may not save by itself, the save says (false).
	useEffect(() => {
		autoSaveManager.setProjectSaveGap(savesLocally ? 0 : ACCOUNT_SAVE_GAP_MS);
		autoSaveManager.setProjectSaver(async () => (await handleSave({ attach: false, rethrow: true })) ?? false);
		return () => autoSaveManager.setProjectSaver(null);
	}, [savesLocally, handleSave]);

	/**
	 * Save what is open before something else takes its place: an account's only
	 * when something was changed in it, so that looking at a template writes
	 * nothing (and makes no copy of a built-in, with narration made as it opened
	 * either). The template it was saved to; a failure is shown, and the caller
	 * goes on.
	 */
	const saveBeforeLeaving = useCallback(async (opts?: Pick<SaveOptions, "copyName" | "uploadWaitMs">): Promise<string | undefined> => {
		leavingRef.current++;
		const since = Date.now();
		try {
			await loadProjectEdit();
			// A save on its way goes first: it may have all there is, also of what was
			// changed under a table row ("Save as this row's template").
			await savesEnded();
			// Nothing is saved under a table row. What was changed is kept, and offered
			// when this template is opened again; the row stays, should the other one not open.
			if (rowShown()) {
				autoSaveManager.keepCopyNow({ evenOff: true });
				return undefined;
			}
			if (!savesLocally && autoSaveManager.hasUnsavedProjectChanges() === false) return undefined;
			if (!canAutoSave && autoSaveManager.standsAsOpened()) return undefined;
			const uploadWaitMs = opts?.uploadWaitMs === undefined ? undefined : Math.max(0, opts.uploadWaitMs - (Date.now() - since));
			return await handleSave({ ...opts, uploadWaitMs, attach: false, stay: true }).catch((err) => {
				console.warn("[OpenReelEditorHost] Save before leaving the template failed (continuing):", err);
				return undefined;
			});
		} finally {
			leavingRef.current--;
		}
	}, [savesLocally, canAutoSave, handleSave]);

	// `local`: a guest import that already keeps its files on this computer under
	// this template id (a PowerPoint import, PptxImportDialog), and their names.
	const handleImportAsNewTemplate = useCallback(async (
		edit: Record<string, unknown>,
		name?: string,
		local?: { id: string; media: LocalLibraryEntry[] },
	): Promise<void> => {
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";

		// 1. Save the current template first
		await saveBeforeLeaving();

		// A guest's new template lives in this browser too.
		if (guest) {
			const row = await writeLocalTemplate({
				id: local?.id ?? newLocalTemplateId(),
				name: name || "Imported Template",
				edit,
				...(local?.media.length ? { media: local.media } : {}),
			});
			getExternalHost()?.projects?.adoptNew(row.id, row.name);
			openEditorAddress(editorHref(context, row.id));
			return;
		}

		// 2. Create a new template from the imported JSON
		const createRes = await fetch(`${context.templatesApiBase}${qs}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: name || "Imported Template",
				edit,
			}),
		});
		if (!createRes.ok) throw new Error(`Create template failed: ${createRes.status}`);
		const createData = await createRes.json();
		const newId = createData.id || createData.templateId;
		if (!newId) throw new Error("No template ID returned from create");

		await attachSavedTemplateToPipeline({
			templateId: newId,
			name: name || "Imported Template",
			edit,
		});

		// 3. Navigate to the new template
		openEditorAddress(editorHref(context, newId));
	}, [context, saveBeforeLeaving, guest]);

	const handleCreateBlankTemplate = useCallback(async (): Promise<void> => {
		await handleImportAsNewTemplate(BLANK_TEMPLATE_EDIT, "Untitled template");
	}, [handleImportAsNewTemplate]);

	/** Templates saved in this browser, as the switcher lists them. */
	const listLocalRows = useCallback(async () => {
		const rows = await listLocalTemplates();
		return rows.map((t) => ({
			id: t.id,
			name: t.name,
			is_builtin: false,
			user_id: context.userId ?? "local",
			local: true,
		}));
	}, [context.userId]);

	/** List available templates (for the template switcher dropdown). */
	const handleListTemplates = useCallback(async (): Promise<
		Array<{
			id: string;
			name: string;
			is_builtin?: boolean;
			user_id?: string | null;
			/** Saved in this browser only ("On this device"). */
			local?: boolean;
		}>
	> => {
		// Local rows first: a guest has nothing else, and an account that made a
		// project before signing up finds it here under "On this device".
		const localRows = await listLocalRows().catch(() => []);
		const hostProjects = getExternalHost()?.projects;
		if (guest && hostProjects) return hostProjects.listRows(localRows);
		if (guest) return localRows;
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		const res = await fetch(`${context.templatesApiBase}${qs}`);
		if (!res.ok) throw new Error(`List templates failed: ${res.status}`);
		const data = await res.json();
		// API may return { templates: [...] } or directly [...]
		const list = Array.isArray(data) ? data : (data.templates ?? data.data ?? []);
		const remote = list.map((t: Record<string, unknown>) => ({
			id: (t.id || t.templateId) as string,
			name: (t.name || "Untitled") as string,
			is_builtin: !!t.is_builtin,
			user_id: typeof t.user_id === "string" ? t.user_id : null,
		}));
		return [...localRows, ...remote];
	}, [context, guest, listLocalRows]);

	// A guest's agent opens and saves this device's projects in place
	// (packages/actioneditor-editor/services/guest-local-template.ts): it reads which one
	// is open here, and after it opens or names one this editor saves there,
	// under that name, and a reload of the page opens it.
	useEffect(() => {
		if (!guest) return;
		const w = window as unknown as Record<string, unknown>;
		w.__mediaEditorLocalTemplate = {
			id: () => activeTemplateIdRef.current,
			adopt: (meta: { id: string; name: string }) => {
				if (!isLocalTemplateId(meta.id)) return;
				follow({ id: meta.id, name: meta.name, isBuiltin: false, isOwned: true });
			},
		};
		return () => {
			delete w.__mediaEditorLocalTemplate;
		};
	}, [guest, follow, activeTemplateIdRef]);

	// An account's agent, and the chat, put projects in this editor too
	// (packages/actioneditor-editor/editor/host-open-template.ts).
	useEffect(() => {
		if (guest) return;
		const w = window as unknown as Record<string, unknown>;
		const onScreen: EditorOnScreen = {
			id: () => activeTemplateIdRef.current,
			userId: context.userId ?? null,
			async saveBeforeLeaving() {
				// An AI app waits for the answer, and gives up on it after a minute.
				await saveBeforeLeaving({ uploadWaitMs: 45_000 });
				// What could not be saved, and what was changed while it was. A choice
				// between two versions goes with the project it was about.
				autoSaveManager.keepCopyNow();
				leaveConflict();
			},
			follow,
		};
		w[EDITOR_ON_SCREEN_KEY] = onScreen;
		return () => {
			if (w[EDITOR_ON_SCREEN_KEY] === onScreen) delete w[EDITOR_ON_SCREEN_KEY];
		};
	}, [guest, context.userId, saveBeforeLeaving, leaveConflict, follow, activeTemplateIdRef]);

	// A guest's library media that no clip uses goes to This computer as the
	// library changes, not only at a save (services/guest-library-keep.ts).
	useEffect(() => {
		if (!guest) return;
		let stop: (() => void) | undefined;
		let cancelled = false;
		void import("@/packages/actioneditor-editor/stores/project-store").then(({ useProjectStore }) => {
			if (!cancelled) stop = watchGuestLibrary(useProjectStore as never);
		});
		return () => {
			cancelled = true;
			stop?.();
		};
	}, [guest]);

	const openExistingInPlace = useCallback(
		async (otherTemplateId: string) => {
			const id = otherTemplateId.trim();
			if (!id) return;
			// Open already, unless an agent's new project has taken its place.
			const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
			if (id === activeTemplateIdRef.current && belongsToTemplate(useProjectStore.getState().project.id, id)) return;
			// A template in this browser, or a guest switching: the in-place load
			// reads from the templates API, so a page load serves these instead.
			if (guest || savesLocally || isLocalTemplateId(id)) {
				openEditorAddress(editorHref(context, id));
				return;
			}
			const { loadTemplateIntoStore } = await import(
				"@/lib/ai-director/load-template-into-store"
			);
			// The load itself moves this editor there (`follow`). It is open from then
			// on, while its files are still on their way: a save goes by it, and may
			// take the page to the copy it makes.
			leavingRef.current++;
			let onTheWay = true;
			const arrived = () => {
				if (onTheWay) leavingRef.current--;
				onTheWay = false;
			};
			try {
				await loadTemplateIntoStore({ templateId: id, context, hydrateMedia: true, onProjectLoaded: arrived });
			} finally {
				arrived();
			}
		},
		[context, guest, savesLocally, activeTemplateIdRef],
	);

	/**
	 * Open the newer version of the template this tab already has open, in
	 * place. Whatever this tab held is replaced: the person has confirmed that,
	 * or there is nothing unsaved (`unlessChanged`, which looks once more when
	 * the newer version is here).
	 */
	const loadNewerVersion = useCallback(async ({ unlessChanged = false }: { unlessChanged?: boolean } = {}): Promise<void> => {
		const id = activeTemplateIdRef.current;
		const [{ loadTemplateIntoStore }, { useProjectStore }] = await Promise.all([
			import("@/lib/ai-director/load-template-into-store"),
			import("@/packages/actioneditor-editor/stores/project-store"),
		]);
		let loaded = false;
		await loadTemplateIntoStore({
			templateId: id,
			context,
			hydrateMedia: true,
			// Changed in the meantime: the save of that is refused, and the person is asked.
			// And a project an AI app has begun here since is not this template's.
			onlyIf: () =>
				id === activeTemplateIdRef.current &&
				belongsToTemplate(useProjectStore.getState().project.id, id) &&
				(!unlessChanged || autoSaveManager.hasUnsavedProjectChanges() === false),
			onProjectLoaded: () => {
				loaded = true;
				// What the tab holds is the row again (the load marked it saved): nothing to
				// save, nothing in dispute, and a tick that found the newer version must not
				// put back the hash of the copy it replaced. In the step of the load: what is
				// changed while its pictures arrive is not let go with the rest.
				autoSaveManager.markProjectReloaded();
				// Only what somebody let go: a change made in the last moment before the load is offered.
				if (!unlessChanged) dropUnsaved();
			},
		});
		if (!loaded) return;
		const at = syncedTemplate(id)?.updatedAt;
		const time = at ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
		toast.info(time ? tRef.current("updatedAt", { time }) : tRef.current("updatedNewer"));
	}, [context, dropUnsaved, activeTemplateIdRef]);
	loadNewerRef.current = () => loadNewerVersion({ unlessChanged: true });

	/** Banner: keep this tab's edits as a template of their own; the original keeps the newer save. */
	const saveMineAsCopy = useCallback(async (): Promise<void> => {
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		const name = `${activeTemplateName} (my edits)`;
		// The row is made from the newer version only to exist; the save below
		// writes this tab's project onto it, then the page opens the copy.
		const rowRes = await fetch(`${context.templatesApiBase}/${activeTemplateIdRef.current}${qs}`, {
			credentials: "include",
		});
		if (!rowRes.ok) throw new Error(`Could not read the template (${rowRes.status})`);
		const row = (await rowRes.json()) as { edit?: unknown };
		const createRes = await fetch(`${context.templatesApiBase}${qs}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name, edit: row.edit }),
		});
		if (!createRes.ok) throw new Error(`Could not create the copy (${createRes.status})`);
		const created = (await createRes.json()) as { id?: string; templateId?: string };
		const copyId = created.id || created.templateId;
		if (!copyId) throw new Error("No template id came back for the copy");
		try {
			await handleSave({ targetTemplateId: copyId, attach: false, rethrow: true, resolvingConflict: true });
		} catch (err) {
			// The copy still holds the newer version under "(my edits)". Remove it so
			// the name does not lie; this tab keeps its edits and the banner stays.
			await fetch(`${context.templatesApiBase}/${copyId}${qs}`, { method: "DELETE", credentials: "include" }).catch(
				() => undefined,
			);
			throw err;
		}
	}, [context, activeTemplateName, handleSave, activeTemplateIdRef]);

	/** Banner: write this tab's version over the newer one, the person having confirmed. */
	const keepMine = useCallback(async (): Promise<void> => {
		const id = activeTemplateIdRef.current;
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		// Over the version as it is now, read here: a save that lands between this
		// read and the write is caught, and the person is asked again.
		const rowRes = await fetch(`${context.templatesApiBase}/${id}${qs}`, { credentials: "include" });
		if (!rowRes.ok) throw new Error(`Could not read the template (${rowRes.status})`);
		const row = (await rowRes.json()) as { updated_at?: unknown };
		if (typeof row.updated_at !== "string") throw new Error("The template's version could not be read");
		await handleSave({ attach: false, rethrow: true, resolvingConflict: true, expectedVersion: row.updated_at });
	}, [context, handleSave, activeTemplateIdRef]);

	// A tab that comes back into view asks whether the row moved on while it
	// was away. With nothing unsaved it takes the newer version; with changes of
	// its own the banner asks, before an autosave has to be refused to find out.
	useEffect(() => {
		if (savesLocally || !activeOwned || activeBuiltin) return;
		let lastCheck = 0;
		let checking = false;
		const check = async () => {
			if (document.visibilityState !== "visible" || checking || conflictRef.current) return;
			if (!storesLoadedRef.current || Date.now() - lastCheck < 15_000) return;
			// Set before the first await: focus and visibilitychange arrive together.
			checking = true;
			try {
				const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
				const id = activeTemplateIdRef.current;
				// Not while a run has the store, and not for a project an AI app has begun in the template's place.
				const holdsIt = () => {
					const { generationInProgress, project } = useProjectStore.getState();
					return !generationInProgress && belongsToTemplate(project.id, id);
				};
				if (!holdsIt()) return;
				// Null: autosave is not watching the project yet, so whether this tab
				// has changes of its own cannot be told. Its next save carries the
				// version and settles it.
				if (!syncedTemplate(id) || autoSaveManager.hasUnsavedProjectChanges() === null) return;
				lastCheck = Date.now();
				const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
				// In turn with this tab's saves: one that is on its way moves the row on
				// itself, and was taken for somebody else's.
				const endTurn = await takeSaveTurn();
				const row = await fetch(`${context.templatesApiBase}/${id}${qs}`, { credentials: "include" })
					.then((res) => (res.ok ? (res.json() as Promise<{ edit?: unknown; updated_at?: unknown; name?: unknown }>) : null))
					.finally(endTurn);
				const held = syncedTemplate(id);
				if (!row || !held || conflictRef.current) return;
				// Another template was opened, or a run has begun, in the meantime.
				if (id !== activeTemplateIdRef.current || !holdsIt()) return;
				const serverUpdatedAt = typeof row.updated_at === "string" ? row.updated_at : null;
				const decision = decideOnNewerRow({
					serverUpdatedAt,
					serverFingerprint: editFingerprint(row.edit),
					synced: held,
					// Read again now: an edit made while the row was fetched counts.
					hasUnsavedChanges: autoSaveManager.hasUnsavedProjectChanges() !== false,
				});
				if (!serverUpdatedAt || decision === "current") return;
				if (decision === "adopt-version") {
					noteTemplateVersion(id, serverUpdatedAt);
					noteTemplateSynced(id, serverUpdatedAt);
				} else if (decision === "load-newer") {
					await loadNewerVersion({ unlessChanged: true });
				} else {
					enterConflict({
						templateId: id,
						name: typeof row.name === "string" && row.name.trim() ? row.name : activeTemplateName,
						serverUpdatedAt,
					});
				}
			} catch (err) {
				console.warn("[OpenReelEditorHost] could not check for a newer saved version", err);
			} finally {
				checking = false;
			}
		};
		const onChange = () => void check();
		document.addEventListener("visibilitychange", onChange);
		window.addEventListener("focus", onChange);
		return () => {
			document.removeEventListener("visibilitychange", onChange);
			window.removeEventListener("focus", onChange);
		};
	}, [context, savesLocally, activeOwned, activeBuiltin, activeTemplateName, loadNewerVersion, enterConflict, activeTemplateIdRef]);

	/** Load another saved template without remounting the drawer. */
	const handleOpenTemplate = useCallback(async (otherTemplateId: string): Promise<void> => {
		if (conflictRef.current) {
			// Leaving now would drop this tab's unsaved changes without a word.
			throw new Error(tRef.current("resolveConflictFirst"));
		}
		await saveBeforeLeaving();
		await openExistingInPlace(otherTemplateId);
	}, [saveBeforeLeaving, openExistingInPlace]);

	// Back and Forward between templates opened in place. Ahead of the router
	// (on the way down to its listener): it would read the template as well, and
	// hand it to this editor. Every other address is the router's.
	useEffect(() => {
		if (guest) return;
		const onPop = async (event: PopStateEvent) => {
			const id = templateInAddress();
			if (!id || !window.location.pathname.startsWith(`${context.editorUrlPrefix}/`)) return;
			if (id === activeTemplateIdRef.current) return;
			event.stopImmediatePropagation();
			try {
				if (conflictRef.current) throw new Error(tRef.current("resolveConflictFirst"));
				await saveBeforeLeaving();
				// Back or Forward was pressed again meanwhile.
				if (templateInAddress() !== id) return;
				await openExistingInPlace(id);
			} catch (err) {
				console.warn("[OpenReelEditorHost] popstate open failed:", err);
				toast.error(err instanceof Error ? err.message : tRef.current("loadFailed"));
				// What is open is still the one before.
				showInAddress(context, activeTemplateIdRef.current, "replaceState");
			}
		};
		window.addEventListener("popstate", onPop, true);
		return () => window.removeEventListener("popstate", onPop, true);
	}, [guest, context, saveBeforeLeaving, openExistingInPlace, activeTemplateIdRef]);

	/** Clone the current template and navigate to the new copy. */
	const handleCloneTemplate = useCallback(async (cloneName?: string): Promise<void> => {
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";

		// Save current work first. One that is saved as a copy is the copy asked
		// for, and so is a project that had no template yet.
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const savedTo = boundTemplateFor(useProjectStore.getState().project.id)
			? await saveBeforeLeaving({ copyName: cloneName })
			: await handleSave({ stay: true, copyName: cloneName, rethrow: true, callerReports: true });
		if (savedTo && savedTo !== activeTemplateId) {
			openEditorAddress(editorHref(context, savedTo));
			return;
		}

		if (savesLocally) {
			const copy = await cloneLocalTemplate(activeTemplateId, cloneName);
			if (!copy) throw new Error(tRef.current("notSavedOnDevice"));
			getExternalHost()?.projects?.adoptNew(copy.id, copy.name);
			openEditorAddress(editorHref(context, copy.id));
			return;
		}

		// A first Save of a built-in that was on its way has made a copy, and that one has the changes.
		// One's own template is the one to copy, whichever table row it was saved for meanwhile.
		const from = (canAutoSave ? null : boundTemplateFor(useProjectStore.getState().project.id)) ?? activeTemplateId;
		const cloneRes = await fetch(`${context.templatesApiBase}/${from}/clone${qs}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: cloneName || `${activeTemplateName} (copy)` }),
		});
		if (!cloneRes.ok) throw new Error(`Clone failed: ${cloneRes.status}`);
		const cloneData = await cloneRes.json();
		const newId = cloneData.id || cloneData.templateId;
		if (!newId) throw new Error("No template ID returned from clone");

		try {
			const settings = useProjectStore.getState().project.settings;
			await attachSavedTemplateToPipeline({
				templateId: newId,
				name: cloneName || `${activeTemplateName} (copy)`,
				width: settings.width,
				height: settings.height,
			});
		} catch (err) {
			console.warn("[OpenReelEditorHost] Pipeline auto-assign on clone failed:", err);
		}

		openEditorAddress(editorHref(context, newId));
	}, [context, activeTemplateId, activeTemplateName, handleSave, saveBeforeLeaving, savesLocally, canAutoSave]);

	/** Delete a template the caller owns. Navigates away when it is the open file. */
	const handleDeleteTemplate = useCallback(
		async (id?: string): Promise<void> => {
			const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
			// What is on screen was never saved: an agent's new project, over the template that was open before it.
			const isNew = !boundTemplateFor(useProjectStore.getState().project.id);
			if (!id && isNew) {
				autoSaveManager.pause();
				openEditorAddress(editorHref(context, activeTemplateId));
				return;
			}
			const targetId = id || activeTemplateId;
			const isOpen = targetId === activeTemplateId && !isNew;
			// Nothing of it is saved or kept from here on, on the way out either.
			if (isOpen) autoSaveManager.pause();
			try {
				// A WordPress site's project goes from the site too (its owner only).
				if (await getExternalHost()?.projects?.deleteTemplate(targetId)) {
					/* and its draft here with it */
				} else if (isLocalTemplateId(targetId)) {
					await deleteLocalTemplate(targetId);
				} else {
					const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
					const res = await fetch(`${context.templatesApiBase}/${targetId}${qs}`, {
						method: "DELETE",
						credentials: "include",
					});
					if (!res.ok && res.status !== 204) {
						const j = (await res.json().catch(() => ({}))) as { error?: string };
						throw new Error(j.error || `Delete failed (${res.status})`);
					}
					await forgetUnsavedCopies(targetId);
				}
			} catch (err) {
				if (isOpen) autoSaveManager.resume();
				throw err;
			}
			if (isOpen) openEditorAddress(context.backUrl);
		},
		[context, activeTemplateId],
	);

	useEffect(() => {
		const w = window as unknown as Record<string, unknown>;
		w.__mediaEditorUploadExport = handleUploadExport;
		w.__mediaEditorUploadBlob = handleUploadBlob;
		w.__mediaEditorImportAsNewTemplate = handleImportAsNewTemplate;
		w.__mediaEditorCreateBlankTemplate = handleCreateBlankTemplate;
		// Rejects on failure: the Save button says "Could not save" with the reason
		// instead of flashing green, and an export does not queue a render of the
		// version before a save that failed.
		// Rejects with the reason on failure: every caller (the Save button, the
		// render's save, Merge Data's row save) shows it, so the corner does not.
		// Only these options pass: a caller cannot step past the conflict banner. The
		// version it names is another template's: of the open one this tab holds it.
		w.__mediaEditorHostSave = (arg?: Pick<SaveOptions, "targetTemplateId" | "forRow" | "attach" | "inPlace" | "expectedVersion">) =>
			handleSave({
				targetTemplateId: arg?.targetTemplateId,
				forRow: arg?.forRow,
				attach: arg?.attach,
				inPlace: arg?.inPlace,
				expectedVersion: arg?.targetTemplateId && arg.targetTemplateId !== activeTemplateId ? arg.expectedVersion : undefined,
				rethrow: true,
				callerReports: true,
			});
		w.__mediaEditorListTemplates = handleListTemplates;
		w.__mediaEditorOpenTemplate = handleOpenTemplate;
		w.__mediaEditorCloneTemplate = handleCloneTemplate;
		w.__mediaEditorDeleteTemplate = handleDeleteTemplate;
		w.__mediaEditorCanDeleteCurrent = (activeOwned && !activeBuiltin) || savesLocally;
		w.__mediaEditorCanTagCurrent = activeOwned && !activeBuiltin && !savesLocally;
		w.__mediaEditorShareContext = {
			userId: context.userId ?? null,
		};
		// Cloud source API endpoints for the Inspector's Cloud Sources section
		w.__mediaEditorCloudSources = {
			projectMediaUrl: context.projectMediaUrl || null,
			ghlLocationsUrl: context.ghlLocationsUrl || "/api/ghl/locations/mine",
			sharedGhlUploadUrl: "/api/editor/upload-to-shared-ghl",
			userId: context.userId || null,
			ghlBrowseUrl: context.ghlBrowseUrl || "/api/ghl/media/browse",
			ghlBrowseSharedUrl: context.ghlBrowseSharedUrl || "/api/ghl/media/browse-shared",
			mediaSearchUrl: context.mediaSearchUrl || "/api/media/search",
			ghlActivation: context.ghlActivation || null,
		};
		return () => {
			delete w.__mediaEditorUploadExport;
			delete w.__mediaEditorUploadBlob;
			delete w.__mediaEditorImportAsNewTemplate;
			delete w.__mediaEditorCreateBlankTemplate;
			delete w.__mediaEditorHostSave;
			delete w.__mediaEditorListTemplates;
			delete w.__mediaEditorOpenTemplate;
			delete w.__mediaEditorCloneTemplate;
			delete w.__mediaEditorDeleteTemplate;
			delete w.__mediaEditorCanDeleteCurrent;
			delete w.__mediaEditorCanTagCurrent;
			delete w.__mediaEditorShareContext;
			delete w.__mediaEditorCloudSources;
		};
	}, [handleUploadExport, handleUploadBlob, handleImportAsNewTemplate, handleCreateBlankTemplate, handleSave, handleListTemplates, handleOpenTemplate, handleCloneTemplate, handleDeleteTemplate, activeOwned, activeBuiltin, savesLocally, context]);

	if (loadError) {
		return (
			<div className="flex items-center justify-center h-[80vh] text-center">
				<div>
					<p className="text-red-11 text-4 font-semibold mb-2">{t("loadFailed")}</p>
					<p className="text-gray-11 text-3">{loadError}</p>
					<button
						type="button"
						onClick={() => { setLoadError(null); initializeEditor(); }}
						className="mt-4 px-4 py-2 rounded-md bg-gray-12 text-gray-1 text-3 hover:opacity-90"
					>
						{t("retry")}
					</button>
				</div>
			</div>
		);
	}

	if (!editorReady) {
		return (
			<div className="flex items-center justify-center h-[80vh]">
				<div className="text-center">
					<div className="w-8 h-8 border-2 border-gray-8 border-t-transparent rounded-full animate-spin mx-auto mb-4" />
					<p className="text-gray-11 text-3">{t("initializing")}</p>
					<p className="text-gray-11 text-2 mt-2">{t(hostInitStatus)}</p>
				</div>
			</div>
		);
	}

	return (
		<div className="openreel-editor flex flex-col flex-1 min-h-0 h-full">
			{guestHandoffId && !guest ? (
				<GuestHandoffBanner
					localTemplateId={guestHandoffId}
					uploadBlob={handleUploadBlob}
					importAsNewTemplate={handleImportAsNewTemplate}
				/>
			) : null}
			{conflict ? (
				<TemplateConflictBanner
					conflict={conflict}
					onLoadNewer={loadNewerVersion}
					onSaveCopy={saveMineAsCopy}
					onKeepMine={keepMine}
				/>
			) : null}
			{unsaved.offered ? (
				<UnsavedCopyBanner key={unsaved.offered.copy.id} offer={unsaved.offered} unsaved={unsaved} />
			) : null}
			<div className="flex-1 min-h-0 overflow-hidden h-full">
				<LazyEditorInterface />
			</div>
			<PptxImportDialog
				initialSource={pptxFromAddress}
				fetchRemote={(src) =>
					fetchRemoteSourceFile({
						filename: src.name,
						url: src.url,
						fileId: src.fileId,
						provider: src.provider,
						sourceId: src.sourceId,
						contentType: src.contentType,
					})
				}
			/>
			{/* Above the help and account buttons in the corner. */}
			<div className="pointer-events-none fixed bottom-20 right-4 z-(--layer-toast) flex flex-col items-end gap-2">
				{mediaHydration && mediaHydration.total > 0 && (
					<div className="flex items-center gap-2 rounded-md bg-gray-12/90 px-3 py-2 text-2 text-gray-1 shadow-lg">
						<span className="h-3 w-3 animate-spin rounded-full border-2 border-gray-1 border-t-transparent" />
						<span>
							{t("loadingVideos", {
								count: mediaHydration.total,
								done: mediaHydration.done,
							})}
						</span>
					</div>
				)}
				{exportProgress?.error ? (
					<div className="max-w-sm rounded-md bg-red-9 px-3 py-2 text-2 text-white shadow-lg">
						{t("uploadFailedWith", { error: exportProgress.error })}
					</div>
				) : exportProgress && !exportProgress.complete ? (
					<div className="flex items-center gap-2 rounded-md bg-gray-12/90 px-3 py-2 text-2 text-gray-1 shadow-lg">
						<span className="h-3 w-3 animate-spin rounded-full border-2 border-gray-1 border-t-transparent" />
						<span>
							{t("uploadProgress", {
								phase: exportProgress.phase || t("uploading"),
								percent: Math.round(exportProgress.progress),
							})}
						</span>
					</div>
				) : null}
				{saveState === "saving" && (
					<div className="flex items-center gap-2 rounded-md bg-gray-12/90 px-3 py-2 text-2 text-gray-1 shadow-lg">
						<span className="h-3 w-3 animate-spin rounded-full border-2 border-gray-1 border-t-transparent" />
						<span>{t("saving")}</span>
					</div>
				)}
				{saveState === "saved" && (
					<div className="rounded-md bg-gray-12/90 px-3 py-2 text-2 text-gray-1 shadow-lg">
						{savesLocally ? t("savedOnDevice") : t("saved")}
					</div>
				)}
				{saveState === "error" && (
					<div className="max-w-sm rounded-md bg-red-9 px-3 py-2 text-2 text-white shadow-lg">
						{saveError ?? t("saveFailed")}
					</div>
				)}
			</div>
		</div>
	);
}

function LazyEditorInterface() {
	const t = useTranslations("editorMisc.editorHost");
	const [Editor, setEditor] = useState<React.ComponentType | null>(null);
	const [err, setErr] = useState<string | null>(null);

	useEffect(() => {
		import("@/packages/actioneditor-editor/editor/EditorInterface")
			.then((mod) => setEditor(() => mod.EditorInterface || mod.default))
			.catch((e) => {
				console.error("[LazyEditorInterface]", e);
				setErr(e instanceof Error ? e.message : t("loadEditorFailed"));
			});
	}, []);

	if (err) return <div className="p-4 text-red-11 text-3">{err}</div>;
	if (!Editor) {
		return (
			<div className="flex items-center justify-center h-full">
				<div className="w-6 h-6 border-2 border-gray-8 border-t-transparent rounded-full animate-spin" />
			</div>
		);
	}
	return <Editor />;
}
