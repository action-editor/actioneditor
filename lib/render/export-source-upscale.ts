/**
 * Server side of "make this footage sharp before exporting it at 4K".
 *
 * The editor runs entirely in the tab, but Real-ESRGAN does not — it lives on a
 * Clore/Salad box behind `editor_upscale_video`, and the browser relay
 * explicitly skips that tool. So the export dialog cannot just call the engine;
 * it posts here, gets a `jobId`, and polls `/api/mcp/jobs/:jobId` the same way
 * mesh generation and AI scene animation already do.
 */

import { fleetHasComfyFeature } from "@/lib/fleet/features";
import { loadMachinesFor } from "@/lib/fleet/registry";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";

export const UPSCALE_BOX_NOT_READY =
	"No GPU box has the Real-ESRGAN (realesrgan) bundle ready yet. Export will still run, using the softer per-frame enhance instead.";

export interface SourceUpscaleJob {
	status: "running" | "done";
	jobId?: string;
	url?: string | null;
	width?: number | null;
	height?: number | null;
}

export function parseUpscaleSourceUrl(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error("video is required");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error("video must be an http(s) URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		// Real-ESRGAN runs on another machine and fetches the bytes itself, so an
		// IndexedDB blob or a `blob:` URL is unreachable. The caller has to
		// extract-and-upload first.
		throw new Error("video must be an http(s) URL the worker can fetch");
	}
	return parsed.toString();
}

export function parseUpscaleScale(raw: unknown): 2 | 4 {
	return raw === 4 ? 4 : 2;
}

/** Is a box that takes this person's work able to run the upscale today? */
export async function fleetCanUpscale(userId: string): Promise<boolean> {
	try {
		const machines = await loadMachinesFor(getServiceSupabase(), userId);
		return fleetHasComfyFeature(machines, "comfy_upscale");
	} catch {
		return false;
	}
}

export async function startSourceUpscale(opts: {
	userId: string;
	video: unknown;
	scale?: unknown;
	model?: unknown;
	kind?: "video" | "image";
}): Promise<SourceUpscaleJob> {
	const video = parseUpscaleSourceUrl(opts.video);
	const scale = parseUpscaleScale(opts.scale);
	const args: Record<string, unknown> = {
		preferContainer: true,
		scale,
		...(opts.kind === "image" ? { image: video } : { video }),
		...(typeof opts.model === "string" && opts.model
			? { model: opts.model }
			: {}),
	};

	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_upscale_video",
		args,
		handoff: true,
	});

	if (
		result &&
		typeof result === "object" &&
		(result as Record<string, unknown>).status === "running"
	) {
		const row = result as Record<string, unknown>;
		return { status: "running", jobId: String(row.jobId ?? "") };
	}

	const row = (result ?? {}) as Record<string, unknown>;
	return {
		status: "done",
		url: typeof row.url === "string" ? row.url : null,
		width: typeof row.width === "number" ? row.width : null,
		height: typeof row.height === "number" ? row.height : null,
	};
}

export function upscaleHttpStatus(err: unknown): number {
	if (err instanceof McpToolError) return err.status;
	return 400;
}
