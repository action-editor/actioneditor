/**
 * People, their folders, HighLevel locations and pipelines, as the tables have
 * them, for the tests of whose file is whose (lib/media/named-files.ts):
 * test/named-files.test.ts and test/file-work-reach.test.ts.
 */

import "./shared-location";
import type { SupabaseClient } from "@supabase/supabase-js";
import { listReachableFileRefs, listReadableTranscriptFileIds, resolveMediaAccess } from "../../lib/media/access";
import { fakeTables } from "./fake-tables";
import { SHARED_GHL_LOCATION_ID } from "./shared-location";

export type Row = Record<string, unknown>;

/** The one asking, the one whose file it is, and two more people. */
export const ANA = "a0000000-0000-4000-8000-00000000000a";
export const BEN = "b0000000-0000-4000-8000-00000000000b";
export const CARA = "c0000000-0000-4000-8000-00000000000c";
export const DAN = "d0000000-0000-4000-8000-00000000000d";
export const HL = "HighLevel";
export const MY = "SharedStorage";
export const FILE = "0f9e8d7c-1111-4222-8333-444455556666";
/** Templates: Ana's, Ben's, and one the site gives everybody. */
export const HER_TEMPLATE = "70000000-0000-4000-8000-00000000000a";
export const HIS_TEMPLATE = "70000000-0000-4000-8000-00000000000b";
export const SITE_TEMPLATE = "70000000-0000-4000-8000-000000000001";
export const addressOf = (fileId: string, location = SHARED_GHL_LOCATION_ID) => `https://assets.cdn.filesafe.space/${location}/media/${fileId}.mp4`;
// Our index of a person's My Files answers here, as on the site: a walk of each folder was just confirmed.
process.env.FILE_INDEX_READ = "1";

/** People, their folders, locations and pipelines, as the tables have them. */
export function world() {
	const tables: Record<string, Row[]> = {
		external_media_transcripts: [],
		source_vision_index: [],
		source_segment_index: [],
		media_files: [],
		media_shares: [],
		provider_file_index: [],
		pipeline_shares: [],
		pipeline_configs: [],
		shotstack_templates: [],
		ghl_locations: [],
		ghl_connections: [],
		ghl_connection_users: [],
		ghl_subaccount_users: [],
		storage_objects: [],
		library_items: [],
		provider_file_walks: [ANA, BEN, CARA, DAN].map((id) => ({ user_id: id, provider: MY, location_id: SHARED_GHL_LOCATION_ID, confirmed_at: new Date().toISOString(), dirty_at: null })),
		users: [ANA, BEN, CARA, DAN].map((id) => ({ id, library_id: `library-of-${id}`, ghl_shared_folder_id: `root-of-${id}`, ghl_shared_folder_copies: null })),
	};
	const indexRow = (userId: string, provider: string, location: string, fileId: string, parent: string | null): Row => ({
		user_id: userId,
		provider,
		location_id: location,
		file_id: fileId,
		type: "file",
		parent_id: parent,
		url: `https://listed.example/${fileId}`,
		seen_at: "2026-12-01T00:00:00Z",
		gone_at: null,
	});
	/** The tables themselves, not a copy: what is written is there for the next one asking. */
	const open = () => {
		const fake = fakeTables();
		fake.tables = tables;
		return fake.client;
	};
	const w = {
		tables,
		/** The database. A read of `down` fails: always, or only the first time. */
		db(down?: string, once = false): SupabaseClient {
			const client = open();
			if (!down) return client;
			const failed = { data: null, error: { message: once ? "" : `${down} is down` } };
			const broken: unknown = new Proxy(() => broken, {
				get: (_t, key) => (key === "then" ? (ok: (v: unknown) => unknown) => Promise.resolve(failed).then(ok) : () => broken),
			});
			let left = once ? 1 : Number.POSITIVE_INFINITY;
			return { from: (table: string) => (table === down && left-- > 0 ? broken : client.from(table)) } as unknown as SupabaseClient;
		},
		/** The same database for code that upserts: what it wrote lands in `written`. */
		writable(written: Row[] = []) {
			const client = open();
			return {
				from: (table: string) => {
					const query = client.from(table);
					query.upsert = async (row: Row | Row[]) => {
						for (const one of Array.isArray(row) ? row : [row]) written.push({ table, ...one });
						return { error: null };
					};
					return query;
				},
			} as unknown as SupabaseClient;
		},
		pipeline(id: string, owner: string, fileIds: string[], o: { with?: string[]; provider?: string; templates?: string[] } = {}) {
			const provider = o.provider ?? MY;
			tables.pipeline_configs.push({
				id,
				user_id: owner,
				generation_settings: {
					selectedFiles: Object.fromEntries(
						fileIds.map((fileId) => [`source:${fileId}`, { fileId, provider, sourceId: provider === MY ? MY : "some-location", name: `${fileId}.mp4`, url: addressOf(fileId) }]),
					),
					...(o.templates ? { bulkGenerate: { templatesByRatio: Object.fromEntries(o.templates.map((t, i) => [`ratio${i}`, t])) } } : {}),
				},
			});
			for (const userId of o.with ?? []) tables.pipeline_shares.push({ pipeline_id: id, user_id: userId, role: "editor" });
			return w;
		},
		template(id: string, owner: string | null, fileId: string) {
			tables.shotstack_templates.push({ id, user_id: owner, is_builtin: owner === null, edit: { timeline: { tracks: [{ clips: [{ asset: { src: addressOf(fileId) } }] }] } } });
			return w;
		},
		transcribed(fileId: string, by: string | null, provider = MY) {
			tables.external_media_transcripts.push({ provider, provider_file_id: fileId, created_by: by, transcript_status: "done" });
			return w;
		},
		/** The person's My Files item that is the file: a link they keep, a copy in their own folder. */
		item(owner: string, id: string, source = "url") {
			tables.library_items.push({ id, library_id: `library-of-${owner}`, user_id: owner, source, source_id: null, url: `https://kept.example/${id}` });
			return w;
		},
		/** Our listing of the person's own My Files folder has it. */
		inMyFiles(owner: string, fileId: string) {
			tables.provider_file_index.push(indexRow(owner, MY, SHARED_GHL_LOCATION_ID, fileId, `root-of-${owner}`));
			return w;
		},
		/** A HighLevel location with a connection of its own, the people on it, and the account its workflows run as. */
		location(id: string, people: string[], account: string | null = null) {
			tables.ghl_connections.push({ id: `connection-${id}`, company_id: `loc:${id}`, user_id: null, user_type: "Location", access_token: "at" });
			tables.ghl_locations.push({ id: `row-${id}`, location_id: id, user_id: account, connection_id: `connection-${id}`, created_at: "2026-01-01T00:00:00Z" });
			for (const userId of people) tables.ghl_connection_users.push({ id: `${userId}-${id}`, connection_id: `connection-${id}`, user_id: userId });
			return w;
		},
		/** An agency's connection with these locations, the people who were signed in at each, and the agency's own. */
		agency(locations: Record<string, string[]>, own: string[] = []) {
			tables.ghl_connections.push({ id: "connection-agency", company_id: "agency", user_id: null, user_type: "Company", access_token: "at" });
			for (const userId of new Set([...Object.values(locations).flat(), ...own])) tables.ghl_connection_users.push({ id: `${userId}-agency`, connection_id: "connection-agency", user_id: userId });
			for (const [id, people] of Object.entries({ ...locations, "": own })) {
				if (id) tables.ghl_locations.push({ id: `row-${id}`, location_id: id, user_id: null, connection_id: "connection-agency", created_at: "2026-01-01T00:00:00Z" });
				for (const userId of people) tables.ghl_subaccount_users.push({ id: `${userId}@${id}`, company_id: id ? "" : "agency", location_id: id, user_id: userId, created_at: "2026-01-02T00:00:00Z" });
			}
			return w;
		},
		inLocation(location: string, fileId: string) {
			tables.provider_file_index.push(indexRow("location", HL, location, fileId, null));
			return w;
		},
	};
	return w;
}

/** What `who` gets of a file, asked the ways the app asks. */
export async function opened(w: ReturnType<typeof world>, who: string, provider = MY, sourceId?: string, fileId = FILE) {
	const db = w.db();
	return {
		words: (await listReadableTranscriptFileIds(db, who, provider, [fileId], sourceId)).has(fileId),
		file: (await resolveMediaAccess(db, who, { provider, sourceId: sourceId ?? "", fileId })) !== null,
		listed: (await listReachableFileRefs(db, who)).has(fileId),
	};
}
export const NOTHING = { words: false, file: false, listed: false };
