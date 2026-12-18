/**
 * Connecting S3 buckets that are not public, two ways:
 *
 * - keys: the person's own access key and secret, checked with STS
 *   GetCallerIdentity (which any valid key may call) before they are kept.
 * - role: a role in the person's AWS account that trusts this install's AWS
 *   account with an external ID. The server assumes it for an hour at a time
 *   and keeps no long-lived secret of theirs. Needs S3_CONNECT_ACCESS_KEY_ID
 *   and S3_CONNECT_SECRET_ACCESS_KEY (an IAM user here that may call
 *   sts:AssumeRole); without them only keys are offered.
 *
 * Server only: reads env. The reader (./reader.ts) takes the keys as arguments.
 */

import { createHmac } from "node:crypto";
import {
	type NewStorageConnection,
	type StorageConnect,
	type StorageConnectContext,
	StorageConnectError,
} from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import { type AwsKeys, signAwsRequest } from "@/lib/storage/providers/sigv4";

const STS_HOST = "sts.amazonaws.com";
const ROLE_ARN = /^arn:aws(?:-us-gov|-cn)?:iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/;
const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/;
/** Re-assume a role when its temporary keys have less than this left. */
const ROLE_REFRESH_MS = 20 * 60_000;

type StoredKeys = { v: 1; kind: "keys"; accessKeyId: string; secretAccessKey: string };
type StoredRole = {
	v: 1;
	kind: "role";
	roleArn: string;
	/** The last assumed session, kept so every read does not call STS. */
	session?: { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: string };
};

function tag(xml: string, name: string): string | null {
	return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? null;
}

async function sts(
	keys: AwsKeys,
	query: Record<string, string>,
	doFetch: FetchLike,
): Promise<{ ok: boolean; status: number; xml: string }> {
	const signed = await signAwsRequest(keys, {
		method: "GET",
		host: STS_HOST,
		path: "/",
		query: { Version: "2011-06-15", ...query },
		region: "us-east-1",
		service: "sts",
	});
	const res = await doFetch(signed.url, { headers: signed.headers });
	return { ok: res.ok, status: res.status, xml: await res.text().catch(() => "") };
}

/** This install's own AWS identity for assuming roles; null when it is not set. */
function installKeys(env: Record<string, string | undefined> = process.env): AwsKeys | null {
	const accessKeyId = env.S3_CONNECT_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.S3_CONNECT_SECRET_ACCESS_KEY?.trim();
	return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : null;
}

let installAccount: { key: string; id: string } | null = null;

/** The AWS account a person's role must trust: S3_CONNECT_ACCOUNT_ID, else asked of STS once. */
async function installAccountId(keys: AwsKeys, doFetch: FetchLike): Promise<string | null> {
	const set = process.env.S3_CONNECT_ACCOUNT_ID?.trim();
	if (set && /^\d{12}$/.test(set)) return set;
	if (installAccount?.key === keys.accessKeyId) return installAccount.id;
	const who = await sts(keys, { Action: "GetCallerIdentity" }, doFetch).catch(() => null);
	const id = who?.ok ? tag(who.xml, "Account") : null;
	if (id) installAccount = { key: keys.accessKeyId, id };
	return id;
}

/**
 * The external ID a person's role must require: stable per account here, and
 * not guessable from the account's id, so one person cannot name another's role.
 */
export function s3ExternalId(userId: string, secret: string | undefined = process.env.GHL_SHARED_SECRET): string {
	if (!secret) throw new StorageConnectError("not_configured", "This site is missing the secret that S3 role connections need.");
	return `ae-${createHmac("sha256", secret).update(`s3-external-id:${userId}`).digest("hex").slice(0, 32)}`;
}

async function assumeRole(roleArn: string, ctx: StorageConnectContext): Promise<NonNullable<StoredRole["session"]>> {
	const keys = installKeys();
	if (!keys) throw new StorageConnectError("not_configured", "Connecting S3 with a role is not set up on this site. Use access keys.");
	const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
	const res = await sts(
		keys,
		{
			Action: "AssumeRole",
			RoleArn: roleArn,
			RoleSessionName: "action-editor",
			ExternalId: s3ExternalId(ctx.userId),
			DurationSeconds: "3600",
		},
		doFetch,
	);
	if (!res.ok) {
		const code = tag(res.xml, "Code") ?? "";
		if (res.status === 403 || code === "AccessDenied") {
			throw new StorageConnectError(
				"needs_reconnect",
				"AWS refused that role. Its trust policy must allow this site's AWS account with your external ID, exactly as shown.",
			);
		}
		throw new StorageConnectError("provider", `AWS could not assume that role (${res.status}${code ? ` ${code}` : ""}).`);
	}
	const accessKeyId = tag(res.xml, "AccessKeyId");
	const secretAccessKey = tag(res.xml, "SecretAccessKey");
	const sessionToken = tag(res.xml, "SessionToken");
	const expiresAt = tag(res.xml, "Expiration");
	if (!accessKeyId || !secretAccessKey || !sessionToken || !expiresAt) {
		throw new StorageConnectError("provider", "AWS answered the role request in a way this site does not understand.");
	}
	return { accessKeyId, secretAccessKey, sessionToken, expiresAt };
}

function text(input: Record<string, unknown>, key: string): string {
	const v = input[key];
	return typeof v === "string" ? v.trim() : "";
}

export const s3Connect: StorageConnect = {
	provider: "s3",

	async methods(ctx) {
		const keys = installKeys();
		const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
		const awsAccountId = keys && process.env.GHL_SHARED_SECRET ? await installAccountId(keys, doFetch) : null;
		return [
			{ id: "keys", available: true },
			awsAccountId
				? { id: "role", available: true, trust: { awsAccountId, externalId: s3ExternalId(ctx.userId) } }
				: { id: "role", available: false },
		];
	},

	async fromInput(input, ctx): Promise<NewStorageConnection> {
		const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
		const name = text(input, "name").slice(0, 80);

		if (input.method === "role") {
			const roleArn = text(input, "roleArn");
			if (!ROLE_ARN.test(roleArn)) {
				throw new StorageConnectError("invalid", "That is not a role ARN. It looks like arn:aws:iam::123456789012:role/Name.");
			}
			let session: NonNullable<StoredRole["session"]>;
			try {
				session = await assumeRole(roleArn, { ...ctx, fetch: doFetch });
			} catch (e) {
				// A role that cannot be assumed was never connected: say what to fix, not "reconnect".
				if (e instanceof StorageConnectError && e.code === "needs_reconnect") throw new StorageConnectError("invalid", e.message);
				throw e;
			}
			const stored: StoredRole = { v: 1, kind: "role", roleArn, session };
			return {
				accountId: roleArn,
				displayName: name || `${roleArn.split("/").pop()} (${roleArn.match(ROLE_ARN)?.[1]})`,
				method: "role",
				stored,
				scopes: [],
			};
		}

		const accessKeyId = text(input, "accessKeyId");
		const secretAccessKey = text(input, "secretAccessKey");
		if (!ACCESS_KEY_ID.test(accessKeyId) || !secretAccessKey || secretAccessKey.length > 256) {
			throw new StorageConnectError("invalid", "Enter the access key ID and its secret access key.");
		}
		if (accessKeyId.startsWith("ASIA")) {
			throw new StorageConnectError(
				"invalid",
				"That is a temporary access key, which stops working within hours. Use an IAM user's access key, or connect a role.",
			);
		}
		const who = await sts({ accessKeyId, secretAccessKey }, { Action: "GetCallerIdentity" }, doFetch);
		if (!who.ok) {
			if (who.status === 403) throw new StorageConnectError("invalid", "AWS does not accept that access key and secret.");
			throw new StorageConnectError("provider", `AWS could not check those keys (${who.status}).`);
		}
		const arn = tag(who.xml, "Arn") ?? "";
		const account = tag(who.xml, "Account") ?? "";
		const stored: StoredKeys = { v: 1, kind: "keys", accessKeyId, secretAccessKey };
		return {
			accountId: accessKeyId,
			displayName: name || [arn.split(":").pop(), account && `(${account})`].filter(Boolean).join(" ") || accessKeyId,
			method: "keys",
			stored,
			scopes: [],
		};
	},

	async credentials(stored, ctx) {
		const s = stored as StoredKeys | StoredRole | null;
		if (s?.kind === "keys" && s.accessKeyId && s.secretAccessKey) {
			return { creds: { s3: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey } } };
		}
		if (s?.kind === "role" && s.roleArn) {
			const live = s.session && new Date(s.session.expiresAt).getTime() - Date.now() > ROLE_REFRESH_MS ? s.session : null;
			const session = live ?? (await assumeRole(s.roleArn, ctx));
			const { expiresAt: _expiresAt, ...keys } = session;
			return { creds: { s3: keys }, ...(live ? {} : { stored: { ...s, session } satisfies StoredRole }) };
		}
		throw new StorageConnectError("needs_reconnect", "This S3 connection can no longer be read. Connect it again.");
	},
};
