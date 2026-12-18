/**
 * "Open a saved job": the jobs the studio Space kept in a person's Hugging Face bucket ("Keep a copy",
 * lib/compute/hf-studio.ts), read back with the person's own token.
 *
 * The Space saves each job in a folder `YYYY-MM-DD/HHMMSS-<kind>-<job id>/` with `job.json` (kind, state,
 * title, GPU seconds), `settings.json` (what it was asked), `inputs/` and `outputs/`. The Space itself
 * forgets a job when it ends (and deletes its files an hour later), so the folder is what lasts, and a
 * job id finds it by the folder's end.
 *
 * Both hosts answer our sites (tested 2026-12-10): the Hub's bucket API, and the file host a download
 * is sent on to (any origin). Our server uses this for a connection on the account (the token stays
 * there; the tab gets each file's short-lived address); the tab uses it for one kept in the browser.
 */

const HUB = "https://huggingface.co";
const MAX_PAGES = 20;
const FOLDER = /^(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})-([a-z]+)-([A-Za-z0-9_-]{4,64})$/;

type FetchLike = typeof fetch;

/** One saved job, from its folder's files. */
export interface SavedJob {
	/** `2026-12-10/110129-edit-72398b14e7` */
	folder: string;
	/** The Space's job id. */
	id: string;
	/** image, edit, video, talk or interview. */
	kind: string;
	/** When it started (UTC), from the folder's name. */
	startedAt: string;
	/** Paths in the bucket. */
	outputs: string[];
	inputs: string[];
	hasSettings: boolean;
}

/** What job.json and settings.json say. */
export interface SavedJobDetails {
	title: string;
	state: string;
	gpuSeconds: number | null;
	settings: Record<string, unknown> | null;
}

/** A bucket id as the connection keeps it ("user/name"), or null. */
export function savedJobsBucket(fields: Record<string, string> | null | undefined): string | null {
	const bucket = (fields?.bucket ?? "").trim();
	return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(bucket) ? bucket : null;
}

/** A job id or a folder as a person may paste it: the id, the folder or a link to it. */
export function savedJobQuery(raw: string): string {
	const s = raw.trim().replace(/\/+$/, "");
	const last = s.split("/").pop() ?? "";
	const m = /^\d{6}-[a-z]+-([A-Za-z0-9_-]{4,64})$/.exec(last);
	return m ? m[1] : last;
}

/** The bucket's files grouped into jobs, newest first. Files outside a job folder are left out. */
export function groupSavedJobs(entries: ReadonlyArray<{ type?: string; path?: string }>): SavedJob[] {
	const jobs = new Map<string, SavedJob>();
	for (const entry of entries) {
		if (entry.type && entry.type !== "file") continue;
		const path = entry.path ?? "";
		const parts = path.split("/");
		if (parts.length < 3) continue;
		const folder = `${parts[0]}/${parts[1]}`;
		const m = FOLDER.exec(folder);
		if (!m) continue;
		let job = jobs.get(folder);
		if (!job) {
			job = { folder, id: m[6], kind: m[5], startedAt: `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`, outputs: [], inputs: [], hasSettings: false };
			jobs.set(folder, job);
		}
		const rest = parts.slice(2).join("/");
		if (rest.startsWith("outputs/")) job.outputs.push(path);
		else if (rest.startsWith("inputs/")) job.inputs.push(path);
		else if (rest === "settings.json") job.hasSettings = true;
	}
	return [...jobs.values()].sort((a, b) => (a.folder < b.folder ? 1 : a.folder > b.folder ? -1 : 0));
}

function bucketUrl(bucket: string, tail: string): string {
	const [ns, name] = bucket.split("/");
	return `${HUB}/api/buckets/${encodeURIComponent(ns)}/${encodeURIComponent(name)}${tail}`;
}

/** The next page's address from a Link header, or null. */
function nextLink(header: string | null): string | null {
	const m = header ? /<([^>]+)>\s*;\s*rel="next"/.exec(header) : null;
	return m && m[1].startsWith(`${HUB}/`) ? m[1] : null;
}

export class SavedJobsError extends Error {}

/** The saved jobs in a bucket, newest first; with `id`, only the job with that id (or folder). */
export async function listSavedJobs(
	opts: { token: string; bucket: string; id?: string | null },
	fetchImpl: FetchLike = fetch,
): Promise<SavedJob[]> {
	const headers = { authorization: `Bearer ${opts.token}` };
	const entries: Array<{ type?: string; path?: string }> = [];
	let url: string | null = `${bucketUrl(opts.bucket, "/tree")}?recursive=true`;
	for (let page = 0; url && page < MAX_PAGES; page++) {
		const res: Response | null = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) }).catch(() => null);
		if (!res) throw new SavedJobsError("Hugging Face did not answer. Try again in a minute.");
		if (res.status === 401 || res.status === 403 || res.status === 404) {
			throw new SavedJobsError(`This Hugging Face sign-in cannot read ${opts.bucket} (${res.status}). Connect Hugging Face again.`);
		}
		if (!res.ok) throw new SavedJobsError(`Hugging Face answered ${res.status} while listing ${opts.bucket}.`);
		const body = (await res.json().catch(() => null)) as unknown;
		if (Array.isArray(body)) entries.push(...(body as Array<{ type?: string; path?: string }>));
		url = nextLink(res.headers.get("link"));
	}
	const jobs = groupSavedJobs(entries);
	if (!opts.id) return jobs;
	const want = savedJobQuery(opts.id);
	return jobs.filter((j) => j.id === want || j.folder === opts.id?.trim());
}

/** Where a bucket file downloads from. */
export function savedFileUrl(bucket: string, path: string): string {
	return `${HUB}/buckets/${bucket}/resolve/${encodeURIComponent(path)}`;
}

/**
 * A file's short-lived address on Hugging Face's file host, so a tab can download it without the
 * token (our server, for a connection on the account).
 */
export async function savedFileLink(opts: { token: string; bucket: string; path: string }, fetchImpl: FetchLike = fetch): Promise<string> {
	const res = await fetchImpl(savedFileUrl(opts.bucket, opts.path), {
		headers: { authorization: `Bearer ${opts.token}` },
		redirect: "manual",
		signal: AbortSignal.timeout(30_000),
	}).catch(() => null);
	const to = res?.headers.get("location");
	if (res && res.status >= 300 && res.status < 400 && to && /^https:\/\//.test(to)) return to;
	throw new SavedJobsError(`Hugging Face did not hand out ${opts.path.split("/").pop()} (${res?.status ?? "no answer"}).`);
}

/** A file's bytes, read with the token (the tab, for a connection kept in the browser). */
export async function readSavedFile(opts: { token: string; bucket: string; path: string }, fetchImpl: FetchLike = fetch): Promise<Blob> {
	const res = await fetchImpl(savedFileUrl(opts.bucket, opts.path), { headers: { authorization: `Bearer ${opts.token}` } }).catch(() => null);
	if (!res?.ok) throw new SavedJobsError(`Hugging Face did not send ${opts.path.split("/").pop()} (${res?.status ?? "no answer"}).`);
	return res.blob();
}

/**
 * The finished results among a job's outputs: a video's joined clip, an interview's joined clip, a
 * talking scene's last piece (the Space names them so). Pictures made along the way (an interview's
 * people and place, a video's pieces) stay out. Pictures from image and edit jobs are all results;
 * a job with none of the names keeps everything.
 */
export function savedJobResults(job: Pick<SavedJob, "kind" | "outputs">): string[] {
	const name = (p: string) => p.split("/").pop() ?? "";
	const pick = (re: RegExp) => job.outputs.filter((p) => re.test(name(p)));
	let found: string[] = [];
	if (job.kind === "video") found = pick(/_video_v\d+\.mp4$/);
	else if (job.kind === "interview") found = pick(/_interview_(\d+|kept)\.mp4$/);
	else if (job.kind === "talk") {
		const piece = (p: string) => Number(/_c(\d+)_video_\d+_\.mp4$/.exec(name(p))?.[1] ?? -1);
		const last = Math.max(-1, ...job.outputs.map(piece));
		found = last >= 0 ? job.outputs.filter((p) => piece(p) === last) : [];
	}
	return found.length > 0 ? found : [...job.outputs];
}

/** job.json and settings.json, as text, into what the editor shows. */
export function savedJobDetails(jobJson: string | null, settingsJson: string | null, inputs: readonly string[] = []): SavedJobDetails {
	const parse = (s: string | null): Record<string, unknown> | null => {
		if (!s) return null;
		try {
			const v = JSON.parse(s) as unknown;
			return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
		} catch {
			return null;
		}
	};
	const job = parse(jobJson) ?? {};
	const settings = parse(settingsJson);
	// Where the Space saved, and links that only lasted the hour of the job, say nothing now.
	if (settings) {
		for (const key of ["save", "save_inputs", "save_settings", "bucket"]) delete settings[key];
		// Links to the Space's upload folder died with the job: name the copy in inputs/ instead.
		const swap = (v: unknown): unknown => {
			if (Array.isArray(v)) return v.map(swap).filter((x) => x !== undefined);
			if (typeof v !== "string" || !/\/gradio_api\/file=/.test(v)) return v;
			const base = v.split("/").pop() ?? "";
			return inputs.find((p) => base && (p.split("/").pop() ?? "").replace(/^\d+-/, "") === base);
		};
		for (const key of Object.keys(settings)) {
			const v = swap(settings[key]);
			if (v === undefined) delete settings[key];
			else settings[key] = v;
		}
	}
	return {
		title: typeof job.title === "string" ? job.title : "",
		state: typeof job.state === "string" ? job.state : "",
		gpuSeconds: typeof job.gpu_seconds === "number" ? job.gpu_seconds : null,
		settings,
	};
}
