/**
 * project-media-store.ts — Zustand store for project-scoped media management.
 *
 * Manages:
 *   - The account library (one per account; its URL comes from the host)
 *   - Virtual folder navigation (breadcrumbs, current folder)
 *   - Project media items (fetched from library_items API)
 *   - Storage destination preferences (GHL / App Storage)
 */

import { useEffect, useState } from "react";
import { create } from "zustand";

// ── Types ───────────────────────────────────────────────────────────────────

export interface UserProject {
	id: string;
	name: string;
	role: "owner" | "editor" | "viewer";
}

export interface ProjectFolder {
	id: string;
	library_id: string;
	parent_id: string | null;
	name: string;
	created_by: string;
	created_at: string;
	updated_at: string;
}

export interface ProjectMediaItem {
	id: string;
	library_id: string;
	user_id: string;
	source: "supabase" | "ghl" | "url";
	source_id: string | null;
	name: string;
	media_type: "video" | "audio" | "image";
	mime_type: string | null;
	file_size: number | null;
	duration_seconds: number | null;
	width: number | null;
	height: number | null;
	url: string;
	thumbnail_url: string | null;
	folder_id: string | null;
	source_meta: Record<string, unknown>;
	created_at: string;
	updated_at: string;
}

/**
 * A single upload/storage destination — represents a specific connected
 * GHL location, the shared "App Storage" (My Files), or this computer.
 */
export interface StorageDestination {
	/** Unique key: "ghl-{locationId}", "app-storage", "this-computer" */
	id: string;
	/** `local` is a download to this computer: no upload, no account needed. */
	type: "ghl" | "app-storage" | "local";
	label: string;
	/** Whether the user has toggled this destination on for uploads. */
	enabled: boolean;
	/** GHL location_id (for GHL destinations). */
	locationId?: string;
}

interface BreadcrumbEntry {
	id: string | null; // null = root
	name: string;
}

// ── Store ───────────────────────────────────────────────────────────────────

interface ProjectMediaState {
	// Project selection
	selectedProjectId: string | null;
	selectedProjectName: string | null;

	// Folder navigation
	currentFolderId: string | null; // null = root
	folders: ProjectFolder[];
	breadcrumb: BreadcrumbEntry[];

	// Media items in current folder
	projectMedia: ProjectMediaItem[];
	isLoadingMedia: boolean;

	// Storage destinations (replaces old uploadDestinations + connectedServices)
	storageDestinations: StorageDestination[];
	isLoadingDestinations: boolean;

	// Actions
	navigateToFolder: (folderId: string | null) => void;
	createFolder: (name: string) => Promise<ProjectFolder | null>;
	/** Move a library row into a folder. Null is the library root. */
	moveMedia: (itemId: string, folderId: string | null) => Promise<void>;
	fetchProjectMedia: () => Promise<void>;
	fetchFolders: () => Promise<void>;
	addMediaItem: (item: ProjectMediaItem) => void;

	/** Fetch all connected accounts and build the destinations list. */
	fetchStorageDestinations: () => void;
	/**
	 * Same fetch, but at most once per session. Any surface that offers upload
	 * destinations can call this on mount; nothing in the editor owns the list
	 * now that the toolbar project picker is gone.
	 */
	ensureStorageDestinations: () => void;
	/** Toggle a specific destination on/off by ID. */
	toggleStorageDestination: (id: string) => void;
	/** A guest has no account storage: only this computer, and it is on. */
	useGuestDestinations: () => void;

	setInitialProject: (id: string, name: string) => void;
}

/** Always present: a download to this computer. Off by default for accounts. */
export const THIS_COMPUTER_DESTINATION: StorageDestination = {
	id: "this-computer",
	type: "local",
	label: "This computer",
	enabled: false,
};

/** Destinations that upload somewhere (not the download to this computer). */
export function cloudDestinations(list: readonly StorageDestination[]): StorageDestination[] {
	return list.filter((d) => d.enabled && d.type !== "local");
}

export function localDestinationEnabled(list: readonly StorageDestination[]): boolean {
	return list.some((d) => d.enabled && d.type === "local");
}

function getCloudSources(): Record<string, string | null> | null {
	const w = window as unknown as Record<string, unknown>;
	return (
		(w.__mediaEditorCloudSources as
			| Record<string, string | null>
			| undefined) ?? null
	);
}

/**
 * The account library's URL, as the host publishes it. A guest has none.
 */
export function libraryUrl(): string | null {
	if (typeof window === "undefined") return null;
	return getCloudSources()?.projectMediaUrl ?? null;
}

/** Whether this tab has an account library (read after the host publishes its URLs). */
export function useHasLibrary(): boolean {
	const [has, setHas] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setHas(!!libraryUrl()), 100);
		return () => clearTimeout(timer);
	}, []);
	return has;
}

/**
 * Helper: get enabled destinations from the store.
 * Can be called from outside React via `useProjectMediaStore.getState()`.
 */
export function getEnabledDestinations(): StorageDestination[] {
	return useProjectMediaStore
		.getState()
		.storageDestinations.filter((d) => d.enabled);
}

/** Guards `ensureStorageDestinations` — the list is per-session, not per-mount. */
let destinationsFetched = false;

export const useProjectMediaStore = create<ProjectMediaState>()((set, get) => ({
	// Initial state
	selectedProjectId: null,
	selectedProjectName: null,
	currentFolderId: null,
	folders: [],
	breadcrumb: [{ id: null, name: "Root" }],
	projectMedia: [],
	isLoadingMedia: false,
	storageDestinations: [
		// App Storage is always present and enabled by default
		{
			id: "app-storage",
			type: "app-storage",
			label: "My Files",
			enabled: true,
		},
		THIS_COMPUTER_DESTINATION,
	],
	isLoadingDestinations: false,

	// ── Project actions ─────────────────────────────────────────────────

	setInitialProject: (id: string, name: string) => {
		set({
			selectedProjectId: id,
			selectedProjectName: name,
			currentFolderId: null,
			breadcrumb: [{ id: null, name: "Root" }],
		});
	},

	// ── Folder actions ──────────────────────────────────────────────────

	fetchFolders: async () => {
		const base = libraryUrl();
		if (!base) return;

		try {
			const res = await fetch(
				`${base}/folders`,
			);
			if (!res.ok) return;
			const data = await res.json();
			set({ folders: data.folders ?? [] });
		} catch (err) {
			console.warn("[project-media-store] Failed to fetch folders:", err);
		}
	},

	navigateToFolder: (folderId: string | null) => {
		const { folders, breadcrumb } = get();

		if (folderId === null) {
			// Navigate to root
			set({
				currentFolderId: null,
				breadcrumb: [{ id: null, name: "Root" }],
			});
		} else {
			// Check if we're going back (clicking a breadcrumb)
			const existingIdx = breadcrumb.findIndex((b) => b.id === folderId);
			if (existingIdx >= 0) {
				set({
					currentFolderId: folderId,
					breadcrumb: breadcrumb.slice(0, existingIdx + 1),
				});
			} else {
				// Going deeper — find folder name
				const folder = folders.find((f) => f.id === folderId);
				set({
					currentFolderId: folderId,
					breadcrumb: [
						...breadcrumb,
						{ id: folderId, name: folder?.name || "Folder" },
					],
				});
			}
		}

		// Reload media for this folder
		get().fetchProjectMedia();
	},

	createFolder: async (name: string) => {
		const { currentFolderId } = get();
		const base = libraryUrl();
		if (!base) return null;

		try {
			const res = await fetch(
				`${base}/folders`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						name,
						parent_id: currentFolderId,
					}),
				},
			);
			if (!res.ok) {
				const err = await res.json().catch(() => ({}));
				console.warn(
					"[project-media-store] Create folder failed:",
					(err as { error?: string }).error,
				);
				return null;
			}
			const data = await res.json();
			const folder = data.folder as ProjectFolder;

			// Add to local list
			set((s) => ({ folders: [...s.folders, folder] }));
			return folder;
		} catch (err) {
			console.warn("[project-media-store] Create folder error:", err);
			return null;
		}
	},

	moveMedia: async (itemId: string, folderId: string | null) => {
		const base = libraryUrl();
		if (!base) throw new Error("Your library is not available here");
		const res = await fetch(
			`${base}/${encodeURIComponent(itemId)}`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ folder_id: folderId }),
			},
		);
		if (!res.ok) {
			const err = (await res.json().catch(() => ({}))) as { error?: string };
			throw new Error(err.error || "Could not move that file");
		}
		await get().fetchProjectMedia();
	},

	// ── Media actions ───────────────────────────────────────────────────

	fetchProjectMedia: async () => {
		const { currentFolderId } = get();
		const base = libraryUrl();
		if (!base) return;

		set({ isLoadingMedia: true });
		try {
			const folderParam =
				currentFolderId != null ? `?folder_id=${currentFolderId}` : "";
			const res = await fetch(
				`${base}${folderParam}`,
			);
			if (!res.ok) throw new Error(`${res.status}`);
			const data = await res.json();
			set({ projectMedia: data.items ?? [] });
		} catch (err) {
			console.warn("[project-media-store] Failed to fetch media:", err);
		} finally {
			set({ isLoadingMedia: false });
		}
	},

	addMediaItem: (item: ProjectMediaItem) => {
		set((s) => ({
			projectMedia: [item, ...s.projectMedia],
		}));
	},

	// ── Storage destination actions ─────────────────────────────────────

	toggleStorageDestination: (id: string) => {
		set((s) => ({
			storageDestinations: s.storageDestinations.map((d) =>
				d.id === id ? { ...d, enabled: !d.enabled } : d,
			),
		}));
	},

	/**
	 * Fetch connected GHL locations, then build
	 * the full storage destinations list. App Storage is always present.
	 */
	fetchStorageDestinations: () => {
		const sources = getCloudSources();
		set({ isLoadingDestinations: true });

		// Start with App Storage (always present, always enabled by default)
		const appStorage: StorageDestination = {
			id: "app-storage",
			type: "app-storage",
			label: "My Files",
			enabled: true,
		};

		const ghlPromise: Promise<StorageDestination[]> = sources?.ghlLocationsUrl
			? fetch(sources.ghlLocationsUrl)
					.then((res) => (res.ok ? res.json() : null))
					.then((data) => {
						const locations = data?.locations ?? [];
						return locations.map(
							(loc: {
								id: string;
								location_id: string;
								location_name: string;
							}) => ({
								id: `ghl-${loc.location_id}`,
								type: "ghl" as const,
								label: loc.location_name || loc.location_id,
								enabled: false,
								locationId: loc.location_id,
							}),
						);
					})
					.catch(() => [])
			: Promise.resolve([]);

		ghlPromise.then((ghlDests) => {
			// Keep the local toggle as the user left it (a guest has it on).
			const local =
				get().storageDestinations.find((d) => d.type === "local") ?? THIS_COMPUTER_DESTINATION;
			const guest = get().storageDestinations.every((d) => d.type === "local" || !d.enabled);
			const allDests = [
				...ghlDests,
				{ ...appStorage, enabled: !guest || !local.enabled },
				local,
			];
			set({ storageDestinations: allDests, isLoadingDestinations: false });
		});
	},

	useGuestDestinations: () => {
		set({
			storageDestinations: [{ ...THIS_COMPUTER_DESTINATION, enabled: true }],
			isLoadingDestinations: false,
		});
		destinationsFetched = true;
	},

	ensureStorageDestinations: () => {
		// A run before the host published its cloud-source URLs can only ever find
		// App Storage, so that one does not count as the fetch.
		if (destinationsFetched || get().isLoadingDestinations) return;
		if (!getCloudSources()) return;
		destinationsFetched = true;
		get().fetchStorageDestinations();
	},
}));
