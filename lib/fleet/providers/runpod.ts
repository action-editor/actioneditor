/**
 * RunPod REST v2 (https://api.runpod.io/v2), called with the *user's* API key:
 * the pod is theirs and RunPod bills them. Only what own-cloud machines need:
 * create a pod from our image, start, stop, read, terminate.
 *
 * Field names follow RunPod's v2 OpenAPI spec as read on 2026-12-04.
 *
 * Server only.
 */

export const RUNPOD_API_BASE = "https://api.runpod.io/v2";

export type RunpodPodStatus =
	| "PROVISIONING"
	| "STARTING"
	| "RUNNING"
	| "EXITED"
	| "ERROR"
	| "TERMINATED";

export interface RunpodPod {
	id: string;
	name?: string;
	status?: RunpodPodStatus | string;
	gpu?: { id?: string; count?: number } | null;
	cost?: number | null;
}

/** GPUs a user can pick. The browser-editor image wants 12 GB+ for the 9B tier. */
export const RUNPOD_GPU_CHOICES = [
	{ id: "NVIDIA GeForce RTX 3090", label: "RTX 3090 (24 GB)" },
	{ id: "NVIDIA GeForce RTX 4090", label: "RTX 4090 (24 GB)" },
	{ id: "NVIDIA L4", label: "L4 (24 GB)" },
] as const;

export function isRunpodGpuChoice(id: unknown): id is string {
	return typeof id === "string" && RUNPOD_GPU_CHOICES.some((g) => g.id === id);
}

export class RunpodError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

type FetchLike = typeof fetch;

export class RunpodClient {
	constructor(
		private readonly apiKey: string,
		private readonly fetchImpl: FetchLike = fetch,
	) {}

	private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		const res = await this.fetchImpl(`${RUNPOD_API_BASE}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${this.apiKey}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(20_000),
		});
		if (res.status === 204) return undefined as T;
		const text = await res.text();
		if (!res.ok) {
			let msg = text.slice(0, 300);
			try {
				const j = JSON.parse(text) as { error?: unknown; message?: unknown };
				msg = String(j.error ?? j.message ?? msg);
			} catch {}
			if (res.status === 401 || res.status === 403) {
				throw new RunpodError("RunPod did not accept that API key.", res.status);
			}
			throw new RunpodError(`RunPod: ${msg || res.statusText}`, res.status);
		}
		return (text ? JSON.parse(text) : undefined) as T;
	}

	createPod(input: {
		name: string;
		image: string;
		gpuId: string;
		env: Record<string, string>;
		diskGb?: number;
	}): Promise<RunpodPod> {
		return this.call<RunpodPod>("POST", "/pods", {
			name: input.name,
			image: input.image,
			gpu: { id: input.gpuId, count: 1 },
			cloud: "COMMUNITY",
			disk: input.diskGb ?? 60,
			env: input.env,
		});
	}

	getPod(id: string): Promise<RunpodPod> {
		return this.call<RunpodPod>("GET", `/pods/${encodeURIComponent(id)}`);
	}

	action(id: string, action: "start" | "stop" | "terminate"): Promise<RunpodPod | undefined> {
		return this.call<RunpodPod | undefined>("POST", `/pods/${encodeURIComponent(id)}/action`, {
			action,
		});
	}
}

/** A stopped pod can be started; one already starting or running needs nothing. */
export function runpodNeedsStart(status: string | null | undefined): boolean {
	return status === "EXITED" || status === "ERROR";
}
