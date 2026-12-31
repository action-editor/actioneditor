/**
 * The MCP tools for a person's own AI accounts (lib/mcp/tools/ai-accounts.ts): `ai_account`
 * (list, browse, import, models, estimate) and `ai_account_generate`, against a fake adapter and
 * an in-memory job table. No vendor, no database and no storage is called.
 *
 * What these hold in place: the storage tool `provider_browse` is left as it was; an answer never
 * carries a key and a hint is the stored hint; a missing key is a refusal that names Settings and
 * never reaches the vendor; an empty vendor balance is not read as "upgrade your plan"; an
 * estimate submits nothing; a generation files one running job that `mcp_job_status` answers, on
 * the caller's own key and no one else's; a caller with no account gets the sign-up question.
 *
 *   pnpm exec tsx test/ai-account-mcp.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ProviderDescriptor } from "../integrations/define";
import { guestToolUnavailable } from "../lib/ai-director/guest-tools";
import {
	type ExternalJobDeps,
	PROVIDER_GENERATE_TOOL,
	resetExternalColumnsCheck,
	settleExternalJob,
	startExternalJob,
} from "../lib/generators/external-job";
import { hasExternalStamp } from "../lib/generators/external-marker";
import type { ImportedProviderFile } from "../lib/generators/import";
import { type ListedProvider, listedProviders } from "../lib/generators/registry";
import {
	type ExternalStatus,
	type GeneratorProvider,
	type ProviderBrowseRequest,
	ProviderError,
	type ProviderGenRequest,
	type ProviderModel,
} from "../lib/generators/types";
import { isAccountAsk, isSignupNeededText, upgradeAskFromError } from "../lib/mcp/account-asks";
import { GUIDED_TOOL_NAMES } from "../lib/mcp/guided-names";
import { isIdempotentTool } from "../lib/mcp/idempotency";
import { isMcpLiveBlockedTool } from "../lib/mcp/live-blocklist";
import { extractMarkdownSection, readMcpDocMarkdown } from "../lib/mcp/markdown-loader";
import { BROWSER_TOOL_NAMES, getTool, listToolDescriptors } from "../lib/mcp/registry";
import { ACCOUNT_PROVIDER_IDS, ACCOUNT_PROVIDER_TOOLS, accountProviderOf, accountRequestInput } from "../lib/mcp/account-provider";
import { AI_ACCOUNT_OPS, type AiAccountDeps, runAiAccount, runAiAccountGenerate, runToolOnAccount } from "../lib/mcp/tools/ai-accounts";
import { CAPABILITY_RECIPES } from "../lib/mcp/tools/guided";
import { type McpToolContext, McpToolError } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";
import type { ProviderConnectionInfo } from "../lib/credentials/provider-credentials";

const KEY = "sk-live-0123456789abcdef";
const SECRETS = { apiKey: KEY };
const USER = "user-1";
const OTHER = "user-2";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");

const DESCRIPTOR: ProviderDescriptor = {
	capabilities: ["account.browse", "video.generate"],
	credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
	keysUrl: "https://vendor.example/keys",
	credentialScope: "user",
	outputPolicy: { trainingExcluded: true, reason: "test", aiDisclosure: true },
	browse: [
		{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false, searchable: true },
		{ kind: "voices", label: "Voices", media: "audio", importable: false, pickable: true },
	],
};

const LISTED: ListedProvider[] = [
	{ id: "heygen", label: "HeyGen", summary: "Avatar videos on your own key.", descriptor: DESCRIPTOR },
	{ id: "higgsfield", label: "Higgsfield", summary: "Images and videos on your own key.", descriptor: { ...DESCRIPTOR, browse: [] } },
];

const TALK: ProviderModel = {
	id: "talk-1",
	label: "Talking video",
	output: "video",
	about: "An avatar reads a script.",
	fields: [
		{ key: "script", label: "Script", type: "textarea", required: true },
		{ key: "voice", label: "Voice", type: "browse", browseKind: "voices" },
		{ key: "image", label: "Photo", type: "image" },
	],
};
const STILL: ProviderModel = { id: "still-1", label: "Picture", output: "image", fields: [{ key: "prompt", label: "Prompt", type: "text", required: true }] };

interface Vendor {
	adapter: GeneratorProvider;
	browses: ProviderBrowseRequest[];
	submits: ProviderGenRequest[];
	estimates: number;
	modelReads: number;
	status: ExternalStatus;
}

function vendor(over: Partial<GeneratorProvider> = {}): Vendor {
	const v: Vendor = { adapter: null as never, browses: [], submits: [], estimates: 0, modelReads: 0, status: { state: "queued" } };
	v.adapter = {
		id: "heygen",
		verify: async () => ({}),
		browse: async (req) => {
			v.browses.push(req);
			return {
				items: [
					{ id: "v1", kind: req.kind, name: "One", thumbnailUrl: "https://cdn.vendor.example/t.jpg", mediaUrl: "http://plain.vendor.example/v1.mp4" },
					{ id: "g1", kind: req.kind, name: "A group", isFolder: true },
				],
				nextCursor: "page-2",
			};
		},
		resolveImport: async () => {
			throw new ProviderError("unsupported", "not in this test");
		},
		models: async () => {
			v.modelReads++;
			return [TALK, STILL];
		},
		validate: (req) => {
			const key = req.model === "talk-1" ? "script" : "prompt";
			return typeof req.input[key] === "string" && String(req.input[key]).trim() ? null : `Fill in "${key}" first.`;
		},
		estimateCost: async () => {
			v.estimates++;
			return { amount: 3, unit: "credits" };
		},
		submit: async (req) => {
			v.submits.push(req);
			return { requestId: `req-${v.submits.length}` };
		},
		poll: async () => v.status,
		...over,
	};
	return v;
}

// ── An in-memory mcp_jobs; every other table answers empty ─────────────────────────────────

type Row = Record<string, unknown>;

function valueAt(row: Row, column: string): unknown {
	let value: unknown = row;
	for (const part of column.split(/->>?/)) {
		if (!value || typeof value !== "object") return undefined;
		value = (value as Row)[part];
	}
	return value;
}

function fakeDb(now: () => number) {
	const rows: Row[] = [];
	const tables = new Set<string>();
	class Query implements PromiseLike<{ data: unknown; error: unknown }> {
		private filters: Array<(row: Row) => boolean> = [];
		private returning = false;
		private one = false;
		private max = Number.POSITIVE_INFINITY;
		constructor(
			private real: boolean,
			private op: "select" | "insert" | "update",
			private sent: Row = {},
		) {}
		private where(column: string, hit: (value: unknown) => boolean): this {
			this.filters.push((row) => hit(valueAt(row, column)));
			return this;
		}
		select(): this {
			if (this.op !== "select") this.returning = true;
			return this;
		}
		eq(column: string, value: unknown): this {
			return this.where(column, (v) => (column.endsWith("_at") ? Date.parse(String(v)) === Date.parse(String(value)) : v === value));
		}
		in(column: string, values: unknown[]): this {
			return this.where(column, (v) => values.includes(v));
		}
		gte(column: string, value: string): this {
			return this.where(column, (v) => Date.parse(String(v)) >= Date.parse(value));
		}
		lt(column: string, value: string): this {
			return this.where(column, (v) => Date.parse(String(v)) < Date.parse(value));
		}
		not(column: string): this {
			return this.where(column, (v) => v !== null && v !== undefined);
		}
		is(column: string, value: unknown): this {
			return this.where(column, (v) => (v ?? null) === value);
		}
		or(): this {
			return this;
		}
		contains(): this {
			return this;
		}
		order(): this {
			return this;
		}
		limit(n: number): this {
			this.max = n;
			return this;
		}
		maybeSingle(): this {
			this.one = true;
			return this;
		}
		single(): this {
			this.one = true;
			return this;
		}
		private run(): { data: unknown; error: unknown } {
			if (!this.real) return { data: this.one ? null : [], error: null };
			if (this.op === "insert") {
				const at = new Date(now()).toISOString();
				rows.push({ created_at: at, updated_at: at, error: null, result: null, attempts: 0, claimed_by: null, ...structuredClone(this.sent) });
				return { data: null, error: null };
			}
			const hits = rows.filter((row) => this.filters.every((f) => f(row)));
			if (this.op === "update") {
				for (const row of hits) Object.assign(row, structuredClone(this.sent));
				if (!this.returning) return { data: null, error: null };
			}
			const out = hits.slice(0, this.max).map((row) => structuredClone(row));
			return { data: this.one ? (out[0] ?? null) : out, error: null };
		}
		// biome-ignore lint/suspicious/noThenProperty: supabase-js's query builder is awaited.
		then<A, B>(ok?: (value: { data: unknown; error: unknown }) => A | PromiseLike<A>, bad?: (reason: unknown) => B | PromiseLike<B>): PromiseLike<A | B> {
			return Promise.resolve()
				.then(() => this.run())
				.then(ok, bad);
		}
	}
	const client = {
		from(table: string) {
			tables.add(table);
			const real = table === "mcp_jobs";
			return {
				select: () => new Query(real, "select"),
				insert: (sent: Row) => new Query(real, "insert", sent),
				update: (sent: Row) => new Query(real, "update", sent),
				upsert: (sent: Row) => new Query(false, "insert", sent),
			};
		},
	} as unknown as SupabaseClient;
	return { rows, tables, client };
}

// ── One caller, one vendor, one job table ──────────────────────────────────────────────────

interface World {
	vendor: Vendor;
	db: ReturnType<typeof fakeDb>;
	ctx: McpToolContext;
	deps: AiAccountDeps;
	job: ExternalJobDeps;
	clock: { now: number };
	secretsFor: Record<string, Record<string, string> | null>;
	secretReads: string[];
	marked: string[];
	imports: Array<{ userId: string; provider: string; kind: string; id: string; folderId?: string }>;
	connections: ProviderConnectionInfo[];
}

function world(over: Partial<GeneratorProvider> = {}): World {
	resetExternalColumnsCheck();
	const clock = { now: T0 };
	const db = fakeDb(() => clock.now);
	const w: World = {
		vendor: vendor(over),
		db,
		ctx: { userId: USER, supabase: db.client as never },
		deps: {},
		job: {},
		clock,
		secretsFor: { [USER]: SECRETS },
		secretReads: [],
		marked: [],
		imports: [],
		connections: [
			{
				provider: "heygen",
				connection: "",
				isDefault: false,
				hint: "…cdef",
				account: { accountId: "acct-77", label: "ana@example.com", balance: { amount: 12, unit: "credits" } },
				status: "ok",
				lastError: null,
				lastVerifiedAt: "2026-12-01T09:00:00.000Z",
				name: null,
				inUse: true,
				createdAt: "2026-12-01T09:00:00.000Z",
			},
		],
	};
	const getProviderSecrets = async (_supabase: unknown, userId: string) => {
		w.secretReads.push(userId);
		return w.secretsFor[userId] ?? null;
	};
	const markProviderNeedsReconnect = async (_supabase: unknown, userId: string, provider: string) => {
		w.marked.push(`${userId}:${provider}`);
	};
	w.job = {
		generatorProvider: (id) => (id === "heygen" ? w.vendor.adapter : null),
		providerLabel: () => "HeyGen",
		getProviderSecrets,
		markProviderNeedsReconnect,
		storeProviderFile: async (o) => {
			const file: ImportedProviderFile = { mediaId: "media-1", url: "https://storage.example/u/1.mp4", name: o.file.name || "HeyGen video", mediaType: "video", mime: "video/mp4" };
			return { ok: true, file, alreadyImported: false };
		},
		syncDomainOnJobEnd: async () => {},
		now: () => clock.now,
		baseUrl: "https://app.example",
	};
	w.deps = {
		listedProviders: () => LISTED,
		listProviderConnections: async (_supabase, userId) => (userId === USER ? w.connections : []),
		generatorProvider: (id) => (id === "heygen" ? w.vendor.adapter : null),
		getProviderSecrets,
		markProviderNeedsReconnect,
		importProviderItem: async (o) => {
			w.imports.push({ userId: o.userId, provider: o.provider, kind: o.kind, id: o.id, ...(o.folderId ? { folderId: o.folderId } : {}) });
			const file: ImportedProviderFile = { mediaId: "media-9", url: "https://storage.example/u/9.mp4", name: "My clip", mediaType: "video", mime: "video/mp4" };
			return { ok: true, file, alreadyImported: false };
		},
		startExternalJob: (input) => startExternalJob(input, w.job),
	};
	return w;
}

type Out = Record<string, unknown>;
const account = async (w: World, args: Out, ctx: McpToolContext = w.ctx) => (await runAiAccount(args, ctx, w.deps)) as Out;
const generate = async (w: World, args: Out, ctx: McpToolContext = w.ctx) => (await runAiAccountGenerate(args, ctx, w.deps)) as Out;

async function refused(run: Promise<unknown>): Promise<McpToolError> {
	try {
		await run;
	} catch (e) {
		assert.ok(e instanceof McpToolError, `expected a McpToolError, got ${e instanceof Error ? e.message : String(e)}`);
		return e;
	}
	return assert.fail("the call was not refused");
}

// ── The catalogue ──────────────────────────────────────────────────────────────────────────

test("two server tools are added and provider_browse is still the storage tool it was", () => {
	const browse = getTool("provider_browse");
	assert.ok(browse, "the storage tool is still there");
	assert.equal(browse.runtime, "browser");
	assert.equal(browse.handler, undefined);
	const browseProps = browse.inputSchema.properties as Record<string, { enum?: string[] }>;
	assert.deepEqual(browseProps.provider.enum, ["HighLevel", "SharedStorage"], "its provider is storage, never an AI account");
	assert.deepEqual(browse.inputSchema.required, ["provider", "sourceId"]);

	const names = listToolDescriptors().map((t) => t.name);
	for (const name of ["ai_account", "ai_account_generate"]) {
		assert.equal(names.filter((n) => n === name).length, 1, `${name} is listed once`);
		const tool = getTool(name);
		assert.ok(tool?.handler, `${name} runs on the server`);
		assert.equal(tool.runtime, "server");
		assert.ok(!BROWSER_TOOL_NAMES.has(name), `${name} is never relayed to a tab or a box`);
		assert.match(tool.description, /action-editor:\/\/skills\/where-jobs-run#ai-accounts/, `${name} names its skill section`);
		assert.doesNotMatch(tool.description, /—/, "plain words, no em dash");
		assert.equal((tool.outputSchema as { type?: string }).type, "object");
		assert.ok(!GUIDED_TOOL_NAMES.has(name), "not in the guided catalogue: it needs a model's own fields");
	}
	assert.match(getTool("ai_account")?.description ?? "", /Not provider_browse/);
	const ops = (getTool("ai_account")?.inputSchema.properties as Record<string, { enum?: string[] }>).op.enum;
	assert.ok(!ops?.includes("generate"), "the one op that spends is its own tool, so a client can allow the reads alone");
	assert.deepEqual(ops, [...AI_ACCOUNT_OPS]);
	// Paid from the person's own vendor balance: a live audit never calls it.
	assert.equal(isMcpLiveBlockedTool("ai_account_generate"), true);
	assert.equal(isMcpLiveBlockedTool("ai_account"), false);
	// The key is the tool's own argument: the job is filed under provider_generate, where the
	// start looks for a repeat, so the route's lookup by this tool's name is not used.
	assert.ok("idempotencyKey" in (getTool("ai_account_generate")?.inputSchema.properties ?? {}));
	assert.equal(isIdempotentTool("ai_account_generate"), false);
	// No model id is a schema enum: the list is the vendor's and changes without a deploy.
	const genProps = getTool("ai_account_generate")?.inputSchema.properties as Record<string, { enum?: unknown }>;
	assert.equal(genProps.model.enum, undefined);
	assert.equal(genProps.provider.enum, undefined);
});

test("capabilities_find points at the pair in the full catalogue only, and near-miss arguments are repaired", () => {
	const recipe = CAPABILITY_RECIPES.find((r) => r.chain.includes("ai_account_generate"));
	assert.ok(recipe);
	assert.equal(recipe.fullOnly, true, "the guided catalogue does not carry these tools");
	assert.ok(recipe.keywords.includes("heygen") && recipe.keywords.includes("higgsfield"));
	for (const step of recipe.chain) assert.ok(getTool(step), `${step} is a real tool`);

	const tool = getTool("ai_account");
	assert.ok(tool);
	const fixed = validateToolArgs(tool, { op: "Browse", provider: "heygen", kind: "videos", limit: "5" } as Record<string, unknown>);
	assert.equal(fixed.ok, true);
	if (fixed.ok) assert.deepEqual(fixed.args, { op: "browse", provider: "heygen", kind: "videos", limit: 5 });
	const missing = validateToolArgs(getTool("ai_account_generate") as NonNullable<ReturnType<typeof getTool>>, { provider: "heygen" });
	assert.equal(missing.ok, false, "a generation with no model and no input is rejected before it runs");
});

// ── list ───────────────────────────────────────────────────────────────────────────────────

test("list: what is connected, with the stored hint and never a key; no key is read and no vendor is asked", async () => {
	const w = world({
		browse: async () => assert.fail("list asked the vendor"),
		models: async () => assert.fail("list asked the vendor"),
	});
	const out = await account(w, { op: "list" });
	const accounts = out.accounts as Out[];
	assert.deepEqual(
		accounts.map((a) => [a.provider, a.connected]),
		[
			["heygen", true],
			["higgsfield", false],
		],
	);
	assert.equal(out.hasConnected, true);
	const heygen = accounts[0];
	assert.equal(heygen.hint, "…cdef", "the hint as stored, no longer");
	assert.equal(heygen.accountLabel, "ana@example.com");
	assert.deepEqual(heygen.balance, { amount: 12, unit: "credits" });
	assert.deepEqual(
		(heygen.lists as Out[]).map((l) => [l.kind, l.importable, l.pickable, l.searchable ?? false]),
		[
			["videos", true, false, true],
			["voices", false, true, false],
		],
	);
	assert.equal(heygen.trainingExcluded, true);
	assert.equal(accounts[1].hint, undefined);
	assert.equal(accounts[1].status, undefined);
	assert.match(String(out.connectIn), /Only the person can add or replace a key/);
	assert.deepEqual(w.secretReads, [], "listing opens no key");
	const text = JSON.stringify(out);
	assert.ok(!text.includes(KEY) && !text.includes("apiKey") && !text.includes("acct-77"), "no key, no credential field, no vendor account id");
});

test("list: a key the vendor refused says so, and another account's connections are never shown", async () => {
	const w = world();
	w.connections[0] = { ...w.connections[0], status: "needs_reconnect", lastError: "HeyGen refused your key. Connect it again in Settings." };
	const out = await account(w, { op: "list" });
	const heygen = (out.accounts as Out[])[0];
	assert.equal(heygen.connected, false);
	assert.equal(heygen.status, "needs_reconnect");
	assert.match(String(heygen.lastError), /refused your key/);
	assert.equal(out.hasConnected, false);
	// userId is the caller's own: an argument naming someone else changes nothing.
	const other = await account(w, { op: "list", userId: USER }, { ...w.ctx, userId: OTHER });
	assert.equal(other.hasConnected, false);
	assert.ok((other.accounts as Out[]).every((a) => a.hint === undefined));
});

// ── browse ─────────────────────────────────────────────────────────────────────────────────

test("browse: kind, cursor, folder, search and limit reach the adapter; only https addresses come back", async () => {
	const w = world();
	const out = await account(w, { op: "browse", provider: " HeyGen ", kind: "videos", cursor: "page-1", parentId: "g1", search: "launch", limit: 500 });
	assert.deepEqual(w.vendor.browses, [{ kind: "videos", limit: 100, cursor: "page-1", parentId: "g1", query: "launch" }]);
	assert.equal(out.provider, "heygen");
	assert.equal(out.nextCursor, "page-2");
	assert.equal(out.importable, true);
	const items = out.items as Out[];
	assert.equal(items[0].thumbnailUrl, "https://cdn.vendor.example/t.jpg");
	assert.equal(items[0].mediaUrl, undefined, "an address that is not https is dropped");
	assert.equal(items[1].isFolder, true);
	// A list that is not searchable ignores typed text, as the panel does.
	await account(w, { op: "browse", provider: "heygen", kind: "voices", search: "deep" });
	assert.deepEqual(w.vendor.browses[1], { kind: "voices", limit: 24 });
	assert.deepEqual(w.secretReads, [USER, USER], "the caller's own key, each time");
	assert.ok(!JSON.stringify(out).includes(KEY));
});

test("browse: a list the account does not have is refused with the lists it has", async () => {
	const w = world();
	const err = await refused(account(w, { op: "browse", provider: "heygen", kind: "invoices" }));
	assert.equal(err.status, 400);
	assert.match(err.message, /HeyGen has no list called "invoices"\. Its lists: videos, voices\./);
	const none = await refused(account(w, { op: "browse", provider: "heygen" }));
	assert.match(none.message, /Its lists: videos, voices\./);
	assert.equal(w.vendor.browses.length, 0);
});

// ── refusals ───────────────────────────────────────────────────────────────────────────────

test("no key: every op and a generation are refused, name Settings, and nothing reaches the vendor", async () => {
	const w = world({
		browse: async () => assert.fail("asked the vendor with no key"),
		models: async () => assert.fail("asked the vendor with no key"),
		submit: async () => assert.fail("asked the vendor with no key"),
	});
	w.secretsFor[USER] = null;
	// Each call starts only when it is awaited: started together, a later refusal
	// could land before its await and fail the run as an unhandled rejection.
	const calls: Array<() => Promise<unknown>> = [
		() => account(w, { op: "browse", provider: "heygen", kind: "videos" }),
		() => account(w, { op: "models", provider: "heygen" }),
		() => account(w, { op: "import", provider: "heygen", kind: "videos", id: "v1" }),
		() => account(w, { op: "estimate", provider: "heygen", model: "talk-1", input: { script: "Hi" } }),
		() => generate(w, { provider: "heygen", model: "talk-1", input: { script: "Hi" } }),
	];
	for (const call of calls) {
		const err = await refused(call());
		assert.equal(err.status, 409);
		assert.match(err.message, /^Connect your HeyGen account in Settings first\. Only the person can add or replace a key: Settings, Keys, AI accounts\.$/);
	}
	assert.equal(w.imports.length, 0);
	assert.equal(w.db.rows.length, 0, "no job is filed");
});

test("an account this install does not offer, a missing provider and a bad op are refused in words", async () => {
	const w = world();
	const unknown = await refused(account(w, { op: "models", provider: "Runway!" }));
	assert.equal(unknown.status, 404);
	assert.equal(unknown.message, 'No AI account is called "runway" here. Offered: heygen, higgsfield.');
	assert.match((await refused(account(w, { op: "browse", kind: "videos" }))).message, /"provider" is required/);
	assert.match((await refused(account(w, { op: "generate", provider: "heygen" }))).message, /"op" must be one of: list, browse, import, models, estimate\./);
	assert.match((await refused(generate(w, { provider: "heygen", input: { script: "Hi" } }))).message, /There is no default and no auto\./);
	assert.match((await refused(generate(w, { provider: "heygen", model: "talk-1", input: "Hi" }))).message, /"input" \(object\) is required/);
	assert.deepEqual(w.secretReads, [], "none of these opened a key");
});

test("an empty vendor balance is never read as 'upgrade your plan', and a refused key marks the connection", async () => {
	const w = world({
		models: async () => {
			throw new ProviderError("no_credit", "Insufficient credit", 402);
		},
	});
	for (const call of [() => account(w, { op: "models", provider: "heygen" }), () => generate(w, { provider: "heygen", model: "talk-1", input: { script: "Hi" } })]) {
		const err = await refused(call());
		assert.notEqual(err.status, 402);
		assert.equal(upgradeAskFromError(err), null, "the route would have asked the person to buy our plan");
		assert.equal(err.message, "Your HeyGen account does not have enough credit for this.");
	}
	const bad = world({
		browse: async () => {
			throw new ProviderError("bad_key", `key ${KEY} is revoked`, 401);
		},
	});
	const err = await refused(account(bad, { op: "browse", provider: "heygen", kind: "videos" }));
	assert.equal(err.status, 409);
	assert.match(err.message, /^HeyGen refused your key\. Connect it again in Settings\. Only the person can add or replace a key/);
	assert.deepEqual(bad.marked, [`${USER}:heygen`]);
});

test("a vendor's own words are quoted with the key taken out", async () => {
	const w = world({
		browse: async () => {
			throw new ProviderError("invalid_request", `cursor is not valid for key ${KEY}`, 400);
		},
	});
	const err = await refused(account(w, { op: "browse", provider: "heygen", kind: "videos", cursor: "x" }));
	assert.equal(err.status, 400);
	assert.match(err.message, /cursor is not valid/);
	assert.ok(!err.message.includes(KEY));
});

// ── models, estimate ───────────────────────────────────────────────────────────────────────

test("models: the list is short, and one model comes with its fields", async () => {
	const w = world();
	const list = await account(w, { op: "models", provider: "heygen" });
	assert.deepEqual(list.models, [
		{ id: "talk-1", label: "Talking video", output: "video", about: "An avatar reads a script.", required: ["script"], optional: ["voice", "image"] },
		{ id: "still-1", label: "Picture", output: "image", required: ["prompt"], optional: [] },
	]);
	assert.match(String(list.note), /Pass "model"/);
	const one = await account(w, { op: "models", provider: "heygen", model: "talk-1" });
	assert.deepEqual(one.models, [TALK]);
	assert.match((await refused(account(w, { op: "models", provider: "heygen", model: "nope" }))).message, /HeyGen has no model called that/);
});

test("estimate: the vendor's price, or none, and nothing is submitted or filed", async () => {
	const w = world();
	const out = await account(w, { op: "estimate", provider: "heygen", model: "talk-1", input: { script: "Hello" } });
	assert.deepEqual(out.estimate, { amount: 3, unit: "credits" });
	assert.match(String(out.note), /Nothing was submitted/);
	const invalid = await refused(account(w, { op: "estimate", provider: "heygen", model: "talk-1", input: {} }));
	assert.equal(invalid.message, 'Fill in "script" first.');
	assert.match((await refused(account(w, { op: "estimate", provider: "heygen", model: "nope", input: {} }))).message, /HeyGen has no model called that/);
	assert.equal(w.vendor.estimates, 1, "an input the model refuses is not priced");

	const free = world({ estimateCost: undefined });
	const none = await account(free, { op: "estimate", provider: "heygen", model: "talk-1", input: { script: "Hello" } });
	assert.equal(none.estimate, null);
	assert.match(String(none.note), /gives no price for this model before it runs/);
	for (const x of [w, free]) {
		assert.equal(x.vendor.submits.length, 0);
		assert.equal(x.db.rows.length, 0);
	}
});

// ── import ─────────────────────────────────────────────────────────────────────────────────

test("import: one entry of an importable list goes to the caller's own library and is marked training-excluded", async () => {
	const w = world();
	const out = await account(w, { op: "import", provider: "heygen", kind: "videos", id: "v1", folderId: "folder-3", userId: OTHER });
	assert.deepEqual(w.imports, [{ userId: USER, provider: "heygen", kind: "videos", id: "v1", folderId: "folder-3" }], "the caller's id, never one from the arguments");
	assert.equal(out.ok, true);
	assert.equal((out.file as Out).mediaId, "media-9");
	assert.equal(out.alreadyImported, false);
	assert.equal(out.trainingExcluded, true);
	assert.match(String(out.note), /Made with HeyGen: it cannot be used to clone a voice/);

	const picked = await refused(account(w, { op: "import", provider: "heygen", kind: "voices", id: "voice-1" }));
	assert.match(picked.message, /Voices from HeyGen cannot be copied into your library\./);
	assert.match((await refused(account(w, { op: "import", provider: "heygen", kind: "videos" }))).message, /needs "kind" and "id"/);
	assert.equal(w.imports.length, 1);
});

test("import: a full account is said as it is, with its own status", async () => {
	const w = world();
	w.deps.importProviderItem = async () => ({ ok: false, code: "storage_full", message: "Your storage is full. Free some room, then import it again." });
	const err = await refused(account(w, { op: "import", provider: "heygen", kind: "videos", id: "v1" }));
	assert.equal(err.status, 413);
	assert.equal(err.message, "Your storage is full. Free some room, then import it again.");
});

// ── generate ───────────────────────────────────────────────────────────────────────────────

test("generate: one running job on the caller's own key, which mcp_job_status answers when the vendor is done", async () => {
	const w = world();
	const out = await generate(w, { provider: "HeyGen", model: "talk-1", input: { script: "Hello from the test.", voice: "voice-9" }, idempotencyKey: "take-1" });
	assert.equal(out.status, "running");
	assert.equal(typeof out.jobId, "string");
	assert.equal(out.provider, "heygen");
	assert.equal(out.model, "talk-1");
	assert.match(String(out.billedTo), /HeyGen: the person's own key and balance\. No credits are charged here\./);
	assert.equal(out.trainingExcluded, true);
	assert.deepEqual(out.nextStep, {
		workflow: "ai-account",
		step: 1,
		label: "Wait for HeyGen to finish; the file is then in the library (result.files)",
		tool: "mcp_job_status",
		args: { jobId: out.jobId, waitMs: 55_000 },
		workflowDoc: "action-editor://skills/where-jobs-run#ai-accounts",
	});
	assert.deepEqual(w.vendor.submits, [{ model: "talk-1", input: { script: "Hello from the test.", voice: "voice-9" } }]);

	assert.equal(w.db.rows.length, 1);
	const row = w.db.rows[0];
	assert.equal(row.id, out.jobId);
	assert.equal(row.user_id, USER);
	assert.equal(row.tool, PROVIDER_GENERATE_TOOL, "filed as the panel files one");
	assert.equal(row.status, "running", "never pending: no tab, box or sweep claims it");
	assert.ok(hasExternalStamp(row.args));
	assert.ok(!JSON.stringify(row).includes(KEY), "the key is not on the row");
	assert.ok(!JSON.stringify(out).includes(KEY));

	// A repeat with the same key is the same job, and the vendor is not asked twice.
	const again = await generate(w, { provider: "heygen", model: "talk-1", input: { script: "Hello from the test.", voice: "voice-9" }, idempotencyKey: "take-1" });
	assert.equal(again.jobId, out.jobId);
	assert.equal(w.vendor.submits.length, 1);
	assert.equal(w.db.rows.length, 1);

	// The vendor finishes; the webhook or the recovery poll settles the row with the starter's key.
	w.vendor.status = { state: "completed", outputs: [{ url: "https://files.vendor.example/out-1.mp4", mime: "video/mp4", durationSec: 8 }] };
	w.clock.now += 60_000;
	assert.equal(await settleExternalJob(w.db.client, String(out.jobId), { deps: w.job }), "completed");

	const status = getTool("mcp_job_status");
	assert.ok(status?.handler);
	const read = (await status.handler({ jobId: out.jobId }, w.ctx)) as Out;
	assert.equal(read.status, "done");
	assert.equal(read.done, true);
	assert.equal(read.ok, true);
	const result = read.result as Out;
	assert.equal(result.provider, "heygen");
	assert.equal(result.model, "talk-1");
	assert.equal(((result.files as Out[])[0] as Out).mediaId, "media-1");
	assert.ok(!JSON.stringify(read).includes(KEY));
	// Someone else's poll does not find it.
	await assert.rejects(() => status.handler?.({ jobId: out.jobId }, { ...w.ctx, userId: OTHER }) as Promise<unknown>, /Job not found/);
});

test("generate: an input the model refuses, a model it does not have and a refused prompt start nothing", async () => {
	const w = world();
	const invalid = await refused(generate(w, { provider: "heygen", model: "talk-1", input: { voice: "voice-9" } }));
	assert.equal(invalid.status, 400);
	assert.equal(invalid.message, 'Fill in "script" first.');
	assert.match((await refused(generate(w, { provider: "heygen", model: "nope", input: { script: "Hi" } }))).message, /HeyGen has no model called that/);
	const child = await refused(generate(w, { provider: "heygen", model: "still-1", input: { prompt: "a toddler playing in a sandbox" } }));
	assert.equal(child.status, 422);
	assert.equal(child.message, "Child-related prompts are not allowed.");
	assert.equal(w.vendor.submits.length, 0);
	assert.equal(w.db.rows.length, 0);
});

test("generate: another account's key is never used", async () => {
	const w = world();
	// OTHER has no key of their own; USER's is connected.
	const err = await refused(generate(w, { provider: "heygen", model: "talk-1", input: { script: "Hi" }, userId: USER }, { ...w.ctx, userId: OTHER }));
	assert.equal(err.status, 409);
	assert.ok(w.secretReads.every((id) => id === OTHER), "only the caller's own row is read");
	assert.equal(w.vendor.submits.length, 0);
});

// ── no account ─────────────────────────────────────────────────────────────────────────────

test("a caller with no account gets the sign-up question, and nothing is read or sent", async () => {
	const never = () => assert.fail("a signed-out call reached a lookup");
	const deps: AiAccountDeps = {
		listedProviders: never,
		listProviderConnections: never,
		generatorProvider: never,
		getProviderSecrets: never,
		importProviderItem: never,
		startExternalJob: never,
	};
	const ctx: McpToolContext = { userId: "", supabase: new Proxy({}, { get: never }) as never };
	const replies = [
		(await runAiAccount({ op: "list" }, ctx, deps)) as Out,
		(await runAiAccount({ op: "browse", provider: "heygen", kind: "videos" }, ctx, deps)) as Out,
		(await runAiAccountGenerate({ provider: "heygen", model: "talk-1", input: { script: "Hi" } }, ctx, deps)) as Out,
	];
	for (const reply of replies) {
		assert.equal(reply.needsAccount, true);
		assert.equal(isAccountAsk(reply), true, "the route answers it as a question, not a failure");
		assert.match(String((reply.nextStep as Out).askUser), /create a free account/);
		assert.equal((reply.nextStep as Out).tool, undefined);
	}
	// In the guest editor the call never leaves the tab: a server tool is answered there with the same words.
	for (const name of ["ai_account", "ai_account_generate"]) {
		assert.equal(isSignupNeededText(guestToolUnavailable(name)), true);
		assert.equal(isSignupNeededText(String(replies[0].error)), true);
	}
	// And the MCP route itself answers a call with no key before any tool runs.
	process.env.PUBLIC_SUPABASE_URL ??= "https://sb.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY ??= "service-role";
	const { POST } = await import("../app/api/mcp/route");
	for (const name of ["ai_account", "ai_account_generate"]) {
		const request = new Request("https://www.actioneditor.com/api/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { op: "list", provider: "heygen", model: "talk-1", input: {} } } }),
		});
		// biome-ignore lint/suspicious/noExplicitAny: AppRequest is a Request here
		const answer = (await (await POST(request as any)).json()) as { result?: unknown; error?: { message?: string } };
		assert.equal(answer.result, undefined);
		assert.match(String(answer.error?.message), /Unauthorized: provide a valid API key as a Bearer token/);
	}
});

// ── the skill text ─────────────────────────────────────────────────────────────────────────

test("the skill section says what a schema cannot, in plain words", () => {
	const section = extractMarkdownSection(readMcpDocMarkdown("where-jobs-run"), "ai-accounts");
	assert.ok(section, "action-editor://skills/where-jobs-run#ai-accounts resolves");
	assert.doesNotMatch(section, /—/, "no em dashes");
	for (const fact of [
		/own key/,
		/own balance/,
		/No credits are charged here/,
		/`auto` never picks an AI account/,
		/asked for that account by name/,
		/Higgsfield accepts only public https links/,
		/HeyGen Creator or Team subscription does not pay for API calls/,
		/cannot be used to clone a voice, build a 3D model or train anything here/,
		/`ai_account_generate` returns `\{ status: "running", jobId \}`\. Poll `mcp_job_status`/,
		/not `provider_browse`/,
	]) {
		assert.match(section, fact);
	}
	for (const tool of ["ai_account", "ai_account_generate", "mcp_job_status", "mcp_job_cancel", "editor_add_media", "provider_browse"]) {
		assert.ok(getTool(tool), `${tool}, named in the section, is a real tool`);
	}
});

// ── provider on the generation tools ───────────────────────────────────────────────────────

test("provider names an AI account only when it is spelled out, on the three generation tools", () => {
	assert.deepEqual([...ACCOUNT_PROVIDER_IDS].sort(), listedProviders().map((p) => p.id).sort(), "the ids a schema offers are the registry's");
	for (const name of ACCOUNT_PROVIDER_TOOLS) {
		const tool = getTool(name);
		assert.ok(tool, name);
		const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
		for (const id of ACCOUNT_PROVIDER_IDS) assert.ok(props.provider.enum?.includes(id), `${name} takes provider ${id}`);
		assert.equal(props.model.enum, undefined, "a model id is never a schema enum");
		assert.ok(props.input);
		assert.equal(accountProviderOf(name, { provider: "Higgsfield" }), "higgsfield");
		for (const ours of [undefined, "", "auto", "comfy", "chrome", "elsewhere", 7]) {
			assert.equal(accountProviderOf(name, { provider: ours }), null, `${String(ours)} stays on our engines`);
		}
	}
	assert.equal(accountProviderOf("editor_compose_image", { provider: "higgsfield" }), null, "no other tool is sent to an account");
	const tool = getTool("editor_generate_image") as NonNullable<ReturnType<typeof getTool>>;
	const checked = validateToolArgs(tool, { prompt: "a red kite", provider: "HeyGen", model: "still-1" });
	assert.equal(checked.ok, true);
	if (checked.ok) assert.equal(checked.args.provider, "heygen");
});

test("a tool's own arguments are laid onto the model's fields, and input wins", () => {
	const video: ProviderModel = {
		id: "move-1",
		label: "Motion",
		output: "video",
		fields: [
			{ key: "prompt", label: "Prompt", type: "textarea" },
			{ key: "image_url", label: "Image", type: "image", required: true },
			{ key: "aspect_ratio", label: "Aspect", type: "select", options: [{ value: "9:16", label: "9:16" }, { value: "16:9", label: "16:9" }] },
			{ key: "duration", label: "Seconds", type: "select", options: [{ value: "5", label: "5" }, { value: "10", label: "10" }] },
		],
	};
	assert.deepEqual(
		accountRequestInput("editor_animate_image", { image: "https://cdn.example/a.png", motionPrompt: "slow push in", shape: "portrait", durationSec: 5, model: "move-1" }, video),
		{ ok: true, input: { prompt: "slow push in", image_url: "https://cdn.example/a.png", aspect_ratio: "9:16", duration: "5" } },
	);
	// What the model does not offer is left out; what input says is kept.
	assert.deepEqual(
		accountRequestInput("editor_animate_scene", { image: "https://cdn.example/a.png", motionPrompt: "walks", shape: "square", durationSec: 7, input: { prompt: "runs", seed: 4 } }, video),
		{ ok: true, input: { prompt: "runs", seed: 4, image_url: "https://cdn.example/a.png" } },
	);
	assert.deepEqual(accountRequestInput("editor_generate_image", { prompt: "a red kite", style: "watercolour" }, STILL), { ok: true, input: { prompt: "a red kite, watercolour" } });
	const media = accountRequestInput("editor_animate_image", { image: "media-123" }, video);
	assert.equal(media.ok, false);
	if (!media.ok) assert.match(media.problem, /public https URL/);
	assert.equal(accountRequestInput("editor_generate_image", { prompt: "x", input: "no" }, STILL).ok, false);
});

test("a generation tool pointed at an account files its own running job on the caller's key", async () => {
	const w = world();
	const out = (await runToolOnAccount("editor_generate_image", "heygen", { prompt: "a red kite", provider: "heygen", model: "still-1", __trial: true }, w.ctx, w.deps)) as Out;
	assert.equal(out.status, "running");
	assert.equal(out.provider, "heygen");
	assert.match(String(out.billedTo), /No credits are charged here/);
	assert.match(String(out.note), /lands in the library, not on a timeline/);
	assert.equal((out.nextStep as Out).tool, "mcp_job_status");
	assert.deepEqual(w.vendor.submits, [{ model: "still-1", input: { prompt: "a red kite" } }]);
	assert.equal(w.db.rows.length, 1);
	const row = w.db.rows[0];
	assert.equal(row.tool, "editor_generate_image", "filed under the tool that was called");
	assert.equal(row.status, "running");
	assert.equal(row.user_id, USER);
	assert.ok(hasExternalStamp(row.args));
	assert.equal((row.args as Out).__trial, undefined, "the relay's own fields are not the tool's arguments");
	assert.ok(!JSON.stringify(row).includes(KEY) && !JSON.stringify(out).includes(KEY));

	// Done: the result reads as the tool's own, one file at the top.
	w.vendor.status = { state: "completed", outputs: [{ url: "https://files.vendor.example/out-1.png", mime: "image/png" }] };
	w.clock.now += 60_000;
	assert.equal(await settleExternalJob(w.db.client, String(out.jobId), { deps: w.job }), "completed");
	const result = w.db.rows[0].result as Out;
	assert.equal(result.mediaId, "media-1");
	assert.equal(result.persisted, true);
});

test("pointed at an account: no model, an unknown model, a refused input and a missing key start nothing", async () => {
	const w = world();
	const run = (args: Out, ctx: McpToolContext = w.ctx) => runToolOnAccount("editor_generate_image", "heygen", args, ctx, w.deps);
	assert.match((await refused(run({ prompt: "a kite" }))).message, /"model" is required: an id from ai_account op "models"/);
	assert.match((await refused(run({ prompt: "a kite", model: "nope" }))).message, /HeyGen has no model called that/);
	assert.equal((await refused(run({ prompt: "a toddler in a sandbox", model: "still-1" }))).status, 422);
	const other = await refused(run({ prompt: "a kite", model: "still-1" }, { ...w.ctx, userId: OTHER }));
	assert.equal(other.status, 409);
	assert.match(other.message, /Settings, Keys, AI accounts/);
	assert.equal(w.vendor.submits.length, 0);
	assert.equal(w.db.rows.length, 0);
	// The relay hands the call over before a box, a tab, a plan or a credit is looked at.
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	const at = relay.indexOf("accountProviderOf(opts.tool, opts.args)");
	assert.ok(at > 0 && at < relay.indexOf("refuseExcludedToolInputs(supabase"), "first thing after the model-load branch");
});
