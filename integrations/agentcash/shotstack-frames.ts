/**
 * Frame extract helpers — match still output geometry to the parent render.
 */

export type FrameOutputSpec = {
	resolution?: string;
	aspectRatio?: string;
	size?: { width: number; height: number };
};

/** Pull resolution / aspectRatio / size from a ShotStack edit's output block. */
export function extractOutputSpec(
	edit: Record<string, unknown> | null | undefined,
): FrameOutputSpec {
	const output = edit?.output;
	if (!output || typeof output !== "object" || Array.isArray(output)) return {};
	const o = output as Record<string, unknown>;
	const spec: FrameOutputSpec = {};
	if (typeof o.resolution === "string" && o.resolution.trim()) {
		spec.resolution = o.resolution.trim();
	}
	if (typeof o.aspectRatio === "string" && o.aspectRatio.trim()) {
		spec.aspectRatio = o.aspectRatio.trim();
	}
	if (o.size && typeof o.size === "object" && !Array.isArray(o.size)) {
		const s = o.size as Record<string, unknown>;
		const width = s.width;
		const height = s.height;
		if (
			typeof width === "number" &&
			typeof height === "number" &&
			width > 0 &&
			height > 0
		) {
			spec.size = { width: Math.round(width), height: Math.round(height) };
		}
	}
	return spec;
}

export function outputSpecFromJobPayload(
	payload: Record<string, unknown> | null | undefined,
): FrameOutputSpec {
	if (!payload || typeof payload.output !== "object" || !payload.output) {
		return {};
	}
	return extractOutputSpec({ output: payload.output as Record<string, unknown> });
}

/**
 * What ShotStack would reject in this edit, checked before we take payment.
 * These are its own rules ("output requires either resolution or size", "at
 * least one track"), so a caller hears them as a 400 instead of paying for a
 * render that comes back as a 502.
 */
export function editProblems(edit: Record<string, unknown>): string[] {
	const problems: string[] = [];
	const timeline = edit.timeline as Record<string, unknown> | undefined;
	const tracks = timeline?.tracks;
	if (!Array.isArray(tracks) || tracks.length === 0) {
		problems.push("edit.timeline.tracks needs at least one track");
	} else if (
		!tracks.some((t) => {
			const clips = (t as { clips?: unknown } | null)?.clips;
			return Array.isArray(clips) && clips.length > 0;
		})
	) {
		problems.push("edit.timeline.tracks needs at least one clip");
	}
	const output = edit.output as Record<string, unknown> | undefined;
	if (!output || typeof output !== "object" || Array.isArray(output)) {
		problems.push("edit.output is required");
	} else {
		if (typeof output.format !== "string" || !output.format)
			problems.push('edit.output.format is required (e.g. "mp4")');
		const spec = extractOutputSpec(edit);
		if (!spec.resolution && !spec.size)
			problems.push(
				'edit.output needs "resolution" (e.g. "hd") or "size" with width and height',
			);
	}
	return problems;
}

/** True when we have enough to avoid ShotStack's default 16:9 HD stills. */
export function hasFrameOutputSpec(spec: FrameOutputSpec): boolean {
	return Boolean(spec.size || spec.aspectRatio || spec.resolution);
}

/**
 * Build a ShotStack jpg extract edit that matches the parent canvas.
 * Prefer explicit size; else resolution + aspectRatio (default hd).
 */
export function buildFrameEdit(
	videoUrl: string,
	t: number,
	spec: FrameOutputSpec = {},
): Record<string, unknown> {
	const output: Record<string, unknown> = { format: "jpg" };
	if (spec.size) {
		output.size = spec.size;
	} else {
		output.resolution = spec.resolution ?? "hd";
		if (spec.aspectRatio) output.aspectRatio = spec.aspectRatio;
	}

	return {
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: { type: "video", src: videoUrl, trim: t },
							start: 0,
							length: 1,
							fit: "crop",
						},
					],
				},
			],
		},
		output,
	};
}
