/**
 * Browser-only: keeps the editor's local drafts in step with projects saved on
 * the WordPress site the editor was opened from. The design (what is stored
 * where, how media is named, conflicts, draft vs site) is in ./project-refs.ts.
 *
 * Set once by the WordPress host page (/host/editor) and read by the editor
 * host's save, list and delete paths, which do nothing different while it is
 * null: the normal app and the guest editor never set it.
 */

import { atMostEvery } from "@/lib/editor/at-most-every";
import { BLANK_TEMPLATE_EDIT, localMediaIdOf } from "@/lib/editor/session";
import {
	cloneLocalTemplate,
	deleteLocalTemplate,
	newLocalTemplateId,
	readLocalTemplate,
	renameLocalTemplate,
	writeLocalTemplate,
} from "@/packages/actioneditor-editor/services/local-projects";
import { loadMediaBlob, loadMediaRecord, saveMediaBlob } from "@/packages/actioneditor-editor/services/media-storage";
import { measureMedia, mediaKindOf } from "./measure-media";
import {
	canSaveToSite,
	chooseOpenVersion,
	editHash,
	fromSiteEdit,
	isUnchanged,
	localIdsInEdit,
	nextSaveStep,
	parseWpCachedMediaId,
	toSiteEdit,
	uploadFileName,
	withOpenedBaseline,
	type WpBinding,
	type WpMediaRef,
	type WpOpenChoice,
	wpCachedMediaId,
	wpProjectIdOf,
	wpProjectTemplateId,
	wpRefsInEdit,
	wpSiteKey,
} from "./project-refs";
import {
	type WpMediaItem,
	type WpProject,
	type WpProjectWithEdit,
	type WpSession,
	type WpSiteClient,
	WpConflictError,
	WpSiteError,
} from "./site-client";

export type WpSyncStatus =
	| { kind: "idle" }
	| { kind: "saving"; detail: string }
	| { kind: "saved"; at: number }
	/** A draft made outside WordPress: on this computer only until "Save to the site". */
	| { kind: "local-only" }
	| { kind: "view-only" }
	| { kind: "conflict"; theirs: number }
	| { kind: "ended" }
	| { kind: "error"; message: string };

export interface WpSyncState {
	localId: string | null;
	binding: WpBinding | null;
	status: WpSyncStatus;
	/** Clips that stay on this computer because they could not go to the Media Library. */
	keptLocal: string[];
	/** Shown once after open, e.g. "Opened your unsent changes from this computer." */
	notice: string | null;
}

export interface WpOpened {
	localId: string;
	name: string;
	edit: Record<string, unknown>;
}

/** What opening a site project found: open it, or ask which copy first. */
export type WpOpenPlan =
	| { kind: "open"; opened: WpOpened }
	| { kind: "ask"; site: WpProjectWithEdit; draftUpdatedAt: number };

type Progress = (message: string) => void;

const PROJECTS_KEY = "ec.wp.projects.";
const MEDIA_KEY = "ec.wp.media.";

function readJson<T>(key: string, fallback: T): T {
	try {
		const raw = window.localStorage.getItem(key);
		return raw ? (JSON.parse(raw) as T) : fallback;
	} catch {
		return fallback;
	}
}

function writeJson(key: string, value: unknown): void {
	try {
		window.localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Storage full or refused: the draft still saves; the next open asks the site again.
	}
}

export function createWpProjectSync(opts: { client: WpSiteClient; session: WpSession; rest: string }) {
	const { client, session } = opts;
	const siteKey = wpSiteKey(opts.rest);
	const canUpload = session.can?.upload !== false;

	let state: WpSyncState = { localId: null, binding: null, status: { kind: "idle" }, keptLocal: [], notice: null };
	const listeners = new Set<() => void>();
	const set = (patch: Partial<WpSyncState>) => {
		state = { ...state, ...patch };
		for (const fn of listeners) fn();
	};

	// ── Stored bindings and media map ──────────────────────────────────────
	const bindings = (): WpBinding[] => {
		const list = readJson<unknown>(PROJECTS_KEY + siteKey, []);
		return Array.isArray(list) ? (list as WpBinding[]).filter((b) => b && typeof b.localId === "string") : [];
	};
	const saveBinding = (b: WpBinding) => {
		const rest = bindings().filter(
			(x) => x.localId !== b.localId && (b.projectId === null || x.projectId !== b.projectId),
		);
		writeJson(PROJECTS_KEY + siteKey, [b, ...rest].slice(0, 500));
		if (state.localId === b.localId) set({ binding: b });
	};
	const dropBinding = (match: (b: WpBinding) => boolean) => {
		writeJson(
			PROJECTS_KEY + siteKey,
			bindings().filter((b) => !match(b)),
		);
	};
	const bindingFor = (localId: string) => bindings().find((b) => b.localId === localId) ?? null;
	const bindingForProject = (projectId: number) => bindings().find((b) => b.projectId === projectId) ?? null;

	const mediaMap = (): Record<string, WpMediaRef> => readJson<Record<string, WpMediaRef>>(MEDIA_KEY + siteKey, {});
	const rememberMedia = (blobId: string, ref: WpMediaRef) => {
		const map = mediaMap();
		const name = ref.name ?? map[blobId]?.name;
		map[blobId] = { id: ref.id, size: ref.size, ...(name ? { name } : {}) };
		writeJson(MEDIA_KEY + siteKey, map);
	};
	const refForBlob = (blobId: string): WpMediaRef | null =>
		mediaMap()[blobId] ?? parseWpCachedMediaId(blobId, siteKey) ?? null;

	/** `syncedAt`: when the draft the site has now was saved here. What was saved here since is not on the site yet. */
	const bindingFromProject = (localId: string, p: WpProject, siteEdit: unknown, syncedAt: number): WpBinding => ({
		localId,
		projectId: p.id,
		syncedModified: p.modified,
		syncedAt,
		name: p.name,
		access: p.access,
		owner: p.owner ?? null,
		syncedHash: editHash(siteEdit),
	});

	const statusFor = (b: WpBinding | null): WpSyncStatus =>
		!b ? { kind: "local-only" } : canSaveToSite(b.access) ? { kind: "idle" } : { kind: "view-only" };

	// ── Opening ───────────────────────────────────────────────────────────

	/** The blob id holding an attachment's bytes here, fetching them into the cache when none does. */
	async function blobForRef(ref: WpMediaRef, localId: string, progress?: Progress): Promise<string> {
		for (const [blobId, mapped] of Object.entries(mediaMap())) {
			if (mapped.id === ref.id && (!ref.size || mapped.size === ref.size) && (await loadMediaBlob(blobId).catch(() => null))) {
				return blobId;
			}
		}
		const cached = wpCachedMediaId(siteKey, ref);
		if (await loadMediaBlob(cached).catch(() => null)) return cached;
		const blob = await client.fileBytes(ref.id, null, (got, total) =>
			progress?.(`Loading media from ${session.site}… ${total ? Math.round((got / total) * 100) : Math.round(got / 1e6)}${total ? "%" : " MB"}`),
		);
		const kind = mediaKindOf(blob.type) ?? "video";
		const shape = await measureMedia(blob, kind);
		await saveMediaBlob(localId, cached, blob, {
			duration: kind === "image" ? 0 : shape.duration,
			width: kind === "audio" ? 0 : shape.width,
			height: kind === "audio" ? 0 : shape.height,
			frameRate: 0,
			codec: "",
			sampleRate: 0,
			channels: 0,
			fileSize: blob.size,
		});
		return cached;
	}

	/** A site edit made openable here: every Media Library file fetched (or found in the cache) and named by `local://`. */
	async function editForThisBrowser(
		siteEdit: Record<string, unknown>,
		localId: string,
		progress?: Progress,
	): Promise<{ edit: Record<string, unknown>; missing: number }> {
		const refs = wpRefsInEdit(siteEdit);
		const resolved = new Map<string, string>();
		let missing = 0;
		let n = 0;
		for (const ref of refs) {
			n++;
			progress?.(`Loading media ${n} of ${refs.length} from ${session.site}…`);
			const key = `${ref.id}:${ref.size}`;
			try {
				const blobId = await blobForRef(ref, localId, progress);
				// Remembered with its title, so the library shows the name and the next save sends it again.
				rememberMedia(blobId, ref);
				resolved.set(key, blobId);
			} catch (err) {
				// Deleted from the Media Library, or not readable for this user: the
				// clip shows as missing, and the reference is kept for the next save.
				console.warn("[wp-project] could not load attachment", ref.id, err);
				missing++;
				resolved.set(key, wpCachedMediaId(siteKey, ref));
			}
		}
		return {
			edit: fromSiteEdit(siteEdit, (ref) => resolved.get(`${ref.id}:${ref.size}`) ?? wpCachedMediaId(siteKey, ref)),
			missing,
		};
	}

	function blankEdit(): Record<string, unknown> {
		return JSON.parse(JSON.stringify(BLANK_TEMPLATE_EDIT)) as Record<string, unknown>;
	}

	/** Drafts this tab just wrote from the site's copy: their first editor save sets the baseline (settleOpened). */
	const openedFromSite = new Set<string>();
	/** While settleOpened runs: the draft whose save only records the baseline. */
	let baselineFor: string | null = null;
	/** Set by that save: the baseline hash it recorded, or null when it went to the site as usual. */
	let baselineHash: string | null | undefined;

	/** Write the site's copy into the draft (a new one, or the one already bound) and bind it. */
	async function openSiteCopy(site: WpProjectWithEdit, localId: string, progress?: Progress): Promise<WpOpened> {
		const { edit, missing } = await editForThisBrowser(site.edit ?? blankEdit(), localId, progress);
		const row = await writeLocalTemplate({ id: localId, name: site.name, edit });
		saveBinding(bindingFromProject(localId, site, site.edit, row.updatedAt));
		openedFromSite.add(localId);
		if (missing) {
			set({ notice: `${missing} file${missing === 1 ? "" : "s"} in this project could not be loaded from the Media Library.` });
		}
		return { localId, name: site.name, edit };
	}

	/** Open a project saved on the site, or say that the draft here and the site both changed. */
	async function planOpenSite(projectId: number, progress?: Progress): Promise<WpOpenPlan> {
		progress?.(`Opening the project from ${session.site}…`);
		const site = await client.project(projectId);
		const binding = bindingForProject(projectId);
		const draft = binding ? await readLocalTemplate(binding.localId) : null;
		const choice = chooseOpenVersion({ draftUpdatedAt: draft?.updatedAt ?? null, binding, siteModified: site.modified });
		if (choice === "ask" && draft) return { kind: "ask", site, draftUpdatedAt: draft.updatedAt };
		return { kind: "open", opened: await openChosen(site, choice, progress) };
	}

	/** Open the copy the person (or chooseOpenVersion) picked. */
	async function openChosen(site: WpProjectWithEdit, choice: WpOpenChoice, progress?: Progress): Promise<WpOpened> {
		const binding = bindingForProject(site.id);
		const draft = binding ? await readLocalTemplate(binding.localId) : null;
		if (choice !== "site" && binding && draft) {
			// The draft is newer: keep its sync point (a save then checks against it) and the site's view of access.
			saveBinding({ ...binding, access: site.access, owner: site.owner ?? null });
			set({ notice: "Opened your changes from this computer: they are not on the site yet." });
			return { localId: draft.id, name: draft.name, edit: draft.edit };
		}
		if (choice === "site" && binding && draft && draft.updatedAt > binding.syncedAt) {
			// Unsent changes here and the person chose the site's copy: theirs stays on this computer as its own draft.
			await cloneLocalTemplate(draft.id, `${draft.name} (my changes)`);
		}
		return openSiteCopy(site, binding?.localId ?? newLocalTemplateId(), progress);
	}

	/** The draft the editor has open; sets what the bar shows. */
	function setCurrent(localId: string) {
		const binding = bindingFor(localId);
		set({ localId, binding, status: statusFor(binding), keptLocal: [] });
	}

	/** A new draft started in WordPress (from a file, blank, a clone or an import): created on the site at its first save. */
	function adoptNew(localId: string, name: string) {
		if (bindingFor(localId)) return;
		saveBinding({
			localId,
			projectId: null,
			syncedModified: 0,
			syncedAt: 0,
			name,
			access: "owner",
			owner: { id: session.user.id, name: session.user.name },
		});
	}

	/**
	 * After the editor loaded a draft: when it is a copy this tab just read from
	 * the site, `save` (the host's own save, with nothing changed; false while
	 * the host has none yet) records what the editor sends for it as the
	 * baseline instead of sending it. The editor's second save of an untouched
	 * project can still differ from its first (a merge value it fills in during
	 * a save is only written by the next one), so it saves until two agree.
	 * It stops when `unchanged` says the person changed something (that change
	 * then goes to the site as usual), or when a save went to the site anyway.
	 * A draft opened from this computer, or a copy this person may only view:
	 * `save` is not run. True when a settled baseline was kept.
	 */
	async function settleOpened(
		localId: string,
		save: () => Promise<boolean>,
		unchanged: () => boolean,
		opts: { tries?: number; waitMs?: number } = {},
	): Promise<boolean> {
		const opened = openedFromSite.delete(localId);
		const binding = bindingFor(localId);
		// A viewer's copy is never sent: saving it here would only make the draft look changed on the next open.
		if (!opened || !binding?.projectId || !canSaveToSite(binding.access)) return false;
		let previous: string | null = null;
		let saves = 0;
		for (let i = 0; i < (opts.tries ?? 60); i++) {
			if (!unchanged()) return false;
			baselineFor = localId;
			baselineHash = undefined;
			let ran = false;
			try {
				ran = await save();
			} finally {
				baselineFor = null;
			}
			if (!ran) {
				await new Promise((r) => setTimeout(r, opts.waitMs ?? 250));
				continue;
			}
			// null: the save went to the site as usual; undefined: nothing goes to the site (view-only, ended, …).
			if (typeof baselineHash !== "string") return false;
			if (baselineHash === previous || ++saves >= 4) return true;
			previous = baselineHash;
		}
		return false;
	}

	// ── Saving ────────────────────────────────────────────────────────────

	/** Names the store gives each blob id, for the files uploaded from this computer. */
	async function libraryNames(): Promise<Map<string, string>> {
		const names = new Map<string, string>();
		try {
			const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
			for (const item of useProjectStore.getState().project.mediaLibrary.items) {
				const blobId = localMediaIdOf(item.originalUrl) ?? item.id;
				if (item.name) names.set(blobId, item.name);
			}
		} catch {
			// No store: generic names.
		}
		return names;
	}

	/** The edit as the site keeps it, uploading files from this computer to the Media Library first when allowed. */
	async function siteEditFor(
		edit: Record<string, unknown>,
		projectId: number | null,
	): Promise<{ edit: Record<string, unknown>; kept: string[] }> {
		const pending = localIdsInEdit(edit).filter((id) => !refForBlob(id));
		if (pending.length && canUpload) {
			const names = await libraryNames();
			let n = 0;
			for (const blobId of pending) {
				n++;
				const record = await loadMediaRecord(blobId).catch(() => null);
				if (!record?.blob) continue;
				const label = `Adding file ${n} of ${pending.length} to the Media Library…`;
				set({ status: { kind: "saving", detail: label } });
				const name = uploadFileName(names.get(blobId), record.blob.type, `clip-${blobId.slice(0, 8)}`);
				try {
					const item = await client.upload(record.blob, name, {
						project: projectId ?? 0,
						onProgress: (sent, total) =>
							set({ status: { kind: "saving", detail: `${label} ${total ? Math.round((sent / total) * 100) : 0}%` } }),
					});
					rememberMedia(blobId, { id: item.id, size: item.size || record.blob.size, name: item.title });
				} catch (err) {
					// An ended session stops the save; a file the site refuses (type, size, rights)
					// stays on this computer and is listed, and the rest of the project still goes.
					if (err instanceof WpSiteError && err.status === 401) throw err;
					console.warn("[wp-project] the Media Library did not take", name, err);
				}
			}
		}
		return toSiteEdit(edit, refForBlob);
	}

	async function currentStoreName(fallback: string): Promise<string> {
		try {
			const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
			return useProjectStore.getState().project.name?.trim() || fallback;
		} catch {
			return fallback;
		}
	}

	function onSiteError(err: unknown) {
		if (err instanceof WpConflictError) {
			set({ status: { kind: "conflict", theirs: err.modified } });
		} else if (err instanceof WpSiteError && err.status === 401) {
			set({ status: { kind: "ended" } });
		} else if (err instanceof WpSiteError && err.status === 403 && state.binding) {
			// The owner took edit access away: the copy here is view-only from now on.
			saveBinding({ ...state.binding, access: "viewer" });
			set({ status: { kind: "view-only" } });
		} else {
			set({ status: { kind: "error", message: err instanceof Error ? err.message : "The site did not take the save." } });
		}
	}

	let chain: Promise<void> = Promise.resolve();
	/** The editor saves the draft a few seconds after each change; the site is sent one a minute. */
	const pace = atMostEvery(60_000);
	/** The draft whose turn has not come yet. */
	let waiting: string | null = null;
	if (typeof document !== "undefined") {
		document.addEventListener?.("visibilitychange", () => {
			if (document.visibilityState === "hidden") void pace.flush();
		});
	}

	/**
	 * Called by the editor host after it wrote the draft (every save, manual or
	 * automatic). Sends it to the site when this draft is a site project the
	 * person may save; never overwrites a newer site copy. Never throws: the
	 * draft is saved, and the bar says what happened on the site.
	 */
	function afterLocalSave({
		auto,
		...args
	}: { localId: string; name: string; edit: Record<string, unknown>; savedAt: number; auto?: boolean }): Promise<void> {
		const send = (draft: typeof args) => {
			const run = chain.then(() => pushToSite(draft)).catch((err) => onSiteError(err));
			chain = run;
			return run;
		};
		// Only the newest that waits is sent: another draft's last changes go out before this one's.
		if (waiting && waiting !== args.localId) void pace.flush();
		waiting = null;
		// A copy just opened is saved a few times in a row for its baseline (settleOpened).
		if (!auto || baselineFor === args.localId) return pace.ask(() => send(args), { now: true });
		waiting = args.localId;
		return pace.ask(async () => {
			waiting = null;
			// The draft as it is when its turn comes: the site's copy may have taken its place, or it is deleted.
			const row = await readLocalTemplate(args.localId);
			if (row) await send({ localId: row.id, name: row.name, edit: row.edit, savedAt: row.updatedAt });
		});
	}

	async function pushToSite(args: {
		localId: string;
		name: string;
		edit: Record<string, unknown>;
		savedAt: number;
	}): Promise<void> {
		const binding = bindingFor(args.localId);
		const step = nextSaveStep({
			binding,
			conflict: state.localId === args.localId && state.status.kind === "conflict",
			ended: state.status.kind === "ended",
		});
		if (step.kind === "skip" || !binding) return;
		if (baselineFor === args.localId && step.kind === "update") {
			// The editor's own form of the copy it just opened: nothing to send, only the baseline (withOpenedBaseline).
			const { edit, kept } = toSiteEdit(args.edit, refForBlob);
			if (!kept.length) {
				const settled = withOpenedBaseline(binding, edit, args.savedAt);
				saveBinding(settled);
				baselineHash = settled.syncedHash;
				return;
			}
			baselineHash = null;
		}
		const name = args.localId === state.localId ? await currentStoreName(args.name) : args.name;
		set({ status: { kind: "saving", detail: `Saving to ${session.site}…` } });
		const { edit, kept } = await siteEditFor(args.edit, binding.projectId);
		if (step.kind === "update" && isUnchanged(binding, edit, name)) {
			// Nothing new for the site: sending it would only move `modified` and make others' copies stale.
			saveBinding({ ...binding, syncedAt: args.savedAt });
			if (args.localId === state.localId) set({ status: { kind: "saved", at: Date.now() }, keptLocal: kept });
			return;
		}
		set({ status: { kind: "saving", detail: `Saving to ${session.site}…` } });
		const saved =
			step.kind === "create"
				? await client.createProject({ name, edit })
				: await client.updateProject(step.projectId, {
						edit,
						ifModified: step.ifModified,
						...(name !== binding.name ? { name } : {}),
					});
		saveBinding(bindingFromProject(args.localId, saved, edit, args.savedAt));
		if (args.localId === state.localId) set({ status: { kind: "saved", at: Date.now() }, keptLocal: kept });
	}

	/** "Save to the site": a draft made outside WordPress becomes a site project. */
	async function saveDraftToSite(): Promise<void> {
		const localId = state.localId;
		if (!localId) return;
		const row = await readLocalTemplate(localId);
		if (!row) throw new Error("Save the project first.");
		adoptNew(localId, row.name);
		set({ binding: bindingFor(localId), status: { kind: "idle" } });
		await afterLocalSave({ localId, name: row.name, edit: row.edit, savedAt: row.updatedAt });
	}

	/** "Save a copy" / "Save mine as a copy": the draft here becomes a new project this person owns. */
	async function saveCopy(): Promise<void> {
		const localId = state.localId;
		const binding = state.binding;
		if (!localId) return;
		const row = await readLocalTemplate(localId);
		if (!row) throw new Error("Save the project first.");
		const base = binding?.name || row.name;
		const name = base.endsWith("(copy)") ? base : `${base} (copy)`;
		set({ status: { kind: "saving", detail: `Saving a copy to ${session.site}…` } });
		try {
			const { edit, kept } = await siteEditFor(row.edit, null);
			const created = await client.createProject({ name, edit });
			// This draft now belongs to the copy; the original project opens fresh next time.
			dropBinding((b) => b.localId === localId);
			saveBinding(bindingFromProject(localId, created, edit, row.updatedAt));
			// Only its name: the editor may have saved it here again in the meantime.
			await renameLocalTemplate(localId, name);
			try {
				const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
				await useProjectStore.getState().renameProject(name);
			} catch {
				// The name on the site is right; the editor shows the old one until reopened.
			}
			set({ status: { kind: "saved", at: Date.now() }, keptLocal: kept });
		} catch (err) {
			onSiteError(err);
		}
	}

	/** "Reload theirs": the site's copy opens in a new draft; the draft here stays on this computer. */
	async function reloadTheirs(): Promise<string> {
		const binding = state.binding;
		if (!binding?.projectId) throw new Error("This project is not on the site.");
		const site = await client.project(binding.projectId);
		const fresh = newLocalTemplateId();
		// The current draft is unbound first, so a late autosave of it can never reach the site.
		dropBinding((b) => b.localId === binding.localId);
		await openSiteCopy(site, fresh);
		return fresh;
	}

	// ── The switcher ─────────────────────────────────────────────────────

	interface Row {
		id: string;
		name: string;
		is_builtin: boolean;
		user_id: string | null;
		local?: boolean;
		site?: { access: string; owner: string; modified: number };
	}

	/** "On this site" (mine and shared with me) and the drafts that are not site projects. */
	async function listRows(localRows: Row[]): Promise<Row[]> {
		let site: WpProject[] = [];
		try {
			site = await client.projects("both");
		} catch (err) {
			console.warn("[wp-project] could not list the site's projects", err);
		}
		const current = state.binding?.projectId ?? null;
		const siteRows: Row[] = site
			.filter((p) => p.id !== current)
			.map((p) => ({
				id: wpProjectTemplateId(p.id),
				name: p.name,
				is_builtin: false,
				user_id: String(p.owner?.id ?? ""),
				site: { access: p.access, owner: p.owner?.name ?? "", modified: p.modified },
			}));
		const bound = new Set(bindings().filter((b) => b.projectId !== null).map((b) => b.localId));
		return [...siteRows, ...localRows.filter((r) => !bound.has(r.id))];
	}

	/** Delete from the switcher: a site project (owner) and its draft here. False: not a site project, the host handles it. */
	async function deleteTemplate(id: string): Promise<boolean> {
		const projectId = wpProjectIdOf(id) ?? bindingFor(id)?.projectId ?? null;
		if (!projectId) {
			// A draft waiting to become a site project: just forget the plan.
			if (bindingFor(id)) dropBinding((b) => b.localId === id);
			return false;
		}
		const binding = bindingForProject(projectId);
		await client.deleteProject(projectId);
		dropBinding((b) => b.projectId === projectId);
		if (binding) await deleteLocalTemplate(binding.localId);
		return true;
	}

	// ── Media Library ────────────────────────────────────────────────────

	/** A Media Library file's bytes, from this browser's cache when it has them. */
	async function libraryFileBlob(item: WpMediaItem, onProgress?: (got: number, total: number) => void): Promise<Blob> {
		const ref = { id: item.id, size: item.size };
		const map = mediaMap();
		const known = Object.keys(map).filter((k) => map[k].id === item.id && map[k].size === item.size);
		for (const id of [wpCachedMediaId(siteKey, ref), ...known]) {
			const blob = await loadMediaBlob(id).catch(() => null);
			if (blob) return blob;
		}
		return client.fileBytes(item.id, null, onProgress);
	}

	return {
		siteKey,
		getState: () => state,
		subscribe(fn: () => void) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		dismissNotice: () => set({ notice: null }),
		bindingFor,
		bindingForProject,
		setCurrent,
		settleOpened,
		adoptNew,
		planOpenSite,
		openChosen,
		afterLocalSave,
		saveDraftToSite,
		saveCopy,
		reloadTheirs,
		listRows,
		deleteTemplate,
		rememberMedia,
		/** The Media Library title a blob id came from, for the editor's labels. */
		mediaNameFor: (blobId: string): string | null => mediaMap()[blobId]?.name ?? null,
		libraryFileBlob,
		/** For the bar: whether this draft can go to the Media Library and the site at all. */
		canUpload,
	};
}

export type WpProjectSync = ReturnType<typeof createWpProjectSync>;

let current: WpProjectSync | null = null;

export function setWpProjectSync(next: WpProjectSync | null): void {
	current = next;
}

export function getWpProjectSync(): WpProjectSync | null {
	return current;
}
