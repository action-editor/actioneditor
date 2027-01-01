"use client";

import { useLocale, useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import { canRunLiveEditor } from "@/components/action-editor-backdrop/can-run-live-editor";
import {
	installGuestFetchGuard,
	setGuestGuardPassThrough,
} from "@/components/action-editor-backdrop/guest-fetch-guard";
import { WpCloudPrompt } from "@/integrations/wordpress/components/wp-account";
import { WpProjectBar } from "@/integrations/wordpress/components/wp-project-bar";
import {
	GUEST_EDITOR_CONTEXT,
	isLocalTemplateId,
	localMediaIdOf,
	setEditorSessionMode,
} from "@/lib/editor/session";
import {
	readWpLaunch,
	readWpOpenedTemplate,
	rememberWpOpenedTemplate,
	setWpHost,
} from "@/integrations/wordpress/host/host-session";
import { setWpCloud, startWpCloudForLaunch } from "@/integrations/wordpress/host/cloud-session";
import { setExternalHost } from "@/packages/editor-host";
import { wordpressExternalHost } from "./external-host";
import { measureMedia, mediaKindOf } from "@/integrations/wordpress/host/measure-media";
import { wpProjectIdOf } from "@/integrations/wordpress/host/project-refs";
import {
	createWpProjectSync,
	setWpProjectSync,
	type WpOpenPlan,
	type WpProjectSync,
} from "@/integrations/wordpress/host/project-sync";
import { createWpSiteClient, type WpMediaItem, type WpSiteClient, WpSiteError } from "@/integrations/wordpress/host/site-client";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { newLocalTemplateId, readLocalTemplate } from "@/packages/actioneditor-editor/services/local-projects";

type HostModule = typeof import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host");

/** The guest editor's endpoints (all answered 401 by the fetch guard), at this page's address. */
const WP_EDITOR_CONTEXT: MediaEditorContext = {
	...GUEST_EDITOR_CONTEXT,
	editorUrlPrefix: "/host/editor",
	backUrl: "/host/editor",
};

interface Opened {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	/** The site file to put on the timeline once the editor is up (a project started from it). */
	place: { file: File; kind: "video" | "image" | "audio"; duration: number; attachment: WpMediaItem } | null;
}

type AskPlan = Extract<WpOpenPlan, { kind: "ask" }>;

/** A progress line: the site's own words, or a Media Library file loading (said in the viewer's language). */
type Progress = string | { loading: string; percent: number | null };

type Stage =
	| { step: "starting"; detail?: Progress }
	| { step: "no-launch" }
	| { step: "unsupported" }
	| { step: "ended" }
	| { step: "unreachable"; detail: string }
	| { step: "failed"; message: string | null }
	| { step: "ask"; plan: AskPlan; sync: WpProjectSync; Host: HostModule["OpenReelEditorHost"] }
	| { step: "ready"; opened: Opened; sync: WpProjectSync; Host: HostModule["OpenReelEditorHost"] };

/**
 * The editor on a WordPress site's behalf: connects to the site with the
 * launch the plugin handed over, opens a project (one saved on the site, the
 * one this launch already started, or a new one built around the file the
 * person chose in WordPress) and mounts the same editor a guest uses. Saves
 * go to this browser first and then to the site (integrations/wordpress/host/project-sync.ts).
 */
export function WpEditorPage({ templateId }: { templateId: string | null }) {
	if (typeof window !== "undefined") setEditorSessionMode("guest");
	const t = useTranslations("publicPages.wpEditorPage");
	const locale = useLocale();
	const [stage, setStage] = useState<Stage>({ step: "starting" });

	useEffect(() => {
		setEditorSessionMode("guest");
		const uninstall = installGuestFetchGuard();
		let cancelled = false;

		(async () => {
			const launch = readWpLaunch();
			if (!launch) return setStage({ step: "no-launch" });
			if (!canRunLiveEditor({ allowReducedMotion: true, allowPhones: true })) return setStage({ step: "unsupported" });

			const client = createWpSiteClient(launch);
			const session = await client.session();
			if (cancelled) return;
			setWpHost({ launch, session, client });
			const sync = createWpProjectSync({ client, session, rest: launch.rest });
			setWpProjectSync(sync);
			setExternalHost(wordpressExternalHost({ site: session.site, sync, launch }));
			// Cloud work only when the site sent a launch token (or this tab kept a
			// session from one): otherwise nothing is sent to /api/hosts/*.
			const cloud = startWpCloudForLaunch(launch, client);
			setWpCloud(cloud.cloud);
			setGuestGuardPassThrough(cloud.cloud.passThrough);

			const progress = (detail: Progress) => {
				if (!cancelled) setStage({ step: "starting", detail });
			};
			const [plan, mod] = await Promise.all([
				openProject({
					client,
					sync,
					templateId,
					attachment: session.attachment,
					project: session.project?.id ?? 0,
					resume: readWpOpenedTemplate(launch),
					progress,
				}),
				import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host"),
			]);
			if (cancelled) return;
			if (plan.kind === "ask") {
				setStage({ step: "ask", plan: plan.ask, sync, Host: mod.OpenReelEditorHost });
				return;
			}
			rememberWpOpenedTemplate(launch, plan.opened.id);
			sync.setCurrent(plan.opened.id);
			setStage({ step: "ready", opened: plan.opened, sync, Host: mod.OpenReelEditorHost });
			// Dev only: window.__openreelDev, as the guest editor page installs it.
			void import("@/packages/actioneditor-editor/editor/dev-hooks").then((m) => m.installEditorDevHooks());
		})().catch((err) => {
			if (cancelled) return;
			console.error("[WpEditorPage] failed to open", err);
			const ended = err instanceof WpSiteError && (err.status === 401 || err.status === 403);
			setStage(
				ended ? { step: "ended" } : { step: "unreachable", detail: err instanceof Error ? err.message : "" },
			);
		});

		return () => {
			cancelled = true;
			setExternalHost(null);
			setWpProjectSync(null);
			setGuestGuardPassThrough(null);
			setWpCloud(null);
			uninstall();
			setWpHost(null);
		};
	}, [templateId]);

	// After the editor's own first load: the chosen file goes on the timeline
	// once; anything else counts as saved as opened, so the first autosave tick
	// sends the site nothing (a blank launch makes no empty project, an opened
	// project is not saved back unchanged). A copy just read from the site is
	// saved here with nothing changed, which only records what the editor
	// sends for it (project-sync settleOpened): its load fills in fields the
	// site's JSON lacks, and a later save with no change must not send those.
	const ready = stage.step === "ready";
	const place = stage.step === "ready" ? stage.opened.place : null;
	const readySync = stage.step === "ready" ? stage.sync : null;
	const openedId = stage.step === "ready" ? stage.opened.id : null;
	useEffect(() => {
		if (!ready) return;
		let cancelled = false;
		const url = place ? URL.createObjectURL(place.file) : null;
		(async () => {
			const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
			const started = Date.now();
			while (!useProjectStore.getState().editorInitialized && Date.now() - started < 60_000) {
				await new Promise((r) => setTimeout(r, 100));
				if (cancelled) return;
			}
			if (!place || !url) {
				if (readySync) await nameSiteMedia(readySync);
				const { autoSaveManager } = await import("@/packages/actioneditor-editor/services/auto-save");
				let loaded = useProjectStore.getState().project;
				const unchanged = () => useProjectStore.getState().project === loaded;
				if (readySync && openedId) {
					await readySync
						.settleOpened(
							openedId,
							async () => {
								const ran = await autoSaveManager.saveProjectNow();
								// The save itself may touch the project (media srcs): that is not the person's change.
								loaded = useProjectStore.getState().project;
								return ran;
							},
							unchanged,
						)
						.catch((err) => console.warn("[WpEditorPage] could not settle the opened project", err));
				}
				// The autosave starts a moment after the editor, and marking before that does nothing:
				// mark until it takes, unless the person already changed something (that is saved as usual).
				for (let i = 0; i < 60 && unchanged() && !cancelled; i++) {
					autoSaveManager.markProjectSaved();
					if (autoSaveManager.getLastProjectSavedAt() !== null) break;
					await new Promise((r) => setTimeout(r, 250));
				}
				return;
			}
			const { editorAddMedia } = await import("@/packages/actioneditor-editor/services/mcp-editor-ops");
			const added = await editorAddMedia({
				kind: place.kind,
				src: url,
				name: place.file.name,
				start: 0,
				duration: place.duration,
				fit: "contain",
			});
			// The clip names its Media Library file, so the project saved on the site opens on any computer.
			readySync?.rememberMedia(added.mediaId, {
				id: place.attachment.id,
				size: place.attachment.size || place.file.size,
				name: place.attachment.title,
			});
		})()
			.catch((err) => console.error("[WpEditorPage] could not place the file", err))
			.finally(() => {
				if (url) URL.revokeObjectURL(url);
			});
		return () => {
			cancelled = true;
		};
	}, [ready, place, readySync, openedId]);

	// Another draft (theirs, after a conflict): the page opens it like any other.
	const navigate = useCallback((localId: string) => {
		window.location.href = `/host/editor/${encodeURIComponent(localId)}`;
	}, []);

	const choose = useCallback(
		async (choice: "site" | "draft") => {
			if (stage.step !== "ask") return;
			const { plan, sync, Host } = stage;
			setStage({ step: "starting" });
			try {
				const opened = await sync.openChosen(plan.site, choice, (detail) => setStage({ step: "starting", detail }));
				const launch = readWpLaunch();
				if (launch) rememberWpOpenedTemplate(launch, opened.localId);
				sync.setCurrent(opened.localId);
				setStage({
					step: "ready",
					opened: { id: opened.localId, name: opened.name, edit: opened.edit, place: null },
					sync,
					Host,
				});
				void import("@/packages/actioneditor-editor/editor/dev-hooks").then((m) => m.installEditorDevHooks());
			} catch (err) {
				setStage({ step: "failed", message: err instanceof Error ? err.message : null });
			}
		},
		[stage],
	);

	if (stage.step === "ready") {
		const { Host, opened } = stage;
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col">
				<WpProjectBar sync={stage.sync} onNavigate={navigate} />
				<Host
					templateId={opened.id}
					templateName={opened.name}
					isBuiltin={false}
					isOwned
					initialEdit={opened.edit}
					context={WP_EDITOR_CONTEXT}
					capabilities={{ features: [], enforced: true }}
					guest
				/>
				<WpCloudPrompt />
			</div>
		);
	}
	if (stage.step === "starting") {
		return (
			<div className="flex h-full min-h-0 flex-1 items-center justify-center">
				<p className="text-2 text-gray-11" data-wp-loading>
					{stage.detail === undefined
						? t("loadingEditor")
						: typeof stage.detail === "string"
							? stage.detail
							: stage.detail.percent === null
								? t("loadingFile", { title: stage.detail.loading })
								: t("loadingFilePercent", { title: stage.detail.loading, percent: stage.detail.percent })}
				</p>
			</div>
		);
	}
	if (stage.step === "ask") {
		const { site, draftUpdatedAt } = stage.plan;
		return (
			<div className="flex h-full min-h-0 flex-1 items-center justify-center px-6" data-wp-choose>
				<div className="max-w-md space-y-3 text-center text-2 text-gray-11">
					<p>
						{t("askBody", { name: site.name, saved: new Date(draftUpdatedAt).toLocaleString(locale) })}
					</p>
					<div className="flex flex-wrap justify-center gap-2">
						<button
							type="button"
							data-wp-choose-site
							onClick={() => void choose("site")}
							className="rounded-md bg-gray-2 px-3 py-1.5 text-1 font-semibold text-gray-12"
						>
							{t("chooseSite")}
						</button>
						<button
							type="button"
							data-wp-choose-draft
							onClick={() => void choose("draft")}
							className="rounded-md border border-gray-8 px-3 py-1.5 text-1"
						>
							{t("chooseDraft")}
						</button>
					</div>
				</div>
			</div>
		);
	}
	const message =
		stage.step === "no-launch"
			? t("noLaunch")
			: stage.step === "unsupported"
				? t("unsupported")
				: stage.step === "ended"
					? t("ended")
					: stage.step === "unreachable"
						? `${t("unreachable")} ${stage.detail}`.trim()
						: (stage.message ?? t("openError"));
	return (
		<div className="flex h-full min-h-0 flex-1 items-center justify-center px-6">
			<p className="max-w-md text-center text-2 text-gray-11" data-testid="wp-editor-message">
				{message}
			</p>
		</div>
	);
}

/**
 * Files opened from the site are named by their cache id (`wpa_…`) in the
 * edit; give their library items the Media Library title instead. Labels
 * only, set without an undo step.
 */
async function nameSiteMedia(sync: WpProjectSync): Promise<void> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const project = useProjectStore.getState().project;
	let changed = false;
	const items = project.mediaLibrary.items.map((item) => {
		const blobId = localMediaIdOf(item.originalUrl);
		const name = blobId ? sync.mediaNameFor(blobId) : null;
		if (!name || item.name === name) return item;
		changed = true;
		return { ...item, name };
	});
	if (changed) useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
}

function blank(width: number, height: number): Record<string, unknown> {
	// Encoders want even sizes.
	const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
	return {
		timeline: { tracks: [] },
		output: { format: "mp4", size: { width: even(width), height: even(height) } },
	};
}

type OpenResult = { kind: "open"; opened: Opened } | { kind: "ask"; ask: AskPlan };

/**
 * Which project this page opens, first match wins:
 *   1. the address: `wpp_<id>` (a site project picked in the switcher) or a draft id;
 *   2. the draft this launch already opened (a reload);
 *   3. the project the site launched;
 *   4. a new project around the file chosen in WordPress;
 *   5. a new blank project.
 * A draft bound to a site project opens through the site (the draft or the
 * site's copy: integrations/wordpress/host/project-refs.ts). New projects are created on the
 * site at their first save.
 */
async function openProject(opts: {
	client: WpSiteClient;
	sync: WpProjectSync;
	templateId: string | null;
	attachment: WpMediaItem | null;
	project: number;
	resume: string | null;
	progress: (detail: Progress) => void;
}): Promise<OpenResult> {
	const { sync, progress } = opts;
	const openSite = async (projectId: number): Promise<OpenResult | null> => {
		try {
			const plan = await sync.planOpenSite(projectId, progress);
			if (plan.kind === "ask") return { kind: "ask", ask: plan };
			const { localId, name, edit } = plan.opened;
			return { kind: "open", opened: { id: localId, name, edit, place: null } };
		} catch (err) {
			// Deleted, or no longer shared with this person: carry on down the list.
			if (err instanceof WpSiteError && err.status === 404) return null;
			throw err;
		}
	};

	for (const id of [opts.templateId, opts.resume]) {
		const projectId = wpProjectIdOf(id);
		if (projectId) {
			const r = await openSite(projectId);
			if (r) return r;
			continue;
		}
		if (!id || !isLocalTemplateId(id)) continue;
		const bound = sync.bindingFor(id)?.projectId;
		if (bound) {
			const r = await openSite(bound);
			if (r) return r;
			continue;
		}
		const row = await readLocalTemplate(id);
		if (row) return { kind: "open", opened: { id: row.id, name: row.name, edit: row.edit, place: null } };
	}

	if (opts.project) {
		const r = await openSite(opts.project);
		if (r) return r;
	}

	const attachment = opts.attachment;
	const kind = attachment ? mediaKindOf(attachment.mime) : null;
	if (attachment && kind) {
		progress({ loading: attachment.title, percent: null });
		const blob = await opts.client.fileBytes(attachment.id, null, (got, total) =>
			progress({ loading: attachment.title, percent: total ? Math.round((got / total) * 100) : null }),
		);
		const ext = attachment.url.split("?")[0].split(".").pop() ?? "";
		const file = new File([blob], ext ? `${attachment.title}.${ext}` : attachment.title, {
			type: blob.type || attachment.mime,
		});
		const shape = await measureMedia(file, kind);
		const id = newLocalTemplateId();
		const name = attachment.title || "Untitled project";
		sync.adoptNew(id, name);
		return {
			kind: "open",
			opened: {
				id,
				name,
				// The project takes the file's own shape, so nothing is cropped on open.
				edit: blank(shape.width, shape.height),
				place: { file, kind, duration: shape.duration, attachment },
			},
		};
	}

	const id = newLocalTemplateId();
	sync.adoptNew(id, "Untitled project");
	return { kind: "open", opened: { id, name: "Untitled project", edit: blank(1080, 1920), place: null } };
}
