/**
 * One call to the studio Space (lib/compute/hf-studio.ts) sent with a person's own Hugging Face
 * sign-in, which never leaves our server. Two callers:
 *
 * - the tab, through POST /api/compute/huggingface/studio (app/api/compute/huggingface/studio/route.ts);
 * - the person's own Docker Space, through POST /api/worker/studio-edit, for a set room's wall photo
 *   fixes on their ZeroGPU minutes while the Space runs Blender. The token never reaches that Space either: it reads each answer from the studio's
 *   queue stream, which needs none.
 *
 * Server only.
 */

import { HF_STUDIO_ORIGIN, type HfStudioFn, hfKeepBucketFrom, studioFnsCache, studioJoinBody, studioQueueUrl, studioSessionHash } from "@/lib/compute/hf-studio";
import { savedJobsBucket } from "@/lib/compute/hf-saved-jobs";
import { getComputeSecrets, listAllComputeConnections, setHfKeepCopy } from "@/lib/compute/store";
import { keyRefFor, sharedBucketAllowed } from "@/lib/keys/shares";
import { huggingFaceClientId } from "@/lib/site/manifest";
import { refreshSiteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";

/** A person's Hugging Face sign-in as the studio calls need it. */
export interface HfStudioConnection {
	token: string;
	/** Where each job is saved before it starts ("Keep a copy"), when there is one. */
	bucket: string | null;
	/** The bucket's name stays when keeping is turned off, so its jobs can still be opened. */
	savedBucket: string | null;
	/** Another person's sign-in, shared with the account: its GPU minutes, and their bucket when they added it. */
	shared?: true;
}

/** The account's own working Hugging Face sign-in (`connection`: which one, else the one in use), or null: for its bucket and its saved jobs. */
export async function hfStudioConnection(userId: string, connection: string | null = null): Promise<HfStudioConnection | null> {
	await refreshSiteSettings();
	const found = await getComputeSecrets(getServiceSupabase(), userId, "huggingface", { hfClientId: huggingFaceClientId(), connection });
	const token = found?.secrets.accessToken ?? found?.secrets.token;
	return typeof token === "string" && token ? { token, bucket: hfKeepBucketFrom(found?.fields), savedBucket: savedJobsBucket(found?.fields) } : null;
}

/** The Hugging Face account a Space's address belongs to, among these names: "ann" for https://ann-editor.hf.space. */
export function spaceAccountOf(url: string, names: readonly string[]): string | null {
	const at = /^https:\/\/huggingface\.co\/spaces\/([^/]+)\//i.exec(url)?.[1]?.toLowerCase();
	const host = /^https:\/\/([^./]+)\.hf\.space/i.exec(url)?.[1]?.toLowerCase();
	const slug = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-");
	// The longest name that fits: "ann-b" before "ann" for ann-b-editor.hf.space.
	return [...names].sort((a, b) => b.length - a.length).find((n) => (at ? n.toLowerCase() === at : !!host && host.startsWith(`${slug(n)}-`))) ?? null;
}

/**
 * The sign-in that opens a person's own Space: the one of the account the Space is in, whichever
 * Hugging Face key their jobs run on now; else the one in use.
 */
export async function hfSpaceSignIn(userId: string, spaceUrl: string | null): Promise<string | null> {
	const mine = (await listAllComputeConnections(getServiceSupabase(), userId)).filter((c) => c.provider === "huggingface" && c.status !== "needs_reconnect");
	const account = spaceUrl ? spaceAccountOf(spaceUrl, mine.flatMap((c) => (c.account?.name ? [c.account.name] : []))) : null;
	const its = account ? (mine.find((c) => c.inUse && c.account?.name === account) ?? mine.find((c) => c.account?.name === account)) : null;
	return (await hfStudioConnection(userId, its?.connection ?? null))?.token ?? null;
}

/**
 * The sign-in the account's generation jobs run on: a shared one it uses (lib/keys/shares.ts), else
 * its own. A shared one saves nothing in its owner's bucket and cannot open what is there, unless the
 * owner added the bucket to the share; the result goes to the library of the person who asked either way.
 */
export async function hfWorkConnection(userId: string): Promise<HfStudioConnection | null> {
	const db = getServiceSupabase();
	const { ownerId, connection: which } = await keyRefFor(db, userId, "huggingface");
	const connection = await hfStudioConnection(ownerId, which);
	if (!connection || ownerId === userId) return connection;
	return (await sharedBucketAllowed(db, userId, ownerId)) ? { ...connection, shared: true } : { token: connection.token, bucket: null, savedBucket: null, shared: true };
}

/** A refusal with the words to show and the status to answer with. */
export class HfStudioCallError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
	}
}

/**
 * Storage before generation: every job is written to the person's bucket before it starts. No bucket
 * yet (a sign-in from before this rule, or one whose saving stopped): one try to make it, else no start.
 * A shared sign-in: its owner's bucket when they added it and keep copies there, else null. None is made.
 */
export async function ensureStudioBucket(userId: string, connection: HfStudioConnection): Promise<string | null> {
	if (connection.shared) return connection.bucket;
	if (connection.bucket) return connection.bucket;
	const made = await setHfKeepCopy(getServiceSupabase(), userId, true, { hfClientId: huggingFaceClientId() }).catch((err: unknown) => ({
		ok: false as const,
		message: err instanceof Error ? err.message : "the bucket could not be made",
	}));
	if (!made.ok || !made.bucket) {
		throw new HfStudioCallError(
			`Hugging Face jobs are saved to a private bucket of yours before they start, and there is none yet (${made.ok ? "no bucket" : made.message}). Open Settings → My GPU → Connections and press Make my bucket.`,
			409,
			"no_bucket",
		);
	}
	connection.bucket = made.bucket;
	return made.bucket;
}

/** The studio functions' numbers, kept between requests (lib/compute/hf-studio.ts studioFnsCache). */
const studioFns = studioFnsCache();

/**
 * Joins the studio's queue with the call on a session of its own; the caller reads the answer for
 * `eventId` at `answerUrl` (that session's stream, which says why a call failed).
 */
export async function sendStudioCall(token: string, fn: HfStudioFn, data: unknown[]): Promise<{ answerUrl: string; eventId: string }> {
	const fns = await studioFns((url, init) => fetch(url, init), AbortSignal.timeout(30_000)).catch((err: unknown) => err as Error);
	if (fns instanceof Error) throw new HfStudioCallError(fns.message || "The Hugging Face studio did not answer. Try again in a minute.", 502);
	const sessionHash = studioSessionHash();
	const res = await fetch(`${HF_STUDIO_ORIGIN}/gradio_api/queue/join`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(studioJoinBody(fns, fn, data, sessionHash)),
		signal: AbortSignal.timeout(60_000),
	}).catch(() => null);
	if (!res) throw new HfStudioCallError("The Hugging Face studio did not answer. Try again in a minute.", 502);
	const answer = (await res.json().catch(() => null)) as { event_id?: unknown; detail?: unknown } | null;
	if (!res.ok || typeof answer?.event_id !== "string") {
		const detail = typeof answer?.detail === "string" && answer.detail ? ` (${answer.detail})` : "";
		throw new HfStudioCallError(`The Hugging Face studio answered ${res.status}${detail}. It may be starting up: try again in a minute.`, 502);
	}
	return { answerUrl: studioQueueUrl(sessionHash), eventId: answer.event_id };
}
