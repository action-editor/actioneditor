/**
 * Where the Research panel keeps Following and Saved: the account (the
 * /api/following and /api/inspiration/libraries routes) or this browser
 * (IndexedDB, services/local-research.ts) for someone with no account. Both
 * answer with the same row shapes, so the panel draws them the same way.
 *
 * A method that fails throws an Error whose message is the reason to show; an
 * empty message means "use the panel's own wording".
 */

import {
	newLocalList,
	newLocalPerson,
	withAccountAdded,
	withAccountRemoved,
	withItemNote,
	withItemRemoved,
	withPurpose,
	withPersonAdded,
	withProfileAdded,
	withVideoAdded,
	type LocalFollowingRow,
	type LocalListRow,
	type Made,
} from "@/lib/inspiration/local-research";
import {
	deleteLocalFollowing,
	listLocalFollowing,
	listLocalLists,
	readLocalFollowing,
	readLocalList,
	saveLocalFollowing,
	saveLocalList,
} from "../services/local-research";

export type ResearchListRow = {
	id: string;
	name: string;
	role: "owner" | "editor" | "viewer";
	shared: boolean;
};

export type ResearchListItem = {
	id: string;
	kind: "video" | "account";
	canonical_url: string | null;
	embed_id: string | null;
	platform: string | null;
	handle: string | null;
	thumbnail_url: string | null;
	notes: string | null;
	following_id?: string | null;
};

export type ResearchPersonAccount = {
	id: string;
	handle: string | null;
	url: string | null;
	platform_id: string;
	platform?: { id: string; name: string; slug: string } | null;
};

export type ResearchPerson = {
	id: string;
	name: string;
	accounts: ResearchPersonAccount[];
};

export type OpenedList = {
	name: string;
	/** What the list is for; "" when nothing is written. */
	purpose: string;
	role: "owner" | "editor" | "viewer";
	items: ResearchListItem[];
};

export interface ResearchStore {
	/** True when everything stays in this browser: no sharing, no Clip Ideas pin. */
	readonly onDevice: boolean;
	listFollowing(): Promise<ResearchPerson[]>;
	addPerson(input: { name?: string; handleOrUrl?: string }): Promise<void>;
	addProfileToPerson(personId: string, handleOrUrl: string): Promise<void>;
	removeProfile(personId: string, accountId: string): Promise<void>;
	removePerson(personId: string): Promise<void>;
	listLists(): Promise<ResearchListRow[]>;
	/** Makes a list and answers with its id. */
	createList(name: string): Promise<string>;
	openList(listId: string): Promise<OpenedList>;
	addVideo(listId: string, url: string): Promise<void>;
	addProfile(listId: string, handleOrUrl: string): Promise<void>;
	addPersonToList(listId: string, person: ResearchPerson): Promise<void>;
	removeItem(listId: string, itemId: string): Promise<void>;
	/** What the list is for (steers Clip Ideas with the videos' notes). */
	setPurpose(listId: string, purpose: string): Promise<void>;
	/** A saved video's "what I like about it". */
	setItemNote(listId: string, itemId: string, note: string): Promise<void>;
}

async function call<T = Record<string, unknown>>(url: string, init?: RequestInit & { json?: unknown }): Promise<T> {
	const { json: body, ...rest } = init ?? {};
	const res = await fetch(url, {
		credentials: "include",
		...rest,
		...(body === undefined
			? {}
			: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(json.error ?? "");
	return json;
}

/** The signed-in person's Following and lists, on our servers. */
export const accountResearchStore: ResearchStore = {
	onDevice: false,
	async listFollowing() {
		const json = await call<{ following?: ResearchPerson[] }>("/api/following");
		return json.following ?? [];
	},
	async addPerson(input) {
		await call("/api/following", { method: "POST", json: input });
	},
	async addProfileToPerson(personId, handleOrUrl) {
		await call(`/api/following/${personId}`, { method: "PATCH", json: { handleOrUrl } });
	},
	async removeProfile(personId, accountId) {
		await call(`/api/following/${personId}`, { method: "PATCH", json: { removeAccountId: accountId } });
	},
	async removePerson(personId) {
		await call(`/api/following/${personId}`, { method: "DELETE" });
	},
	async listLists() {
		const json = await call<{ libraries?: ResearchListRow[] }>("/api/inspiration/libraries");
		return json.libraries ?? [];
	},
	async createList(name) {
		const json = await call<{ library: { id: string } }>("/api/inspiration/libraries", {
			method: "POST",
			json: { name },
		});
		return json.library.id;
	},
	async openList(listId) {
		const json = await call<{
			items?: ResearchListItem[];
			role?: OpenedList["role"];
			library?: { name?: string; purpose?: string | null };
		}>(`/api/inspiration/libraries/${listId}`);
		return {
			name: json.library?.name ?? "",
			purpose: json.library?.purpose ?? "",
			role: json.role ?? "viewer",
			items: json.items ?? [],
		};
	},
	async addVideo(listId, url) {
		await call(`/api/inspiration/libraries/${listId}/items`, { method: "POST", json: { kind: "video", url } });
	},
	async addProfile(listId, handleOrUrl) {
		await call(`/api/inspiration/libraries/${listId}/items`, {
			method: "POST",
			json: { kind: "account", handleOrUrl },
		});
	},
	async addPersonToList(listId, person) {
		await call(`/api/inspiration/libraries/${listId}/items`, {
			method: "POST",
			json: {
				kind: "following",
				followingId: person.id,
				displayName: person.name,
				accounts: person.accounts.map((a) => ({
					handle: a.handle,
					url: a.url,
					platform: a.platform?.slug ?? null,
				})),
			},
		});
	},
	async removeItem(listId, itemId) {
		await call(`/api/inspiration/libraries/${listId}/items?itemId=${encodeURIComponent(itemId)}`, {
			method: "DELETE",
		});
	},
	async setPurpose(listId, purpose) {
		await call(`/api/inspiration/libraries/${listId}`, { method: "PATCH", json: { purpose } });
	},
	async setItemNote(listId, itemId, note) {
		await call(`/api/inspiration/libraries/${listId}/items`, { method: "PATCH", json: { itemId, notes: note } });
	},
};

function unwrap<T>(made: Made<T>): T {
	if (!made.ok) throw new Error(made.error);
	return made.row;
}

async function person(id: string): Promise<LocalFollowingRow> {
	const row = await readLocalFollowing(id);
	if (!row) throw new Error("Not found");
	return row;
}

async function list(id: string): Promise<LocalListRow> {
	const row = await readLocalList(id);
	if (!row) throw new Error("Not found");
	return row;
}

/** Following and lists kept in this browser. Nothing is sent anywhere. */
export const deviceResearchStore: ResearchStore = {
	onDevice: true,
	async listFollowing() {
		return listLocalFollowing();
	},
	async addPerson(input) {
		unwrap(await saveLocalFollowing(unwrap(newLocalPerson(input))));
	},
	async addProfileToPerson(personId, handleOrUrl) {
		unwrap(await saveLocalFollowing(unwrap(withAccountAdded(await person(personId), handleOrUrl))));
	},
	async removeProfile(personId, accountId) {
		unwrap(await saveLocalFollowing(withAccountRemoved(await person(personId), accountId)));
	},
	async removePerson(personId) {
		await deleteLocalFollowing(personId);
	},
	async listLists() {
		const rows = await listLocalLists();
		return rows.map((l) => ({ id: l.id, name: l.name, role: "owner" as const, shared: false }));
	},
	async createList(name) {
		return unwrap(await saveLocalList(newLocalList(name))).id;
	},
	async openList(listId) {
		const row = await list(listId);
		return { name: row.name, purpose: row.purpose ?? "", role: "owner", items: row.items };
	},
	async addVideo(listId, url) {
		unwrap(await saveLocalList(unwrap(withVideoAdded(await list(listId), url))));
	},
	async addProfile(listId, handleOrUrl) {
		unwrap(await saveLocalList(unwrap(withProfileAdded(await list(listId), handleOrUrl))));
	},
	async addPersonToList(listId, p) {
		const stored = await readLocalFollowing(p.id);
		const row: LocalFollowingRow = stored ?? {
			id: p.id,
			name: p.name,
			accounts: p.accounts.map((a) => ({ ...a, platform: a.platform ?? null })),
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		unwrap(await saveLocalList(unwrap(withPersonAdded(await list(listId), row))));
	},
	async removeItem(listId, itemId) {
		unwrap(await saveLocalList(withItemRemoved(await list(listId), itemId)));
	},
	async setPurpose(listId, purpose) {
		unwrap(await saveLocalList(withPurpose(await list(listId), purpose)));
	},
	async setItemNote(listId, itemId, note) {
		unwrap(await saveLocalList(withItemNote(await list(listId), itemId, note)));
	},
};
