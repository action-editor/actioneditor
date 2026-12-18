/**
 * "Open a saved job" from the editor (lib/compute/hf-saved-jobs.ts): the jobs the studio Space kept in
 * the person's Hugging Face bucket, listed and brought back into the library.
 *
 * A connection on the account: our server lists the bucket and hands out each file's short-lived
 * address, so the token stays there. One kept in this browser (a guest's): the tab reads the bucket
 * itself with the token in the key vault.
 */

import { listDeviceComputeConnections } from "@/lib/compute/device";
import {
	listSavedJobs,
	readSavedFile,
	type SavedJob,
	type SavedJobDetails,
	savedJobDetails,
	savedJobResults,
	savedJobsBucket,
} from "@/lib/compute/hf-saved-jobs";
import { hfDeviceToken, hfStudioWay, studioPost } from "./hf-studio-runner";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", wav: "audio/wav", mp3: "audio/mpeg", srt: "application/x-subrip" };

function fileFor(blob: Blob, path: string): File {
	const name = path.split("/").pop() || "saved";
	const ext = name.split(".").pop()?.toLowerCase() ?? "";
	return new File([blob], name, { type: TYPES[ext] ?? (blob.type || "application/octet-stream") });
}

async function deviceBucket(): Promise<{ token: string; bucket: string }> {
	const bucket = savedJobsBucket(listDeviceComputeConnections().find((c) => c.provider === "huggingface")?.fields);
	if (!bucket) throw new Error("No bucket yet: press Make my bucket on the Hugging Face card (Settings → My GPU → Connections).");
	return { token: await hfDeviceToken(), bucket };
}

async function way(fetchImpl: FetchLike) {
	const w = await hfStudioWay(fetchImpl);
	if (!w) throw new Error("Connect Hugging Face in Settings → My GPU → Connections.");
	return w;
}

/** The saved jobs, newest first; with `id` (a job id, folder or link), only that job. */
export async function listHfSavedJobs(
	id?: string | null,
	fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<{ bucket: string; jobs: SavedJob[] }> {
	if ((await way(fetchImpl)) === "account") return studioPost(fetchImpl, { op: "saved", ...(id ? { id } : {}) });
	const { token, bucket } = await deviceBucket();
	return { bucket, jobs: await listSavedJobs({ token, bucket, id }, fetchImpl as typeof fetch) };
}

/** One saved job: what it was (title, settings) and its finished results (every output with `all`) as files. */
export async function openHfSavedJob(
	folder: string,
	opts: { all?: boolean } = {},
	fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<{ bucket: string; job: SavedJob; details: SavedJobDetails; files: File[] }> {
	if ((await way(fetchImpl)) === "account") {
		const got = await studioPost<{ bucket: string; job: SavedJob; details: SavedJobDetails; files: Array<{ path: string; url: string }> }>(fetchImpl, {
			op: "savedJob",
			folder,
			...(opts.all ? { all: true } : {}),
		});
		const files: File[] = [];
		for (const f of got.files) {
			const res = await fetchImpl(f.url);
			if (!res.ok) throw new Error(`Hugging Face did not send ${f.path.split("/").pop()} (${res.status}).`);
			files.push(fileFor(await res.blob(), f.path));
		}
		return { bucket: got.bucket, job: got.job, details: got.details, files };
	}
	const { token, bucket } = await deviceBucket();
	const f = fetchImpl as typeof fetch;
	const [job] = await listSavedJobs({ token, bucket, id: folder }, f);
	if (!job) throw new Error("That job is not in your bucket.");
	const text = (path: string) => readSavedFile({ token, bucket, path }, f).then((b) => b.text()).catch(() => null);
	const [jobJson, settingsJson] = await Promise.all([text(`${job.folder}/job.json`), job.hasSettings ? text(`${job.folder}/settings.json`) : null]);
	const files: File[] = [];
	for (const path of opts.all ? job.outputs : savedJobResults(job)) files.push(fileFor(await readSavedFile({ token, bucket, path }, f), path));
	return { bucket, job, details: savedJobDetails(jobJson, settingsJson, job.inputs), files };
}
