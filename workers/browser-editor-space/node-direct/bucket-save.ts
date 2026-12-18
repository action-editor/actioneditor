/**
 * `bucket_save`: a node-link tool that writes a job's files into the sender's
 * own Hugging Face bucket, in the same layout the studio Space keeps
 * (lib/compute/hf-saved-jobs.ts), so "Open a saved job" lists a render too:
 *
 *   YYYY-MM-DD/HHMMSS-<kind>-<id>/job.json        what the job is and how it ended
 *                                  settings.json   what it was asked
 *                                  outputs/<name>  its results
 *
 * The browser calls it twice around a render (services/space-render.ts): once
 * before, with job.json and settings.json, which also proves the bucket can be
 * written (no render starts when it cannot); once after, with the video (a
 * blob this Space already holds, named nl-blob:<sha>) and the finished job.json.
 *
 * The token is the sender's own Hugging Face sign-in, sent signed to this, its
 * own Space. It is used for this job only and taken out of the stored job when
 * the job ends. Writes go through Hugging Face's own library (buckets take Xet
 * uploads only), installed in the image (Dockerfile, AE_HF_HUB_PATH).
 */

import fs from "node:fs";
import { BLOB_ARG } from "../../../lib/node-link/blob-args";
import type { ToolContext, ToolFn } from "../../../lib/node-link/node";
import { bucketId } from "./panel/hub-bucket";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HubUpload {
	uploadFile(params: { repo: { type: "bucket"; name: string }; accessToken: string; file: { path: string; content: Blob } }): Promise<unknown>;
}

const HUB = "https://huggingface.co";
/** A job's folder, as lib/compute/hf-saved-jobs.ts reads it back. */
export const JOB_FOLDER = /^\d{4}-\d{2}-\d{2}\/\d{6}-[a-z]+-[A-Za-z0-9_-]{4,64}$/;
/** What may be written inside it. */
const FILE_PATH = /^(?:job\.json|settings\.json|outputs\/[^/\\]{1,200})$/;
const MAX_TEXT = 1024 * 1024;

export interface BucketFile {
	path: string;
	/** A small file's text (job.json, settings.json). */
	text?: string;
	/** A file this Space holds: nl-blob:<sha>. */
	blob?: string;
	mime?: string;
}

export interface BucketSaveArgs {
	token: string;
	bucket: string;
	folder: string;
	files: BucketFile[];
}

export class BucketSaveError extends Error {}

/** The arguments, checked; throws a BucketSaveError saying what is wrong. */
export function parseBucketSaveArgs(raw: Record<string, unknown>): BucketSaveArgs {
	const token = typeof raw.token === "string" ? raw.token.trim() : "";
	if (!/^hf_[A-Za-z0-9_-]{10,}$|^[A-Za-z0-9._-]{20,}$/.test(token)) throw new BucketSaveError("No Hugging Face sign-in came with this job.");
	const bucket = typeof raw.bucket === "string" ? bucketId(raw.bucket) : null;
	if (!bucket) throw new BucketSaveError("The bucket must be named owner/name.");
	const folder = typeof raw.folder === "string" ? raw.folder : "";
	if (!JOB_FOLDER.test(folder)) throw new BucketSaveError("The job folder is not YYYY-MM-DD/HHMMSS-<kind>-<id>.");
	if (!Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > 20) throw new BucketSaveError("Name 1 to 20 files to save.");
	const files: BucketFile[] = raw.files.map((f) => {
		const o = (f ?? {}) as Record<string, unknown>;
		const p = typeof o.path === "string" ? o.path : "";
		if (!FILE_PATH.test(p) || p.includes("..")) throw new BucketSaveError(`${p || "A file"} is not job.json, settings.json or outputs/<name>.`);
		const text = typeof o.text === "string" ? o.text : undefined;
		const blob = typeof o.blob === "string" ? o.blob : undefined;
		if ((text === undefined) === (blob === undefined)) throw new BucketSaveError(`${p}: give its text or its blob, one of them.`);
		if (text !== undefined && text.length > MAX_TEXT) throw new BucketSaveError(`${p} is too long.`);
		if (blob !== undefined && !BLOB_ARG.test(blob)) throw new BucketSaveError(`${p}: the blob must be nl-blob:<sha256>.`);
		return { path: p, ...(text !== undefined ? { text } : {}), ...(blob !== undefined ? { blob } : {}), ...(typeof o.mime === "string" ? { mime: o.mime.slice(0, 100) } : {}) };
	});
	return { token, bucket, folder, files };
}

/** An upload error, in words that say what to do. */
function explain(e: unknown, bucket: string): Error {
	const m = e instanceof Error ? e.message : String(e);
	if (/\b401\b|unauthori[sz]ed|invalid credentials/i.test(m)) return new BucketSaveError("Your Hugging Face sign-in has ended. Sign in again in Settings → My GPU → Connections.");
	if (/\b403\b|forbidden|permission/i.test(m)) return new BucketSaveError(`Your Hugging Face sign-in may not write to ${bucket}.`);
	if (/\b404\b|not found/i.test(m)) return new BucketSaveError(`Hugging Face has no bucket ${bucket}. Press Make my bucket on the Hugging Face card.`);
	return new BucketSaveError(`Saving to ${bucket} failed: ${m.slice(0, 300)}`);
}

export function bucketSaveTool(deps: {
	/** The file a held blob is kept in (FileBlobStore.pathOf). */
	pathOf: (sha: string) => string;
	/** Takes the token out of the stored job once it ends. */
	forgetToken: (jobId: string) => void;
	hub: () => Promise<HubUpload>;
	fetch?: FetchLike;
	log?: (line: string) => void;
}): ToolFn {
	const doFetch: FetchLike = deps.fetch ?? ((i, init) => fetch(i, init));
	return async (ctx: ToolContext) => {
		try {
			const args = parseBucketSaveArgs(ctx.args);
			const auth = { authorization: `Bearer ${args.token}` };
			ctx.progress(0, `Checking ${args.bucket}.`);
			const info = await doFetch(`${HUB}/api/buckets/${args.bucket}`, { headers: auth, signal: ctx.signal }).catch((e) => {
				throw new BucketSaveError(`Hugging Face did not answer (${e instanceof Error ? e.message : String(e)}).`);
			});
			if (info.status === 401) throw explain(new Error("401"), args.bucket);
			if (info.status === 404 || info.status === 403) throw explain(new Error(String(info.status)), args.bucket);
			if (!info.ok) throw new BucketSaveError(`Hugging Face answered ${info.status} for ${args.bucket}.`);
			const hub = await deps.hub();
			const saved: { path: string; size: number }[] = [];
			for (const [i, f] of args.files.entries()) {
				ctx.progress(Math.round((i / args.files.length) * 100), `Saving ${f.path} to ${args.bucket}.`);
				let content: Blob;
				if (f.text !== undefined) content = new Blob([f.text], { type: f.mime ?? "application/json" });
				else {
					const sha = BLOB_ARG.exec(f.blob as string)?.[1] ?? "";
					const file = deps.pathOf(sha);
					if (!fs.existsSync(file)) throw new BucketSaveError(`${f.path}: this Space does not hold that file.`);
					const type = f.mime ?? "application/octet-stream";
					content = typeof fs.openAsBlob === "function" ? await fs.openAsBlob(file, { type }) : new Blob([fs.readFileSync(file)], { type });
				}
				try {
					await hub.uploadFile({ repo: { type: "bucket", name: args.bucket }, accessToken: args.token, file: { path: `${args.folder}/${f.path}`, content } });
				} catch (e) {
					throw explain(e, args.bucket);
				}
				saved.push({ path: `${args.folder}/${f.path}`, size: content.size });
			}
			ctx.progress(100, `Saved to ${args.bucket}.`);
			deps.log?.(`bucket_save: ${saved.length} file(s) to ${args.bucket}/${args.folder}`);
			return { bucket: args.bucket, folder: args.folder, saved };
		} finally {
			deps.forgetToken(ctx.jobId);
		}
	};
}
