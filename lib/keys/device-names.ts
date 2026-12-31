/**
 * Several keys of one kind in this browser, each with a name: ./named.ts for the vault.
 *
 * The key itself is a vault record: `<base>` for the first ("service-key:apify"), `<base>#<connection>`
 * for each added beside it. What it is called and which one is in use are not secret and are in
 * localStorage. When that is cleared, the keys are still listed, and the first is the one in use.
 *
 * Browser only.
 */
import { NamedKeyError, nameFor, nameOfAdded, type SaveAs } from "./key-names";

export const DEVICE_NAMES_STORAGE = "ec.deviceKeyNames";

export interface DeviceKey {
	/** The vault record. */
	id: string;
	connection: string;
	label: string;
	name: string | null;
	inUse: boolean;
}

/** `inUse` null: the person removed the one in use and has not chosen another. */
type Kept = { inUse: string | null; names: Record<string, string> };

let memory: Record<string, Kept> = {};

function storage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

function readAll(): Record<string, Kept> {
	const store = storage();
	if (!store) return memory;
	try {
		const raw = JSON.parse(store.getItem(DEVICE_NAMES_STORAGE) ?? "{}") as Record<string, Partial<Kept> | null>;
		const out: Record<string, Kept> = {};
		for (const [base, k] of Object.entries(raw ?? {})) {
			if (!k || typeof k !== "object") continue;
			const names = Object.fromEntries(Object.entries(k.names ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
			out[base] = { inUse: typeof k.inUse === "string" ? k.inUse : null, names };
		}
		return out;
	} catch {
		return {};
	}
}

function write(base: string, kept: Kept | null): void {
	const all = { ...readAll() };
	if (kept) all[base] = kept;
	else delete all[base];
	memory = all;
	try {
		storage()?.setItem(DEVICE_NAMES_STORAGE, JSON.stringify(all));
	} catch {
		/* storage is full or closed: the choice lasts for this page */
	}
}

export const deviceKeyId = (base: string, connection: string) => (connection ? `${base}#${connection}` : base);

/** The keys of one kind among the vault's records, the first one first. */
export function deviceKeysAt(base: string, records: ReadonlyArray<{ id: string; label: string }>): DeviceKey[] {
	const kept = readAll()[base];
	const keys = records
		.filter((r) => r.id === base || r.id.startsWith(`${base}#`))
		.map((r) => ({ id: r.id, label: r.label, connection: r.id.slice(base.length + 1) }))
		.sort((a, b) => (a.connection < b.connection ? -1 : 1));
	const used = kept ? kept.inUse : (keys[0]?.connection ?? null);
	return keys.map((k) => ({ ...k, name: kept?.names[k.connection] ?? null, inUse: k.connection === used }));
}

/** Where a key being saved goes; `done` once the vault has it. Throws a NamedKeyError the person can act on. */
export function placeDeviceKey(base: string, keys: readonly DeviceKey[], as: SaveAs = {}): { id: string; connection: string; done(): void } {
	const adding = as.connection === undefined && as.name !== undefined;
	const there = adding ? undefined : keys.find((k) => (as.connection === undefined ? k.inUse : k.connection === as.connection));
	if (as.connection !== undefined && !there) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	if (there) return { id: there.id, connection: there.connection, done: () => {} };
	const name = nameOfAdded(keys, as.name);
	const connection = keys.length ? crypto.randomUUID().replace(/-/g, "").slice(0, 10) : "";
	const before = keys.find((k) => k.inUse)?.connection ?? null;
	const inUse = before === null || as.use !== false ? connection : before;
	const names = Object.fromEntries(keys.flatMap((k) => (k.name ? [[k.connection, k.name]] : [])));
	return { id: deviceKeyId(base, connection), connection, done: () => write(base, { inUse, names: name ? { ...names, [connection]: name } : names }) };
}

function change(base: string, keys: readonly DeviceKey[], patch: Partial<Kept>): void {
	const names = Object.fromEntries(keys.flatMap((k) => (k.name ? [[k.connection, k.name]] : [])));
	write(base, { inUse: keys.find((k) => k.inUse)?.connection ?? null, names, ...patch });
}

const find = (keys: readonly DeviceKey[], connection: string): DeviceKey => {
	const key = keys.find((k) => k.connection === connection);
	if (!key) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	return key;
};

export function chooseDeviceKeyAt(base: string, keys: readonly DeviceKey[], connection: string): void {
	change(base, keys, { inUse: find(keys, connection).connection });
}

export function renameDeviceKeyAt(base: string, keys: readonly DeviceKey[], connection: string, raw: string): void {
	find(keys, connection);
	const name = nameFor(keys, raw, connection);
	change(base, keys, { names: { ...Object.fromEntries(keys.flatMap((k) => (k.name ? [[k.connection, k.name]] : []))), [connection]: name } });
}

/** After its vault record is gone. The others stay out of use until one is chosen. */
export function forgetDeviceKeyAt(base: string, keys: readonly DeviceKey[], connection: string): void {
	const left = keys.filter((k) => k.connection !== connection);
	if (left.length) change(base, left, {});
	else write(base, null);
}
