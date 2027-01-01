/**
 * Where the editor is running, as one object it asks instead of branching on
 * `isGuestSession()`. The same editor runs signed in, as a guest, in HighLevel,
 * in the desktop app, on a box's page and in WordPress; each of those installs
 * a host, and the editor reads what it may do from it. Every call that
 * branched on `isGuestSession()` now asks one of the groups below (step 2,
 * 2026-12-04).
 *
 * This folder imports nothing of the app (scripts/import-boundaries.json): the
 * hosts themselves live with the code that knows each place (lib/editor/hosts.ts,
 * and for an external host such as WordPress, its integration).
 *
 * Each group answers one question the editor used to answer with "is this a
 * guest?". Ask the group the branch is about, not `kind`: a desktop or
 * WordPress host can say yes to one and no to another.
 */

import type { ComponentType } from "react";

/** Plan, credits and entitlements. */
export interface EditorHostBilling {
	/**
	 * Whether there is an account whose plan, trial credits and entitlements
	 * can be read from the server. False for a guest: nothing is asked, and
	 * every cloud need is treated as not included.
	 */
	readonly hasPlan: boolean;
}

/** What the editor reports about how it is used. */
export interface EditorHostTelemetry {
	/**
	 * Whether anonymous guest usage events are posted (lib/guest/events.ts).
	 * Only a guest on the site sends them; an account and the desktop app's
	 * bundled offline copy, which has no server, send none.
	 */
	readonly guestEvents: boolean;
}

/** Where work is kept. */
export interface EditorHostStorage {
	/**
	 * Whether templates, media, renders, recordings, chats and settings are
	 * saved to an account. False: they stay on this device (IndexedDB, OPFS,
	 * localStorage), and anything that needs a server copy is skipped.
	 */
	readonly account: boolean;
}

/** What the editor can read besides the open template. */
export interface EditorHostLibraries {
	/**
	 * Whether the account's libraries can be read from the server: pipelines and
	 * their rows, sources and their transcripts and indexes, avatars, voices,
	 * objects, inspiration, brand guides, generated videos. False: only what is
	 * on this device.
	 */
	readonly account: boolean;
}

/** Where a job runs. */
export interface EditorHostCompute {
	/**
	 * Whether a job may run on our servers: the fleet, the render queue, the
	 * account's AI providers and machines. False: this tab, this device, or a
	 * machine the person connected here.
	 */
	readonly cloud: boolean;
}

/** Who is using the editor, as far as prompts go. */
export interface EditorHostIdentity {
	/**
	 * Whether something that needs an account asks the person to sign up (or
	 * says what works here without one) rather than to upgrade.
	 */
	readonly promptForAccount: boolean;
}

/** What the AI Director may use. */
export interface EditorHostDirector {
	/**
	 * Whether the Director gets the account's tool catalogue and models (server
	 * tools, the built-in AI, account keys). False: the tools that run in the
	 * page and the models on this device.
	 */
	readonly accountTools: boolean;
}

/** Keeping several tabs and devices in step. */
export interface EditorHostSync {
	/**
	 * Whether the editor posts presence for the account, follows changes made
	 * on its other tabs and devices, and reads the open-tab list. False: this
	 * tab is on its own.
	 */
	readonly account: boolean;
}

/** This computer's own programs, when the page is inside the desktop app. */
export interface EditorHostMachine {
	/**
	 * Whether a GGUF language model may run in the desktop app's llama-server
	 * instead of WebAssembly in the tab. Only matters inside the app: elsewhere
	 * there is no program to hand it to. False keeps it in the tab.
	 */
	readonly languageModel: boolean;
	/**
	 * Whether captions may be made by the desktop app's whisper.cpp instead of
	 * Whisper in the tab. Same rule: only matters inside the app.
	 */
	readonly captions: boolean;
}

/** The site the page was served by: its accounts, training and community. */
export interface EditorHostSite {
	/**
	 * Whether there is a site behind the page to ask (/api/…): for the
	 * account's theme, the site's courses and its boards. False in the desktop
	 * app's bundled copy, which is served by a program on this computer with no
	 * such routes: the editor shows what it holds itself and asks for nothing.
	 */
	readonly api: boolean;
}

export interface EditorHost {
	/** Who the editor runs for. Kept for logs and tests; decide by the members, not by this. */
	readonly kind: "account" | "guest" | "desktop";
	readonly billing: EditorHostBilling;
	readonly telemetry: EditorHostTelemetry;
	readonly storage: EditorHostStorage;
	readonly libraries: EditorHostLibraries;
	readonly compute: EditorHostCompute;
	readonly identity: EditorHostIdentity;
	readonly director: EditorHostDirector;
	readonly sync: EditorHostSync;
	readonly machine: EditorHostMachine;
	readonly site: EditorHostSite;
}

/**
 * A row in the template switcher, as the editor lists it.
 */
export interface ExternalHostTemplateRow {
	id: string;
	name: string;
	is_builtin: boolean;
	user_id: string | null;
	/** Saved in this browser only ("On this device"). */
	local?: boolean;
	/** A project kept on the host: who may open it, whose it is, when it changed. */
	site?: { access: string; owner: string; modified: number };
}

/** Projects kept on the external host instead of an account. */
export interface ExternalHostProjects {
	/**
	 * After the editor saved a template here: the host keeps its own copy in
	 * step. `auto`: the editor saved by itself, as it does a few seconds after
	 * each change, so the host may send its copy later, with what follows.
	 */
	afterLocalSave(args: {
		localId: string;
		name: string;
		edit: Record<string, unknown>;
		/** When it was saved here (the row's `updatedAt`): a later save here is one the host has not got. */
		savedAt: number;
		auto?: boolean;
	}): Promise<void>;
	/** Another template of this device is open in the editor now, put there in place (by the person's AI app). */
	opened?(localId: string): void;
	/** A template made here (new or a copy) becomes one of the host's projects on its next save. */
	adoptNew(localId: string, name: string): void;
	/** The switcher's rows: the host's projects, then this device's drafts that are not one. */
	listRows(localRows: ExternalHostTemplateRow[]): Promise<ExternalHostTemplateRow[]>;
	/** Delete from the switcher. False: not the host's project, the editor deletes it as usual. */
	deleteTemplate(id: string): Promise<boolean>;
}

/**
 * An external host the editor was opened from (integrations/hosts): a WordPress site today, a
 * Framer site or a Shopify store later. Null everywhere else. Its members are what the host adds
 * to the editor; each is optional, and the editor shows nothing for one it lacks.
 */
export interface EditorHostExternal {
	/** The host app id (integrations/hosts/apps.ts), e.g. "wordpress". For logs and tests. */
	readonly app: string;
	/** The host's name as the person knows it (a site's name), for copy such as "Saved in {site}". */
	readonly label: string;
	/** Saves an export to the host (WordPress: its Media Library). */
	saveExport?(blob: Blob, filename: string, onProgress?: (sent: number, total: number) => void): Promise<unknown>;
	/** The host's panel in the account menu (who you are on the host, which account pays). */
	readonly AccountPanel?: ComponentType<{ onClose: () => void }>;
	/** The host's own media, listed with the other sources. */
	readonly MediaSource?: ComponentType<{ compact?: boolean }>;
	/** Where projects are kept, when the host keeps them. */
	readonly projects?: ExternalHostProjects | null;
}

/** A signed-in account: what the editor assumes until a host says otherwise. */
export const ACCOUNT_EDITOR_HOST: EditorHost = Object.freeze({
	kind: "account",
	billing: Object.freeze({ hasPlan: true }),
	telemetry: Object.freeze({ guestEvents: false }),
	storage: Object.freeze({ account: true }),
	libraries: Object.freeze({ account: true }),
	compute: Object.freeze({ cloud: true }),
	identity: Object.freeze({ promptForAccount: false }),
	director: Object.freeze({ accountTools: true }),
	sync: Object.freeze({ account: true }),
	machine: Object.freeze({ languageModel: true, captions: true }),
	site: Object.freeze({ api: true }),
});

let current: EditorHost = ACCOUNT_EDITOR_HOST;

/** Installed once by the page that mounts the editor, before it mounts. */
export function setEditorHost(host: EditorHost): void {
	current = host;
}

export function getEditorHost(): EditorHost {
	return current;
}

let external: EditorHostExternal | null = null;

/**
 * Installed by an external host's editor page once it knows the host (after reading its launch),
 * and cleared when the page unmounts. Separate from {@link setEditorHost}: the external host rides
 * on top of whichever editor host runs (a guest's today).
 */
export function setExternalHost(next: EditorHostExternal | null): void {
	external = next;
}

/** The external host the editor was opened from, or null. Ask this, never an integration. */
export function getExternalHost(): EditorHostExternal | null {
	return external;
}
