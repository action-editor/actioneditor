/**
 * PLUGGABLE SEAM: on-device AI providers (index: docs/PLUGGABLE-SEAMS.md)
 *
 * A small registry of interchangeable providers for one job (segmentation,
 * face detection, object detection). The built-in chain (MediaPipe, then a
 * heuristic) is registered like any other entry, at priorities that keep its
 * order, so a plugin can add a model without the factory knowing about it.
 *
 * Selection: the preferred entry when it is available, otherwise the
 * available entry with the highest priority (ties go to whichever registered
 * first). An entry that throws while it is asked whether it is available,
 * created or initialized is skipped and logged once; the next one is tried.
 *
 * Pure: no DOM at module scope, so it runs under `tsx` on Node.
 *
 * What plugs in: a provider for one of three jobs. Each job has its own
 * registry, made here, and its own register function:
 *   segmentation      segmentation-provider.ts     registerSegmentationProvider
 *   face detection    face-detector-provider.ts    registerFaceDetectorProvider
 *   object detection  object-detector-provider.ts  registerObjectDetectorProvider
 * Today only built-in code adds one: nothing outside test/ calls those three
 * functions, and plugin.json has no entry for them.
 *
 * To add one: implement the job's provider interface and call the job's
 * register function with an id, a label, a priority, `isAvailable()` and
 * `create()`. A built-in also gets a line in the job's priority table
 * (SEGMENTATION_PRIORITY, FACE_DETECTOR_PRIORITY, OBJECT_DETECTOR_PRIORITY),
 * which is where its place in the chain is written down.
 * `register` checks a non-empty id, a finite priority and the two functions.
 * `owner/name` for an id that is not built in is a convention here; nothing
 * enforces it.
 *
 * Keep in step: nothing else lists providers. Each job file's factory calls
 * `select()`.
 *
 * Do not: write "try MediaPipe, then X" in a factory or a caller. The chain
 * is the priorities; another fallback is another entry.
 *
 * Not pluggable yet:
 *   - a new job needs its own file and its own registry;
 *   - nothing in the editor calls the `setPreferred...Provider` functions:
 *     the order is the priorities.
 *
 * Tests: test/provider-registries.test.ts.
 */

export interface ProviderRegistration<T> {
	/** Unique. Built-ins use a bare word ("mediapipe"); anything else should be `owner/name`. */
	readonly id: string;
	/** A name a person can read in a settings list. */
	readonly label: string;
	/** Higher is tried first. The built-ins say where they sit in each provider file. */
	readonly priority: number;
	/** Cheap check that this can run here (an API exists, a GPU is present). May throw: that counts as no. */
	isAvailable(): Promise<boolean> | boolean;
	/** A fresh, not yet initialized provider. The factory calls its `initialize()`. */
	create(): T | Promise<T>;
}

export interface ProviderSelection<T> {
	readonly id: string;
	readonly provider: T;
}

export interface ProviderRegistry<T> {
	/** Add an entry. The same object twice is a no-op; a different object under a taken id is refused. */
	register(entry: ProviderRegistration<T>): void;
	unregister(id: string): boolean;
	/** Every entry in the order the factory tries them when nothing is preferred. */
	list(): ProviderRegistration<T>[];
	get(id: string): ProviderRegistration<T> | undefined;
	/** Try this id first. `null` goes back to priority order. An unknown id is kept and ignored until it registers. */
	setPreferred(id: string | null): void;
	getPreferred(): string | null;
	/** The order the factory tries entries in: the preferred one, then by priority. */
	candidates(): ProviderRegistration<T>[];
	/** The first candidate that is available, creates and initializes. Throws when none does. */
	select(initialize: (provider: T) => Promise<void> | void): Promise<ProviderSelection<T>>;
	/** Called after an entry is added or removed or the preference changes. Returns the unsubscribe. */
	onChanged(fn: () => void): () => void;
}

export function createProviderRegistry<T>(tag: string): ProviderRegistry<T> {
	const entries = new Map<string, { entry: ProviderRegistration<T>; order: number }>();
	const listeners = new Set<() => void>();
	/** `id|stage` already reported, so a provider that fails every frame says so once. */
	const logged = new Set<string>();
	let preferred: string | null = null;
	let counter = 0;

	const changed = () => {
		for (const fn of listeners) {
			try {
				fn();
			} catch {
				// A listener's own failure is not the registry's.
			}
		}
	};

	const skip = (id: string, stage: "isAvailable" | "create", err: unknown) => {
		const key = `${id}|${stage}`;
		if (logged.has(key)) return;
		logged.add(key);
		console.warn(`[${tag}] provider "${id}" failed in ${stage}; trying the next one:`, err);
	};

	const list = () =>
		[...entries.values()]
			.sort((a, b) => b.entry.priority - a.entry.priority || a.order - b.order)
			.map((e) => e.entry);

	const candidates = () => {
		const ordered = list();
		const first = preferred ? entries.get(preferred)?.entry : undefined;
		return first ? [first, ...ordered.filter((e) => e !== first)] : ordered;
	};

	return {
		register(entry) {
			if (typeof entry?.id !== "string" || !entry.id.trim()) throw new Error(`[${tag}] a provider needs an id.`);
			if (!Number.isFinite(entry.priority)) throw new Error(`[${tag}] provider "${entry.id}" needs a numeric priority.`);
			if (typeof entry.isAvailable !== "function" || typeof entry.create !== "function")
				throw new Error(`[${tag}] provider "${entry.id}" needs isAvailable() and create().`);
			const existing = entries.get(entry.id);
			if (existing?.entry === entry) return;
			if (existing) throw new Error(`[${tag}] provider "${entry.id}" is already registered.`);
			entries.set(entry.id, { entry, order: counter++ });
			changed();
		},
		unregister(id) {
			const gone = entries.delete(id);
			if (gone) {
				for (const key of [...logged]) if (key.startsWith(`${id}|`)) logged.delete(key);
				changed();
			}
			return gone;
		},
		list,
		get: (id) => entries.get(id)?.entry,
		setPreferred(id) {
			const next = id || null;
			if (next === preferred) return;
			preferred = next;
			changed();
		},
		getPreferred: () => preferred,
		candidates,
		async select(initialize) {
			let lastError: unknown;
			for (const entry of candidates()) {
				try {
					if (!(await entry.isAvailable())) continue;
				} catch (err) {
					lastError = err;
					skip(entry.id, "isAvailable", err);
					continue;
				}
				try {
					const provider = await entry.create();
					await initialize(provider);
					return { id: entry.id, provider };
				} catch (err) {
					lastError = err;
					skip(entry.id, "create", err);
				}
			}
			throw lastError instanceof Error ? lastError : new Error(`[${tag}] no provider is available.`);
		},
		onChanged(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
	};
}
