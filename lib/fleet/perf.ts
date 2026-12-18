/**
 * Learned hardware performance. Median with shrinkage toward the global median
 * until sample_count is trustworthy.
 */

export interface PerfRow {
	shapeKey: string;
	tool: string;
	medianSecondsPerUnit: number;
	sampleCount: number;
}

export type PerfTable = PerfRow[];

export const MIN_TRUSTED_SAMPLES = 30;
const SHRINK_K = 10;

export function shapeKey(opts: {
	tool: string;
	gpuModel: string | null;
	cpuModel: string | null;
	cores: number | null;
}): string {
	const generative = /generate|animate|portrait|clone|comfy|mesh|txt2img|i2v/i.test(
		opts.tool,
	);
	if (generative) {
		return `gpu:${(opts.gpuModel || "unknown").toLowerCase()}`;
	}
	return `cpu:${(opts.cpuModel || "unknown").toLowerCase()}:c${opts.cores ?? 0}`;
}

export function globalMedian(table: PerfTable, tool: string): number {
	const rows = table.filter((r) => r.tool === tool && r.sampleCount > 0);
	if (rows.length === 0) return 1;
	const values = rows
		.map((r) => r.medianSecondsPerUnit)
		.sort((a, b) => a - b);
	return values[Math.floor(values.length / 2)] ?? 1;
}

/** Shrinkage: (n*median + k*global) / (n+k). */
export function expectedSeconds(
	table: PerfTable,
	opts: {
		tool: string;
		gpuModel: string | null;
		cpuModel: string | null;
		cores: number | null;
	},
): number {
	const key = shapeKey(opts);
	const row = table.find((r) => r.shapeKey === key && r.tool === opts.tool);
	const g = globalMedian(table, opts.tool);
	if (!row || row.sampleCount <= 0) return g;
	const n = row.sampleCount;
	return (n * row.medianSecondsPerUnit + SHRINK_K * g) / (n + SHRINK_K);
}

/**
 * How much of `expectedSeconds` came from this shape's own samples rather than
 * the global median: 0 when we have never timed it, approaching 1 as samples
 * accumulate. Callers hold priors about hardware we have not measured yet, and
 * this is the weight to fade them out by — the same shrinkage `expectedSeconds`
 * applies to the number itself.
 */
export function measuredWeight(
	table: PerfTable,
	opts: {
		tool: string;
		gpuModel: string | null;
		cpuModel: string | null;
		cores: number | null;
	},
): number {
	const key = shapeKey(opts);
	const row = table.find((r) => r.shapeKey === key && r.tool === opts.tool);
	if (!row || row.sampleCount <= 0) return 0;
	return row.sampleCount / (row.sampleCount + SHRINK_K);
}

export function median(values: number[]): number {
	if (values.length === 0) return 0;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function rollupSamples(
	samples: Array<{ shapeKey: string; tool: string; secondsPerUnit: number }>,
): PerfTable {
	const bags = new Map<string, number[]>();
	for (const s of samples) {
		if (!(s.secondsPerUnit > 0) || !Number.isFinite(s.secondsPerUnit)) continue;
		const k = `${s.shapeKey}\t${s.tool}`;
		const list = bags.get(k) ?? [];
		list.push(s.secondsPerUnit);
		bags.set(k, list);
	}
	const out: PerfTable = [];
	for (const [k, vals] of bags) {
		const [shapeKey, tool] = k.split("\t");
		out.push({
			shapeKey,
			tool,
			medianSecondsPerUnit: median(vals),
			sampleCount: vals.length,
		});
	}
	return out;
}

export function workUnitsFor(tool: string, args: Record<string, unknown>): number {
	if (/render|generate_run|generate_videos|queue_render/i.test(tool)) {
		const frames = Number(args.frames ?? args.totalFrames ?? 0);
		return frames > 0 ? frames / 1000 : 1;
	}
	if (/transcribe/i.test(tool)) {
		const min = Number(args.durationMin ?? args.audioMinutes ?? 0);
		return min > 0 ? min : 1;
	}
	if (/generate_image|animate_image|generate_mesh/i.test(tool)) {
		const images = Number(args.images ?? 1);
		const steps = Number(args.steps ?? 20);
		return images * steps;
	}
	return 1;
}
