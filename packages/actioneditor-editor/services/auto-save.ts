import type { Project } from "@actioneditor/core";

export interface AutoSaveConfig {
	interval: number;
	maxSlots: number;
	enabled: boolean;
	debounceTime: number;
	/**
	 * Save the project where it lives this long after its last change. Null
	 * leaves that to the interval, which also saves while the changes go on
	 * without a pause.
	 */
	saveAfterChange: number | null;
}

/**
 * Keeps in this browser what the project's own save does not have yet, and
 * offers it when the project is opened again (services/unsaved-copy.ts). The
 * editor on screen sets it.
 */
export interface UnsavedCopyKeeper {
	/**
	 * Copy the project as it stands (`hash`), in this step: the page may be
	 * closing. False when it could not.
	 */
	write(hash: string): boolean;
	/** The project stands as it was last saved (`hash`): the copy is done with. */
	saved(hash: string): void;
	/** A project was loaded from where it lives: a copy made until now is of what it took the place of. */
	loaded(): void;
}

export interface AutoSaveMetadata {
	id: string;
	projectId: string;
	projectName: string;
	timestamp: number;
	slot: number;
	isRecovery: boolean;
}

interface AutoSaveRecord {
	id: string;
	projectId: string;
	projectName: string;
	timestamp: number;
	slot: number;
	data: string;
	/**
	 * Which editor session wrote this snapshot. Absent on records from before
	 * sessions were namespaced — those stay readable so a deploy cannot hide a
	 * recovery the user has not accepted yet.
	 */
	scopeKey?: string | null;
}

const DEFAULT_CONFIG: AutoSaveConfig = {
	interval: 30000, // 30 seconds
	maxSlots: 3,
	enabled: true,
	debounceTime: 2000, // 2 seconds
	saveAfterChange: null,
};

const AUTO_SAVE_DB_NAME = "openreel-autosave";
const AUTO_SAVE_DB_VERSION = 1;
const AUTO_SAVE_STORE = "autosaves";

type AutoSaveEventType = "saved" | "restored" | "error" | "recoveryAvailable";
type AutoSaveEventCallback = (data?: unknown) => void;

/** Media item fields that arrive or are drawn after an open, and that no save carries. */
const NOT_EDITS = new Set([
	"blob",
	"isPlaceholder",
	"thumbnailUrl",
	"filmstripThumbnails",
	"waveformData",
]);

class AutoSaveManager {
	private config: AutoSaveConfig;
	private db: IDBDatabase | null = null;
	private intervalId: ReturnType<typeof setInterval> | null = null;
	private debounceTimeoutId: ReturnType<typeof setTimeout> | null = null;
	private lastSavedHash: string = "";
	private currentSlot: number = 0;
	private listeners: Map<AutoSaveEventType, Set<AutoSaveEventCallback>> =
		new Map();

	private pendingProject: Project | null = null;
	private isDirty: boolean = false;
	private paused: boolean = false;
	private getProject: (() => Project) | null = null;
	/** Between `start` and `stop`. The settings are known before that (`configure`), and start nothing. */
	private started: boolean = false;
	/** What a save writes beside the project (`attachProject`). */
	private getBeside: (() => unknown) | null = null;
	/**
	 * Saves the project where it lives (the host's own Save: this device for a
	 * guest, the template row for an account). Crash-recovery snapshots are
	 * written regardless; this is the save a person would otherwise press.
	 * Answers false when there was nowhere to save it.
	 */
	private projectSaver: (() => Promise<unknown>) | null = null;
	/** The last save by itself had nowhere to go: the next saver may know where. */
	private nowhereToSave = false;
	private lastProjectSaveHash: string = "";
	private projectSaveInFlight = false;
	/** The save by itself under way, or the last one: it ends when that has, saved or not. */
	private projectSave: Promise<void> = Promise.resolve();
	/** How often a project was loaded into the store. A save that had to wait reads this: the one in there now may go by the same id. */
	loads = 0;
	/** Set when the project was replaced by its saved version while a tick's save ran. */
	private reloadedDuringSave = false;
	/** Set when a save marked what it wrote itself (`markProjectSaved`) while a tick waited for it. */
	private markedDuringSave = false;
	/** Set while the host must not save the project (see `holdProjectSaves`). */
	private projectSavesHeld = false;
	private lastProjectSavedAt: number | null = null;
	/** The save a few seconds after the last change (`saveAfterChange`). */
	private quickSaveId: ReturnType<typeof setTimeout> | null = null;
	/** The project changed since the save under way read it, and its turn came meanwhile. */
	private saveAgain = false;
	/** The last save by itself failed. The interval tries again, not every change. */
	private projectSaveFailed = false;
	/** At least this long between two saves by themselves after a change (`setProjectSaveGap`). */
	private projectSaveGap = 0;
	private projectSaveStartedAt = 0;
	private copyKeeper: UnsavedCopyKeeper | null = null;
	/** The project as its copy has it, or as it was opened: there is nothing to copy while it stands so. */
	private keptHash: string = "";
	/** The project as it was opened, whether or not that is as it is saved (`markProjectOpened`). */
	private openedHash: string = "";
	/** The project as it was when a Merge Data row came onto it (`markRowShown`). */
	private underRowHash: string = "";
	/** `session:<id>` for the realm currently writing. Null writes the legacy id. */
	private scopeKey: string | null = null;

	constructor(config: Partial<AutoSaveConfig> = {}) {
		this.config = { ...DEFAULT_CONFIG, ...config };
	}

	/**
	 * Temporarily suspend auto-save. Used while a generation run churns the
	 * shared project store so transient generated projects aren't written to
	 * crash-recovery. `markDirty`/`saveIfDirty` no-op until `resume()`.
	 */
	pause(): void {
		// A change of the last two seconds has no copy yet, and the store is about to hold another project.
		if (this.debounceTimeoutId) this.keepCopyNow();
		this.paused = true;
		this.clearWaits();
	}

	/** Resume auto-save after a `pause()`. */
	resume(): void {
		if (!this.paused) return;
		this.paused = false;
		// What was waiting for its save when the run began is still waiting.
		if (this.hasUnsavedProjectChanges()) this.queueQuickSave();
	}

	/** The copy and the save that wait for the changes to pause. */
	private clearWaits(): void {
		if (this.debounceTimeoutId) clearTimeout(this.debounceTimeoutId);
		if (this.quickSaveId) clearTimeout(this.quickSaveId);
		this.debounceTimeoutId = null;
		this.quickSaveId = null;
	}

	/**
	 * Stop (or allow again) the tick's save of the project where it lives,
	 * leaving the crash-recovery snapshots running. The editor holds it while a
	 * newer version saved elsewhere waits on the person's choice. Separate from
	 * `pause()`, which a generation run lifts when it ends.
	 */
	holdProjectSaves(held: boolean): void {
		const wasHeld = this.projectSavesHeld;
		this.projectSavesHeld = held;
		if (wasHeld && !held) this.queueQuickSave();
	}

	async initialize(): Promise<void> {
		try {
			this.db = await this.openDatabase();
		} catch (error) {
			console.error("[AutoSave] Failed to initialize:", error);
			this.emit("error", { error, message: "Failed to initialize auto-save" });
		}
	}

	private openDatabase(): Promise<IDBDatabase> {
		return new Promise((resolve, reject) => {
			if (typeof indexedDB === "undefined") {
				reject(new Error("IndexedDB not supported"));
				return;
			}

			const request = indexedDB.open(AUTO_SAVE_DB_NAME, AUTO_SAVE_DB_VERSION);

			request.onerror = () => {
				reject(
					new Error(
						`Failed to open auto-save database: ${request.error?.message}`,
					),
				);
			};

			request.onsuccess = () => {
				resolve(request.result);
			};

			request.onupgradeneeded = (event) => {
				const db = (event.target as IDBOpenDBRequest).result;

				if (!db.objectStoreNames.contains(AUTO_SAVE_STORE)) {
					const store = db.createObjectStore(AUTO_SAVE_STORE, {
						keyPath: "id",
					});
					store.createIndex("projectId", "projectId", { unique: false });
					store.createIndex("timestamp", "timestamp", { unique: false });
					store.createIndex("slot", "slot", { unique: false });
				}
			};
		});
	}

	/**
	 * Apply user settings. The Settings → General panel owns `enabled` and the
	 * interval; before this they were stored and never read, so turning auto-save
	 * off left it running at the hard-coded 30s.
	 *
	 * Safe to call while running: the periodic timer is rebuilt at the new
	 * interval, and disabling stops it outright.
	 */
	configure(config: Partial<AutoSaveConfig>): void {
		const wasEnabled = this.config.enabled;
		const previousInterval = this.config.interval;
		this.config = { ...this.config, ...config };

		if (!this.config.enabled) {
			this.clearTimer();
			return;
		}
		// Nothing to restart unless it was already running and the cadence moved
		// (or it was off and is now on).
		const cadenceChanged = this.config.interval !== previousInterval;
		if (this.started && this.getProject && (!wasEnabled || cadenceChanged)) {
			this.start(this.getProject);
		}
	}

	isEnabled(): boolean {
		return this.config.enabled;
	}

	/**
	 * Writes and recovery for this realm belong to one session. A second realm
	 * sharing this IndexedDB must not offer this realm's snapshot, and must not
	 * overwrite its slot ids.
	 */
	setScope(scopeKey: string | null): void {
		const next = scopeKey?.trim() || null;
		if (next === this.scopeKey) return;
		this.scopeKey = next;
		this.currentSlot = 0;
		this.lastSavedHash = "";
	}

	/**
	 * How the project is read: the store's copy with its engines' clips, the
	 * shape every hash here compares. The store attaches it as it loads, because
	 * an open is marked before the timer starts (the editor mounts after its
	 * load, and an agent's page may never start it). `start` attaches it too.
	 * `getBeside`: what a save writes that is not in the project, and can be
	 * changed without it.
	 */
	attachProject(getProject: () => Project, getBeside: (() => unknown) | null = null): void {
		this.getProject = getProject;
		this.getBeside = getBeside;
	}

	start(getProject: () => Project): void {
		// Remember the accessor even when disabled, so `configure({enabled: true})`
		// can start without the caller having to re-supply it.
		this.getProject = getProject;
		this.started = true;
		if (!this.config.enabled) {
			return;
		}

		this.clearTimer(); // That of an earlier start

		// Initial save
		this.pendingProject = getProject();
		this.saveIfDirty();

		// Set up periodic saves: the recovery snapshot, then the project itself.
		this.intervalId = setInterval(() => void this.runTick(), this.config.interval);

		// Changed before this ran (the editor starts it once it is mounted, and an
		// agent can be faster), or while auto-save was off: nothing has said so yet.
		if (this.hasUnsavedProjectChanges()) this.markDirty();
	}

	/** One interval tick: the recovery snapshot, then the project where it lives. */
	async runTick(): Promise<void> {
		if (!this.getProject) return;
		this.pendingProject = this.getProject();
		await this.saveIfDirty();
		await this.saveProjectIfChanged();
	}

	/**
	 * The host's own save, called a few seconds after a change and on each tick
	 * when the project changed since the last one. It answers false when it
	 * wrote nothing: the open template is a built-in, which is not saved by
	 * itself, or the editor is just moving on to another one. The changes then
	 * stay unsaved, and nobody is told of a failure.
	 */
	setProjectSaver(saver: (() => Promise<unknown>) | null): void {
		this.projectSaver = saver;
		if (saver && this.nowhereToSave) this.queueQuickSave();
	}

	/**
	 * Leave at least this long between two saves a change brings about: each one
	 * sends the whole project, and somebody who changes something every few
	 * seconds does not need each of them sent. The interval and a page that is
	 * left do not wait for it.
	 */
	setProjectSaveGap(ms: number): void {
		this.projectSaveGap = Math.max(0, ms);
	}

	/** Who keeps a copy of what is not saved yet: the editor on screen, or nobody. */
	setCopyKeeper(keeper: UnsavedCopyKeeper | null): void {
		this.copyKeeper = keeper;
	}

	/**
	 * Copy what the project's own save does not have, in this step. Nothing to
	 * do while the project stands as it was saved, opened or last copied; a
	 * change taken back takes its copy with it. With auto-save off no copy is
	 * made, unless `evenOff`: one that was there is taken over.
	 */
	keepCopyNow({ evenOff = false }: { evenOff?: boolean } = {}): void {
		if (!this.copyKeeper || this.paused) return;
		// Neither loaded nor saved here: what changed in it cannot be told.
		if (!this.lastProjectSaveHash && !this.keptHash) return;
		const hash = this.projectHash();
		if (!hash) return;
		if (hash === this.lastProjectSaveHash) {
			this.keptHash = hash;
			this.copyKeeper.saved(hash);
		} else if ((this.config.enabled || evenOff) && hash !== this.keptHash && this.copyKeeper.write(hash)) {
			this.keptHash = hash;
		}
	}

	/**
	 * The page is hidden, closes, or the editor is left. The copy first and in
	 * this step, since a page that closes may not get another; then the
	 * project's own save, which a page that lives on finishes.
	 */
	saveOnLeaving(): void {
		if (this.paused || !this.config.enabled) return;
		this.keepCopyNow();
		void this.saveProjectIfChanged();
	}

	/**
	 * Something is about to stand in the project's place, such as a row of the
	 * table: what was changed until now is saved first, as it would be a few
	 * seconds later. Resolves when it is, or after `atMostMs`.
	 */
	async saveFirst(atMostMs: number): Promise<void> {
		if (!this.hasUnsavedProjectChanges()) return;
		// One that is under way may have read the project before the last change.
		const saved = this.saveProjectIfChanged().then(() => this.saveProjectIfChanged());
		await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, atMostMs))]);
	}

	/**
	 * Run the host's save now, changed or not. False when it wrote nothing, or
	 * no host save is set yet. The WordPress host runs it on open to learn what
	 * the editor sends for a project it has not changed
	 * (integrations/wordpress/components/wp-editor-page.tsx).
	 */
	async saveProjectNow(): Promise<boolean> {
		return !!this.projectSaver && (await this.projectSaver()) !== false;
	}

	/**
	 * The project as it stands was just saved (by the person or by a tick):
	 * nothing to save until it changes. A save may pass the hash it took when it
	 * read the project (`projectHash()`), so an edit made while the save was on
	 * the network is not marked saved along with it.
	 */
	markProjectSaved(hash?: string): void {
		if (!this.getProject) return;
		try {
			const next = hash || this.fullHash(this.getProject());
			if (!next) return;
			this.lastProjectSaveHash = next;
			this.lastProjectSavedAt = Date.now();
			this.markedDuringSave = true;
			this.projectSaveFailed = false;
		} catch {
			/* a project mid-change; the next tick compares again */
			return;
		}
		this.keepCopyAfterSave();
	}

	/**
	 * After a save the copy goes, or is made again of what changed while the
	 * save was on its way. Not while somebody is still at it: a copy ends the
	 * undo step they are in, and the next pause brings one anyway (`markDirty`).
	 */
	private keepCopyAfterSave(): void {
		if (this.debounceTimeoutId && this.projectHash() !== this.lastProjectSaveHash) return;
		this.keepCopyNow();
	}

	/** The project's hash now, for a save to hand back to `markProjectSaved`. Empty when there is none. */
	projectHash(): string {
		if (!this.getProject) return "";
		try {
			return this.fullHash(this.getProject());
		} catch {
			return "";
		}
	}

	/**
	 * The project was just replaced by the version saved in its row (a newer
	 * save from elsewhere, opened because this tab had nothing of its own to
	 * lose, and marked with `markProjectLoaded` by the load). A tick whose save
	 * found that out must not put its own older hash back.
	 */
	markProjectReloaded(): void {
		if (this.projectSaveInFlight) this.reloadedDuringSave = true;
	}

	/**
	 * The project as it stands was just loaded from where it lives: it counts
	 * as saved until it changes. Without this the first tick after an open
	 * wrote the untouched project back, which moved the row's version under any
	 * agent or other tab working on the same template, and their next save was
	 * refused. Call it with nothing awaited since the load, so no edit is
	 * counted with it; what the open changes later and is not an edit carries
	 * itself (`carryProjectSaved`). Hashed as the tick hashes it, the project
	 * with its engines' clips: a mark of the store's bare project never matched.
	 */
	markProjectLoaded(): void {
		this.loads++;
		// Empty when it cannot be told, which reads as "may have changes".
		this.lastProjectSaveHash = this.projectHash();
		this.keptHash = this.lastProjectSaveHash;
		this.openedHash = this.lastProjectSaveHash;
		this.projectSaveFailed = false;
		// A tick saving the project this load replaced must not put its hash back.
		if (this.projectSaveInFlight) this.reloadedDuringSave = true;
		this.copyKeeper?.loaded();
	}

	/**
	 * The project was opened with something a save has yet to write (narration
	 * made as it opened), so it does not count as saved. But nobody has changed
	 * anything in it: there is nothing to keep a copy of until somebody does.
	 */
	markProjectOpened(): void {
		this.loads++;
		this.keptHash = this.projectHash();
		this.openedHash = this.keptHash;
	}

	/** Whether the project stands as it was opened: nobody has changed anything in it. */
	standsAsOpened(): boolean {
		const hash = this.projectHash();
		return !!hash && hash === this.openedHash;
	}

	/** A Merge Data row comes onto the project as it stands: whatever differs from it later was changed while the row was shown. */
	markRowShown(): void {
		this.underRowHash = this.projectHash();
	}

	/** Whether somebody changed the project since a row came onto it, and no save has that yet. */
	changedUnderRow(): boolean {
		return this.projectHash() !== this.underRowHash && this.hasUnsavedProjectChanges() !== false;
	}

	/**
	 * Make `change`, something that is not an edit (a video's file and size
	 * arriving after the open, a load's masks reaching their engine): when the
	 * project counted as saved before it, it still does after. Synchronous, so
	 * no edit can land in between and be counted with it. Both sides are hashed
	 * in the tick's shape. What needed no new copy before it needs none after.
	 * `toSave`: the next save is to write it, and only that second part holds.
	 */
	carryProjectSaved(change: () => void, { toSave = false }: { toSave?: boolean } = {}): void {
		const before = this.projectHash();
		const saved = !toSave && !!before && before === this.lastProjectSaveHash;
		const kept = !!before && before === this.keptHash;
		const opened = !!before && before === this.openedHash;
		const underRow = !!before && before === this.underRowHash;
		change();
		if (!saved && !kept && !opened && !underRow) return;
		const hash = this.projectHash();
		if (!hash) return;
		if (saved) this.lastProjectSaveHash = hash;
		if (kept) this.keptHash = hash;
		if (opened) this.openedHash = hash;
		if (underRow) this.underRowHash = hash;
	}

	/**
	 * Whether the project differs from what was last saved where it lives. Null
	 * when that cannot be told: nothing has been saved or marked saved yet this
	 * session, or no project is attached. Callers deciding whether edits could
	 * be lost treat null as "may have".
	 */
	hasUnsavedProjectChanges(): boolean | null {
		if (!this.getProject || !this.lastProjectSaveHash) return null;
		try {
			const hash = this.fullHash(this.getProject());
			return hash ? hash !== this.lastProjectSaveHash : null;
		} catch {
			return null;
		}
	}

	/** When the project was last saved where it lives, by anyone. Null until the first save this session. */
	getLastProjectSavedAt(): number | null {
		return this.lastProjectSavedAt;
	}

	/**
	 * The whole project, hashed (FNV-1a over its JSON): a changed word in a
	 * caption counts, which the snapshot hash's counts and modifiedAt can miss.
	 * Once a tick, on a project that is stringified for its snapshot anyway.
	 * What a media item gains after an open is not an edit, and no save carries
	 * it: its file (null until then, {} in JSON after), its placeholder flag,
	 * and the pictures and waveform drawn from the file. Left out, opening a
	 * template does not read as a change to write back.
	 */
	private fullHash(project: Project): string {
		let text: string;
		try {
			text = JSON.stringify([project, this.getBeside?.()], (key, value) =>
				NOT_EDITS.has(key) ? undefined : value,
			);
		} catch {
			return "";
		}
		let h = 0x811c9dc5;
		for (let i = 0; i < text.length; i++) {
			h ^= text.charCodeAt(i);
			h = Math.imul(h, 0x01000193) >>> 0;
		}
		return `${text.length}:${h.toString(16)}`;
	}

	private saveProjectIfChanged(): Promise<void> {
		if (this.projectSaveInFlight) this.saveAgain = true;
		else this.projectSave = this.writeProjectIfChanged();
		return this.projectSave;
	}

	private async writeProjectIfChanged(): Promise<void> {
		if (this.paused || this.projectSavesHeld || !this.config.enabled || !this.projectSaver || !this.getProject) return;
		const hash = this.fullHash(this.getProject());
		if (!hash || hash === this.lastProjectSaveHash) return;
		this.projectSaveInFlight = true;
		const savedBefore = this.projectSaveStartedAt;
		this.projectSaveStartedAt = Date.now();
		this.saveAgain = false;
		this.reloadedDuringSave = false;
		this.markedDuringSave = false;
		try {
			this.nowhereToSave = (await this.projectSaver()) === false;
			if (this.nowhereToSave) {
				this.projectSaveStartedAt = savedBefore;
				return;
			}
			this.projectSaveFailed = false;
			// A failed save throws and keeps the old hash, so the next tick retries. A
			// host that marked what it wrote read the project later than this hash did.
			if (!this.reloadedDuringSave && !this.markedDuringSave) {
				this.lastProjectSaveHash = hash;
				this.keepCopyAfterSave();
			}
			this.lastProjectSavedAt = Date.now();
			this.emit("saved", { projectSaved: true, timestamp: this.lastProjectSavedAt });
		} catch (error) {
			this.projectSaveFailed = true;
			console.warn("[AutoSave] Project save failed; the recovery copy stands:", error);
			this.emit("error", { error, message: "Auto-save could not save the project" });
		} finally {
			this.projectSaveInFlight = false;
			if (this.saveAgain) {
				this.saveAgain = false;
				this.queueQuickSave();
			}
		}
	}

	/**
	 * Save a few seconds from now (`saveAfterChange`), and not before the last
	 * save is `projectSaveGap` ago. Each change starts the wait again. After a
	 * save that failed the changes wait for the interval: the person is told
	 * once a minute that it does not work, not every few seconds. So does a
	 * project not yet known to be saved (`markProjectOpened`): what came with
	 * its open, such as a file on its way up, has that long to arrive.
	 */
	private queueQuickSave(): void {
		if (this.quickSaveId) clearTimeout(this.quickSaveId);
		this.quickSaveId = null;
		const wait = this.config.saveAfterChange;
		if (wait === null || !this.intervalId || this.paused || this.projectSaveFailed || !this.lastProjectSaveHash) return;
		const gapLeft = this.projectSaveStartedAt + this.projectSaveGap - Date.now();
		this.quickSaveId = setTimeout(() => {
			this.quickSaveId = null;
			void this.saveProjectIfChanged();
		}, Math.max(wait, gapLeft));
	}

	stop(): void {
		this.started = false;
		this.clearTimer();
	}

	private clearTimer(): void {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}
		this.clearWaits();
	}

	markDirty(): void {
		if (this.paused || !this.config.enabled) return;
		this.isDirty = true;

		// Debounce the save
		if (this.debounceTimeoutId) {
			clearTimeout(this.debounceTimeoutId);
		}

		this.debounceTimeoutId = setTimeout(() => {
			this.debounceTimeoutId = null;
			this.saveIfDirty();
			this.keepCopyNow();
		}, this.config.debounceTime);
		this.queueQuickSave();
	}

	private async saveIfDirty(): Promise<void> {
		if (this.paused || !this.config.enabled) return;
		if (!this.pendingProject || !this.isDirty) {
			return;
		}

		const project = this.pendingProject;
		const hash = this.computeHash(project);

		if (hash === this.lastSavedHash) {
			return; // No changes
		}

		try {
			await this.save(project);
			this.lastSavedHash = hash;
			this.isDirty = false;
		} catch (error) {
			console.error("[AutoSave] Save failed:", error);
			this.emit("error", { error, message: "Auto-save failed" });
		}
	}

	private async save(project: Project): Promise<void> {
		if (!this.db) {
			throw new Error("Auto-save database not initialized");
		}

		const scopeKey = this.scopeKey;
		const record: AutoSaveRecord = {
			id: scopeKey
				? `${scopeKey}:${project.id}-slot-${this.currentSlot}`
				: `${project.id}-slot-${this.currentSlot}`,
			projectId: project.id,
			projectName: project.name,
			timestamp: Date.now(),
			slot: this.currentSlot,
			data: JSON.stringify(project),
			...(scopeKey ? { scopeKey } : {}),
		};

		await this.saveRecord(record);

		this.currentSlot = (this.currentSlot + 1) % this.config.maxSlots;
		await this.cleanupOldSaves(project.id);

		this.emit("saved", {
			projectId: project.id,
			timestamp: record.timestamp,
			slot: record.slot,
		});
	}

	private saveRecord(record: AutoSaveRecord): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.db) {
				reject(new Error("Database not initialized"));
				return;
			}

			const tx = this.db.transaction(AUTO_SAVE_STORE, "readwrite");
			const store = tx.objectStore(AUTO_SAVE_STORE);
			const request = store.put(record);

			request.onsuccess = () => resolve();
			request.onerror = () =>
				reject(new Error(`Failed to save: ${request.error?.message}`));
		});
	}

	private async cleanupOldSaves(currentProjectId: string): Promise<void> {
		if (!this.db) return;

		const allSaves = await this.getAllSaves();
		const scopeKey = this.scopeKey;
		const projectSaves = allSaves.filter(
			(s) =>
				s.projectId === currentProjectId && (s.scopeKey ?? null) === scopeKey,
		);

		if (projectSaves.length > this.config.maxSlots) {
			const toDelete = projectSaves
				.sort((a, b) => b.timestamp - a.timestamp)
				.slice(this.config.maxSlots);

			for (const save of toDelete) {
				await this.deleteRecord(save.id);
			}
		}
	}

	private deleteRecord(id: string): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.db) {
				reject(new Error("Database not initialized"));
				return;
			}

			const tx = this.db.transaction(AUTO_SAVE_STORE, "readwrite");
			const store = tx.objectStore(AUTO_SAVE_STORE);
			const request = store.delete(id);

			request.onsuccess = () => resolve();
			request.onerror = () =>
				reject(new Error(`Failed to delete: ${request.error?.message}`));
		});
	}

	private getAllSaves(): Promise<AutoSaveRecord[]> {
		return new Promise((resolve, reject) => {
			if (!this.db) {
				reject(new Error("Database not initialized"));
				return;
			}

			const tx = this.db.transaction(AUTO_SAVE_STORE, "readonly");
			const store = tx.objectStore(AUTO_SAVE_STORE);
			const request = store.getAll();

			request.onsuccess = () => resolve(request.result);
			request.onerror = () =>
				reject(new Error(`Failed to get saves: ${request.error?.message}`));
		});
	}

	async checkForRecovery(projectId?: string): Promise<AutoSaveMetadata[]> {
		if (!this.db) {
			await this.initialize();
		}

		try {
			const allSaves = await this.getAllSaves();

			const saves = allSaves.filter((s) =>
				saveBelongsToRecovery(s, {
					projectId,
					scopeKey: this.scopeKey,
				}),
			);

			const metadata: AutoSaveMetadata[] = saves
				.sort((a, b) => b.timestamp - a.timestamp)
				.map((s) => ({
					id: s.id,
					projectId: s.projectId,
					projectName: s.projectName,
					timestamp: s.timestamp,
					slot: s.slot,
					isRecovery: true,
				}));

			if (metadata.length > 0) {
				this.emit("recoveryAvailable", { saves: metadata });
			}

			return metadata;
		} catch (error) {
			console.error("[AutoSave] Failed to check for recovery:", error);
			return [];
		}
	}

	async recover(saveId: string): Promise<Project | null> {
		if (!this.db) {
			await this.initialize();
		}

		try {
			const record = await this.getRecord(saveId);
			if (!record) {
				console.warn(`[AutoSave] No save found with id: ${saveId}`);
				return null;
			}

			const project = JSON.parse(record.data) as Project;

			this.emit("restored", { project, timestamp: record.timestamp });
			return project;
		} catch (error) {
			console.error("[AutoSave] Recovery failed:", error);
			this.emit("error", { error, message: "Failed to recover project" });
			return null;
		}
	}

	private getRecord(id: string): Promise<AutoSaveRecord | null> {
		return new Promise((resolve, reject) => {
			if (!this.db) {
				reject(new Error("Database not initialized"));
				return;
			}

			const tx = this.db.transaction(AUTO_SAVE_STORE, "readonly");
			const store = tx.objectStore(AUTO_SAVE_STORE);
			const request = store.get(id);

			request.onsuccess = () => resolve(request.result || null);
			request.onerror = () =>
				reject(new Error(`Failed to get record: ${request.error?.message}`));
		});
	}

	async getMostRecentSave(projectId: string): Promise<AutoSaveMetadata | null> {
		const saves = await this.checkForRecovery(projectId);
		return saves.length > 0 ? saves[0] : null;
	}

	async clearProjectSaves(projectId: string): Promise<void> {
		if (!this.db) return;

		const allSaves = await this.getAllSaves();
		const projectSaves = allSaves.filter((s) => s.projectId === projectId);

		for (const save of projectSaves) {
			await this.deleteRecord(save.id);
		}
	}

	async clearAllSaves(): Promise<void> {
		if (!this.db) return;

		return new Promise((resolve, reject) => {
			const tx = this.db!.transaction(AUTO_SAVE_STORE, "readwrite");
			const store = tx.objectStore(AUTO_SAVE_STORE);
			const request = store.clear();

			request.onsuccess = () => {
				resolve();
			};
			request.onerror = () =>
				reject(new Error(`Failed to clear: ${request.error?.message}`));
		});
	}

	private computeHash(project: Project): string {
		const key = JSON.stringify({
			id: project.id,
			modifiedAt: project.modifiedAt,
			trackCount: project.timeline.tracks.length,
			clipCount: project.timeline.tracks.reduce(
				(sum, t) => sum + t.clips.length,
				0,
			),
			mediaCount: project.mediaLibrary.items.length,
		});

		let hash = 0;
		for (let i = 0; i < key.length; i++) {
			const char = key.charCodeAt(i);
			hash = (hash << 5) - hash + char;
			hash = hash & hash;
		}
		return hash.toString(36);
	}

	updateConfig(config: Partial<AutoSaveConfig>): void {
		this.config = { ...this.config, ...config };
	}

	getConfig(): AutoSaveConfig {
		return { ...this.config };
	}

	on(event: AutoSaveEventType, callback: AutoSaveEventCallback): void {
		if (!this.listeners.has(event)) {
			this.listeners.set(event, new Set());
		}
		this.listeners.get(event)!.add(callback);
	}

	off(event: AutoSaveEventType, callback: AutoSaveEventCallback): void {
		this.listeners.get(event)?.delete(callback);
	}

	private emit(event: AutoSaveEventType, data?: unknown): void {
		this.listeners.get(event)?.forEach((callback) => {
			try {
				callback(data);
			} catch (error) {
				console.error("[AutoSave] Event callback error:", error);
			}
		});
	}

	async forceSave(project: Project): Promise<void> {
		this.pendingProject = project;
		this.isDirty = true;
		await this.saveIfDirty();
	}

	destroy(): void {
		this.stop();
		if (this.db) {
			this.db.close();
			this.db = null;
		}
		this.listeners.clear();
	}
}

/**
 * Whether a stored snapshot may be offered as recovery here.
 *
 * A record with no `scopeKey` is a pre-session snapshot and stays visible, so
 * namespacing does not hide a recovery that was already on disk. A record tagged
 * for a different session is hidden unless the caller asked for that project by
 * id — that is the same template, not a different one.
 */
export function saveBelongsToRecovery(
	record: { projectId: string; scopeKey?: string | null },
	opts: { projectId?: string; scopeKey?: string | null },
): boolean {
	const recScope = record.scopeKey ?? null;
	const want = opts.scopeKey?.trim() || null;
	if (opts.projectId && record.projectId !== opts.projectId) {
		return want != null && recScope === want;
	}
	if (recScope == null) return true;
	if (want != null && recScope === want) return true;
	return opts.projectId != null && record.projectId === opts.projectId;
}

/** `session:<id>`, the key autosave uses so realms do not share snapshots. */
export function autoSaveScopeKey(
	sessionId: string | null | undefined,
): string | null {
	const id = sessionId?.trim();
	return id ? `session:${id}` : null;
}

export function setAutoSaveScope(sessionId: string | null | undefined): void {
	autoSaveManager.setScope(autoSaveScopeKey(sessionId));
}

export const autoSaveManager = new AutoSaveManager();

export async function initializeAutoSave(): Promise<void> {
	await autoSaveManager.initialize();
}

export function startAutoSave(getProject: () => Project): void {
	autoSaveManager.start(getProject);
}

export function stopAutoSave(): void {
	autoSaveManager.stop();
}

export function markProjectDirty(): void {
	autoSaveManager.markDirty();
}

export async function checkForRecovery(
	projectId?: string,
): Promise<AutoSaveMetadata[]> {
	return autoSaveManager.checkForRecovery(projectId);
}

export async function recoverProject(saveId: string): Promise<Project | null> {
	return autoSaveManager.recover(saveId);
}
