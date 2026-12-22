/**
 * The storage registry (lib/storage/registry.ts): one definition per storage
 * plugin, listed once, and what core reads from it.
 *
 * - The lists core kept by hand before the registry (readers, writers,
 *   account connections) come out of it with the same contents and order.
 * - Which credential reads each provider's pasted link, and what a link
 *   parses to, are what they were.
 * - A provider added to a copy of the registry reaches the lists, the link
 *   rules and what Settings is sent, with no other edit.
 *
 * Run: pnpm exec tsx --test test/storage-registry.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { shareAccessFor } from "../lib/share/links";
import { allStorageConnects, storageConnect, storageConnectOptions } from "../lib/storage/connections";
import { allStorageWriters, storageWriter, writableProviders } from "../lib/storage/output-destination";
import {
	ALL_STORAGE_PROVIDERS,
	parseShareLink,
	SHARE_PROVIDER_LABEL,
	type ShareLink,
	storageProviderNames,
	storageProviders,
} from "../lib/storage/providers";
import { defineStorageProvider, type StorageProviderDefinition } from "../lib/storage/providers/definition";
import { createStorageRegistry, storageRegistry } from "../lib/storage/registry";

const ENV_KEYS = [
	"STORAGE_PROVIDERS",
	"PUBLIC_STORAGE_PROVIDERS",
	"GOOGLE_DRIVE_API_KEY",
	"GOOGLE_DRIVE_API_REFERER",
	"GOOGLE_DRIVE_CLIENT_ID",
	"GOOGLE_DRIVE_CLIENT_SECRET",
	"GOOGLE_SIGN_IN_CLIENT_ID",
	"GOOGLE_SIGN_IN_CLIENT_SECRET",
	"DROPBOX_APP_KEY",
	"DROPBOX_APP_SECRET",
	"S3_CONNECT_ACCESS_KEY_ID",
	"S3_CONNECT_SECRET_ACCESS_KEY",
];

/** Runs with exactly these settings, then puts the environment back. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
	const before = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	Object.assign(process.env, env);
	try {
		return await fn();
	} finally {
		for (const k of ENV_KEYS) {
			if (before[k] === undefined) delete process.env[k];
			else process.env[k] = before[k];
		}
	}
}

/** A database where the person has no storage connections. */
const noConnections = {
	from: () => {
		const q: Record<string, unknown> = {};
		for (const m of ["select", "eq", "order"]) q[m] = () => q;
		q.limit = async () => ({ data: [] });
		return q;
	},
} as never;

// ── The lists as they were before the registry ──────────────────────────────

test("the readers, writers and connects are the lists core had, in their order", async () => {
	await withEnv({}, async () => {
		// lib/storage/providers/index.ts: [googleDriveStorage, dropboxStorage, s3Storage, huggingFaceStorage]
		assert.deepEqual(
			ALL_STORAGE_PROVIDERS.map((p) => [p.id, p.provider, p.label]),
			[
				["google-drive", "google_drive", "Google Drive"],
				["dropbox", "dropbox", "Dropbox"],
				["s3", "s3", "S3"],
				["huggingface", "huggingface", "Hugging Face"],
			],
		);
		// The registry's readers are the browser list's, the very same objects.
		assert.equal(storageRegistry.readers().length, ALL_STORAGE_PROVIDERS.length, "a plugin with a reader is in both lists");
		for (const [i, r] of storageRegistry.readers().entries()) assert.equal(r, ALL_STORAGE_PROVIDERS[i], `reader ${i} (${r.id})`);

		// lib/storage/output-destination.ts: [s3Writer, dropboxWriter, googleDriveWriter, huggingFaceWriter]
		assert.deepEqual(allStorageWriters().map((w) => w.provider), ["s3", "dropbox", "google_drive", "huggingface"]);
		assert.deepEqual(writableProviders(), ["s3", "dropbox", "google_drive", "huggingface"]);
		assert.deepEqual(
			writableProviders().map((p) => storageWriter(p)?.locationFields ?? null),
			[null, ["folder"], ["folder"], ["bucket", "folder"]],
		);

		// lib/storage/connections.ts: [dropboxConnect, googleDriveConnect, s3Connect, huggingFaceConnect]
		assert.deepEqual(allStorageConnects().map((c) => c.provider), ["dropbox", "google_drive", "s3", "huggingface"]);

		assert.equal(storageProviderNames(), "Google Drive, Dropbox, S3 or Hugging Face");
		assert.deepEqual({ ...SHARE_PROVIDER_LABEL }, { google_drive: "Google Drive", dropbox: "Dropbox", s3: "S3", huggingface: "Hugging Face" });
	});
});

test("each definition agrees with its own parts", () => {
	const ids = new Set<string>();
	for (const d of storageRegistry.all()) {
		assert.match(d.provider, /^[a-z][a-z0-9_]{1,31}$/, `${d.id}: the stored value's shape (the database checks the same)`);
		assert.ok(!ids.has(d.id) && !ids.has(d.provider), `${d.id} is listed once`);
		ids.add(d.id).add(d.provider);
		if (d.reader) assert.deepEqual([d.reader.id, d.reader.provider, d.reader.label], [d.id, d.provider, d.label], `${d.id}: reader`);
		if (d.writer) assert.equal(d.writer.provider, d.provider, `${d.id}: writer`);
		if (d.connect) assert.equal(d.connect.provider, d.provider, `${d.id}: connect`);
		if (d.share?.access === "app") assert.ok(d.share.appCredentials, `${d.id}: an app-read provider says its credential`);
	}
});

test("Settings is sent the same providers and methods, with each one's forms", async () => {
	await withEnv({}, async () => {
		const options = await storageConnectOptions("u1");
		assert.deepEqual(
			options.map(({ id, provider, label, methods }) => ({ id, provider, label, methods })),
			[
				{ id: "dropbox", provider: "dropbox", label: "Dropbox", methods: [{ id: "oauth", available: false, startPath: "/api/dropbox/auth/start" }] },
				{
					id: "google-drive",
					provider: "google_drive",
					label: "Google Drive",
					methods: [{ id: "oauth", available: false, startPath: "/api/google-drive/auth/start" }],
				},
				{
					id: "s3",
					provider: "s3",
					label: "S3",
					methods: [
						{ id: "keys", available: true },
						{ id: "role", available: false },
					],
				},
				{
					id: "huggingface",
					provider: "huggingface",
					label: "Hugging Face",
					// Signing in needs the site's Hugging Face app, which this test has not set; typed keys always work.
					methods: [
						{ id: "oauth", available: false, startPath: "/api/huggingface/auth/start" },
						{ id: "keys", available: true },
					],
				},
			],
		);
		const ui = Object.fromEntries(options.map((o) => [o.provider, o.ui]));
		// What components/storage-connections.tsx showed by provider id before.
		assert.deepEqual(ui.s3.fields?.map((f) => f.name), ["accessKeyId", "secretAccessKey"]);
		assert.deepEqual([ui.s3.help, ui.s3.connectLabel], [{ key: "keysHint" }, { key: "connectKeys" }]);
		assert.deepEqual(ui.s3.destination, { help: { input: { key: "inS3Hint" }, output: { key: "destS3Hint" } } });
		assert.deepEqual(ui.huggingface.fields?.map((f) => f.name), ["namespace", "accessKeyId", "secretAccessKey"]);
		assert.deepEqual(ui.huggingface.fields?.[0], {
			name: "namespace",
			label: { key: "hfNamespace" },
			placeholder: { key: "hfNamespacePlaceholder" },
			keep: true,
		});
		assert.deepEqual([ui.huggingface.help, ui.huggingface.connectLabel], [{ key: "hfKeysHint" }, { key: "hfConnect" }]);
		assert.deepEqual(ui.huggingface.destination, { bucketPlaceholder: { key: "hfBucketPlaceholder" }, bucketOptional: true, help: { key: "hfDestHint" } });
		// Sign-in providers: no typed keys, the default folder hint.
		assert.equal(ui.dropbox.fields ?? ui.dropbox.destination ?? ui.google_drive.fields ?? ui.google_drive.destination, undefined);
		const caps = Object.fromEntries(options.map((o) => [o.provider, o.capabilities]));
		assert.equal(caps.google_drive.connectionReadsLinks, false, "a Drive connection (drive.file) cannot read a pasted private link");
		assert.deepEqual([caps.dropbox.myFilesFolders, caps.google_drive.myFilesFolders, caps.s3.myFilesFolders], ["path", "id", "prefix"]);
	});
});

test("STORAGE_PROVIDERS narrows every list alike", async () => {
	await withEnv({ STORAGE_PROVIDERS: "s3, Google-Drive" }, async () => {
		assert.deepEqual(storageProviders().map((p) => p.id), ["google-drive", "s3"]);
		assert.deepEqual(storageRegistry.present().map((d) => d.id), ["google-drive", "s3"]);
		assert.deepEqual(writableProviders(), ["s3", "google_drive"]);
		assert.equal(storageConnect("dropbox"), null);
		assert.equal(storageWriter("huggingface"), null);
		assert.deepEqual((await storageConnectOptions("u1")).map((o) => o.id), ["google-drive", "s3"]);
	});
	await withEnv({ STORAGE_PROVIDERS: "none" }, () => {
		assert.deepEqual(storageProviders(), []);
		assert.deepEqual(storageRegistry.present(), []);
		assert.deepEqual(writableProviders(), []);
	});
});

// ── Pasted links ─────────────────────────────────────────────────────────────

const LINKS: Array<[string, ShareLink | null]> = [
	[
		"https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz012345?usp=sharing",
		{
			provider: "google_drive",
			url: "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz012345?usp=sharing",
			kind: "folder",
			id: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
			resourceKey: null,
		},
	],
	[
		"https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?resourcekey=0-abc",
		{
			provider: "google_drive",
			url: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?resourcekey=0-abc",
			kind: "file",
			id: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
			resourceKey: "0-abc",
		},
	],
	["https://www.dropbox.com/scl/fo/abc123/h?rlkey=xyz&dl=0", { provider: "dropbox", url: "https://www.dropbox.com/scl/fo/abc123/h?rlkey=xyz" }],
	[
		"https://my-bucket.s3.us-west-2.amazonaws.com/videos/",
		{ provider: "s3", url: "https://my-bucket.s3.us-west-2.amazonaws.com/videos/", bucket: "my-bucket", prefix: "videos/", region: "us-west-2" },
	],
	["s3://my-bucket/clips/a.mp4", { provider: "s3", url: "s3://my-bucket/clips/a.mp4", bucket: "my-bucket", prefix: "clips/a.mp4", region: null }],
	[
		"https://huggingface.co/datasets/acme/clips/tree/main/video",
		{
			provider: "huggingface",
			url: "https://huggingface.co/datasets/acme/clips/tree/main/video",
			kind: "dataset",
			namespace: "acme",
			name: "clips",
			revision: "main",
			path: "video/",
		},
	],
	[
		"https://huggingface.co/buckets/acme/media",
		{ provider: "huggingface", url: "https://huggingface.co/buckets/acme/media", kind: "bucket", namespace: "acme", name: "media", revision: null, path: "" },
	],
	["https://example.com/x", null],
];

test("a pasted link parses to what it did", async () => {
	await withEnv({}, () => {
		for (const [url, parsed] of LINKS) assert.deepEqual(parseShareLink(url), parsed, url);
	});
});

test("which credential reads each provider's link is what it was", async () => {
	const link = (provider: string) => LINKS.find(([, l]) => l?.provider === provider)?.[1] as ShareLink;
	const asks = [{}, { connectionId: "c1" }, { useConnection: true, password: "pw" }];

	await withEnv({ GOOGLE_DRIVE_API_KEY: "k1" }, async () => {
		// Google Drive: this install's key, never the person's connection.
		for (const opts of asks) {
			assert.deepEqual(await shareAccessFor(noConnections, "u1", link("google_drive"), opts), {
				creds: { password: opts.password ?? null, googleDrive: { apiKey: "k1", referer: null } },
				reader: "app",
				connectionId: null,
			});
		}
		// S3 and Hugging Face: nothing for a public link; a connection only when asked, and they have none.
		for (const provider of ["s3", "huggingface"]) {
			for (const opts of asks) {
				assert.deepEqual(await shareAccessFor(noConnections, "u1", link(provider), opts), {
					creds: { password: opts.password ?? null },
					reader: "app",
					connectionId: null,
				});
			}
		}
		// Dropbox: only the person's connection; with no sign-in set up here, said so.
		for (const opts of asks) {
			await assert.rejects(shareAccessFor(noConnections, "u1", link("dropbox"), opts), {
				code: "not_configured",
				status: 501,
				message: "Dropbox sign-in is not set up on this site, so Dropbox links cannot be read. Download the files and upload them.",
			});
		}
	});
	// No key: the Drive credential is null and the plugin reads Google's own pages.
	await withEnv({}, async () => {
		assert.deepEqual(await shareAccessFor(noConnections, "u1", link("google_drive")), {
			creds: { password: null, googleDrive: null },
			reader: "app",
			connectionId: null,
		});
	});
	await withEnv({ DROPBOX_APP_KEY: "a", DROPBOX_APP_SECRET: "b" }, async () => {
		await assert.rejects(shareAccessFor(noConnections, "u1", link("dropbox")), {
			code: "needs_connection",
			status: 403,
			message: "Reading Dropbox links needs your Dropbox account. Connect Dropbox in Settings.",
		});
	});
	// A saved link whose plugin is switched off keeps its provider's rule.
	await withEnv({ STORAGE_PROVIDERS: "s3", GOOGLE_DRIVE_API_KEY: "k1" }, async () => {
		await assert.rejects(shareAccessFor(noConnections, "u1", link("dropbox")), { code: "not_configured" });
		assert.equal((await shareAccessFor(noConnections, "u1", link("google_drive"), { connectionId: "c" })).reader, "app");
	});
});

// ── A new provider ───────────────────────────────────────────────────────────

test("a provider added to a copy of the registry needs no other edit", async () => {
	const fakeLink = (url: string) => ({ provider: "fake_box", url }) as unknown as ShareLink;
	const fake = defineStorageProvider({
		id: "fake-box",
		provider: "fake_box" as never,
		label: "Fake Box",
		reader: {
			id: "fake-box",
			provider: "fake_box" as never,
			label: "Fake Box",
			parseLink: (url) => (url.startsWith("https://fakebox.example/") ? fakeLink(url) : null),
			levels: () => ({ noApp: false, api: false, account: true }),
			reader: (link) => ({
				link,
				root: async () => ({ provider: "fake_box" as never, id: "", type: "folder", name: "", title: "Fake" }),
				list: async () => [],
				read: async () => ({ url: link.url, portable: true }),
			}),
		},
		writer: {
			provider: "fake_box" as never,
			locationFields: ["folder"],
			parseLocation: () => ({ location: { path: "/" }, label: "fake:/" }),
			checkWrite: async (_c, location) => location,
			directUpload: async () => ({ url: "https://fakebox.example/up", method: "PUT", headers: {}, ref: {}, expiresAt: "" }),
			upload: async () => ({}),
			stat: async () => null,
			read: async () => ({ url: "https://fakebox.example/f", portable: true }),
		},
		connect: {
			provider: "fake_box" as never,
			methods: async () => [{ id: "keys", available: true }],
			credentials: async (stored) => ({ creds: { fakeBox: stored } as never }),
		},
		share: { access: "connection" },
		ui: {
			help: { text: "Paste your Fake Box token." },
			fields: [{ name: "token", label: { text: "Token" }, secret: true }],
			connectLabel: { text: "Connect Fake Box" },
			destination: { help: { text: "A folder in your Fake Box." } },
		},
		capabilities: { connectionReadsLinks: true, myFilesFolders: "path" },
	} satisfies StorageProviderDefinition);

	await withEnv({}, async () => {
		const registry = createStorageRegistry(() => [...storageRegistry.all(), fake]);

		// The lists: after the plugins that were there, in the registry's order.
		assert.deepEqual(registry.readers().map((r) => r.id), ["google-drive", "dropbox", "s3", "huggingface", "fake-box"]);
		assert.deepEqual(registry.writers().map((w) => w.provider), ["s3", "dropbox", "google_drive", "huggingface", "fake_box"]);
		assert.deepEqual(registry.connects().map((c) => c.provider), ["dropbox", "google_drive", "s3", "huggingface", "fake_box"]);
		assert.equal(registry.writer("fake_box"), fake.writer);
		assert.equal(registry.connect("fake_box"), fake.connect);
		assert.equal(registry.label("fake_box"), "Fake Box");

		// Links: one of its links goes to its reader, and is read with the person's connection.
		const parsed = registry.readers().map((r) => r.parseLink("https://fakebox.example/s/1")).find(Boolean);
		assert.deepEqual(parsed, { provider: "fake_box", url: "https://fakebox.example/s/1" });
		assert.equal(registry.linkAccess("fake_box"), "connection");
		assert.equal(registry.linkAccess("s3"), "public");

		// Settings: listed last, with the forms it describes.
		const options = await registry.connectOptions({ userId: "u1" });
		assert.deepEqual(options.map((o) => o.id), ["dropbox", "google-drive", "s3", "huggingface", "fake-box"]);
		assert.deepEqual(options[4], {
			id: "fake-box",
			provider: "fake_box",
			label: "Fake Box",
			methods: [{ id: "keys", available: true }],
			ui: fake.ui,
			capabilities: { connectionReadsLinks: true, myFilesFolders: "path", reads: true, writes: true, myFiles: false },
		});
	});

	// Switched off like any other plugin.
	await withEnv({ STORAGE_PROVIDERS: "s3" }, () => {
		const registry = createStorageRegistry(() => [...storageRegistry.all(), fake]);
		assert.equal(registry.definition("fake_box"), null);
		assert.equal(registry.anyDefinition("fake_box"), fake);
		assert.equal(registry.writer("fake_box"), null);
	});
});
