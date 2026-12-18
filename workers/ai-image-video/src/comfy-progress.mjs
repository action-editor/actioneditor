/**
 * Map Comfy execution progress into a job-wide band so the UI bar tracks the
 * run instead of a five-minute clock.
 *
 * Sampler steps alone are not enough: `i2v`, `talking_s2v` and `trellis_product`
 * are single-node graphs where loading fp8 weights is minutes of the wall
 * clock and reports nothing, and `txt2img` spends almost all of its time in
 * one of ten nodes. So the tracker walks the graph with per-class weights and
 * blends in the running node's own step count.
 */

export const WORKFLOW_BANDS = {
	i2v: { lo: 12, hi: 72 },
	// S2V is one pass: motion and the speaking mouth.
	talking_s2v: { lo: 12, hi: 88 },
	txt2img: { lo: 10, hi: 88 },
	flux2_klein_edit: { lo: 10, hi: 88 },
	qwen_image_edit_2511: { lo: 10, hi: 88 },
	trellis_product: { lo: 10, hi: 82 },
};

/**
 * A locked-workflow runner that also reports ComfyUI's progress as the job's,
 * mapped into the workflow's band (WORKFLOW_BANDS). The box's controller wraps
 * its runner with it; the desktop app's job host wraps its own (stage 7), so
 * an interview line shows the same step-by-step progress on both.
 */
export function wrapLockedWorkflow(run, reportProgress) {
	return (opts) => {
		const band = opts.progressBand ?? WORKFLOW_BANDS[opts.name] ?? { lo: 10, hi: 88 };
		const inner = typeof opts.onProgress === "function" ? opts.onProgress : null;
		return run({
			...opts,
			onProgress: (snap) => {
				if (inner) {
					try {
						inner(snap);
					} catch {
						// caller callback is best-effort
					}
				}
				if (typeof reportProgress !== "function") return;
				// The tracker's fraction covers the whole graph — weight loads and
				// decode included. Sampler steps alone are the fallback.
				const pct = Number.isFinite(Number(snap?.fraction))
					? mapFractionToBand(snap.fraction, band.lo, band.hi)
					: mapSamplerToBand(snap?.value, snap?.max, band.lo, band.hi);
				reportProgress({
					progress: pct,
					message: snap?.label || comfyProgressMessage(opts.name, snap?.value, snap?.max),
					phase: opts.name,
					source: "comfy",
					...(snap?.stage ? { stage: snap.stage } : {}),
					...(Number.isFinite(Number(snap?.value)) ? { value: Number(snap.value) } : {}),
					...(Number.isFinite(Number(snap?.max)) ? { max: Number(snap.max) } : {}),
				});
			},
		});
	};
}

export function mapSamplerToBand(value, max, lo, hi) {
	const floor = Number.isFinite(Number(lo)) ? Number(lo) : 10;
	const ceil = Number.isFinite(Number(hi)) ? Number(hi) : 88;
	if (!Number.isFinite(Number(value)) || !Number.isFinite(Number(max)) || Number(max) <= 0) {
		return Math.round(floor);
	}
	const t = Math.max(0, Math.min(1, Number(value) / Number(max)));
	return Math.round(floor + t * (ceil - floor));
}

export function mapFractionToBand(fraction, lo, hi) {
	const floor = Number.isFinite(Number(lo)) ? Number(lo) : 10;
	const ceil = Number.isFinite(Number(hi)) ? Number(hi) : 88;
	const t = Number.isFinite(Number(fraction))
		? Math.max(0, Math.min(1, Number(fraction)))
		: 0;
	return Math.round(floor + t * (ceil - floor));
}

/**
 * Share of a graph's runtime, by node class. Relative only — the tracker
 * normalizes against whatever the graph actually contains.
 */
export const NODE_WEIGHTS = {
	ImageToVideo: 100,
	TalkingHeadRun: 60,
	TrellisProductMesh: 80,
	KSampler: 60,
	UNETLoader: 8,
	QwenImage21Cache: 8,
	TextEncodeQwenImage21: 10,
	CLIPLoader: 6,
	LoraLoaderModelOnly: 3,
	VAELoader: 2,
	VAEDecode: 4,
	OpenReelSaveVideo: 4,
};

const DEFAULT_WEIGHT = 1;

/** What a node is doing, for nodes that never report steps of their own. */
export const NODE_PHASES = {
	UNETLoader: "Loading the model",
	CLIPLoader: "Loading the text encoder",
	CLIPTextEncode: "Reading the prompt",
	TextEncodeQwenImageEditPlus: "Reading the prompt",
	TextEncodeQwenImage21: "Reading the prompt",
	QwenImage21Cache: "Caching the 2.1 model",
	VAELoader: "Loading the VAE",
	LoraLoaderModelOnly: "Loading the LoRA",
	LoadImage: "Reading the input image",
	ImageScale: "Matching the reference size",
	VAEEncode: "Locking the reference silhouette",
	ImageToMask: "Masking the person lock",
	SetLatentNoiseMask: "Protecting the silhouette",
	EmptySD3LatentImage: "Preparing the canvas",
	EmptyLatentImage: "Preparing the canvas",
	VAEDecode: "Decoding the image",
	SaveImage: "Saving the image",
	OpenReelSaveVideo: "Encoding the video",
	TrellisProductMesh: "Building the packshot",
};

/**
 * Coarse stage for the UI to phrase for a non-technical reader. Deliberately
 * only five: the worker says which stage, the app owns the wording, so copy can
 * change without rebuilding the image.
 *
 * `saving` is not a node stage — every Save* node is still the tail of one
 * asset, and a scene job saves its motion clip long before the job is done.
 * The controller and comfy-jobs raise `saving` at genuine job finish instead.
 */
export const NODE_STAGES = {
	LoadImage: "warmup",
	UNETLoader: "warmup",
	CLIPLoader: "warmup",
	VAELoader: "warmup",
	LoraLoaderModelOnly: "warmup",
	ModelSamplingAuraFlow: "warmup",
	CFGNorm: "warmup",
	CLIPTextEncode: "warmup",
	TextEncodeQwenImageEditPlus: "warmup",
	EmptySD3LatentImage: "warmup",
	EmptyLatentImage: "warmup",
	ImageScale: "warmup",
	VAEEncode: "warmup",
	ImageToMask: "warmup",
	SetLatentNoiseMask: "warmup",
	FluxKontextMultiReferenceLatentMethod: "warmup",
	KSampler: "creating",
	ImageToVideo: "creating",
	TrellisProductMesh: "creating",
	TalkingHeadRun: "polishing",
	VAEDecode: "polishing",
	SaveImage: "polishing",
	OpenReelSaveVideo: "polishing",
};

/** Unknown class → null: hold the stage we are in rather than guess. */
export function nodeStage(classType) {
	return NODE_STAGES[classType] ?? null;
}

/** Job-level milestones (scene/mesh), which run outside any single graph. */
export const PHASE_STAGES = {
	prepare: "warmup",
	motion_ready: "polishing",
	tts: "polishing",
	tts_ready: "polishing",
	mux: "saving",
	finish: "saving",
	upload: "saving",
	glass_standin: "warmup",
	plain_backdrop: "warmup",
	closed_still: "warmup",
	expression_stills: "warmup",
	packshot: "creating",
};

export function phaseStage(phase) {
	return PHASE_STAGES[phase] ?? null;
}

/** Heavy nodes are loading weights until their first step arrives. */
export const NODE_WARMUP = {
	ImageToVideo: "Loading Wan weights",
	TalkingHeadRun: "Loading the lip-sync model",
	TrellisProductMesh: "Loading the packshot model",
	KSampler: "Warming up the sampler",
};

export function nodeWeight(classType) {
	return NODE_WEIGHTS[classType] ?? DEFAULT_WEIGHT;
}

/**
 * Turn the websocket event stream for one prompt into a monotonic 0..1
 * fraction plus a human label. `max <= 1` is Comfy's "started, no step
 * granularity" placeholder, not a one-step bar, so it does not count as steps.
 */
export function createComfyProgressTracker(opts = {}) {
	const graph = opts.graph && typeof opts.graph === "object" ? opts.graph : {};
	const workflow = opts.workflow ?? null;
	const now = typeof opts.now === "function" ? opts.now : () => Date.now();
	const warmupMs = Number(opts.warmupMs) > 0 ? Number(opts.warmupMs) : 180_000;

	const ids = Object.keys(graph);
	const weights = new Map(
		ids.map((id) => [id, nodeWeight(graph[id]?.class_type)]),
	);
	const totalWeight = ids.reduce((sum, id) => sum + weights.get(id), 0) || 1;

	const finished = new Set();
	let currentId = null;
	let currentAt = now();
	let step = null;
	let best = 0;
	let stage = "warmup";

	const classOf = (id) => (id == null ? null : (graph[id]?.class_type ?? null));

	function nodeFraction() {
		if (step) return Math.min(1, step.value / step.max);
		if (currentId == null) return 0;
		// No steps yet — crawl slowly so a long weight load is not a frozen
		// bar, but never spend more than a quarter of the node on a guess.
		const elapsed = Math.max(0, now() - currentAt);
		return Math.min(0.25, (elapsed / warmupMs) * 0.25);
	}

	function fraction() {
		let units = 0;
		for (const id of finished) units += weights.get(id) ?? DEFAULT_WEIGHT;
		if (currentId != null && !finished.has(currentId)) {
			units += (weights.get(currentId) ?? DEFAULT_WEIGHT) * nodeFraction();
		}
		best = Math.max(best, Math.max(0, Math.min(1, units / totalWeight)));
		return best;
	}

	function label() {
		const cls = classOf(currentId);
		if (step) return comfyProgressMessage(workflow, step.value, step.max);
		if (cls && NODE_WARMUP[cls]) return NODE_WARMUP[cls];
		if (cls && NODE_PHASES[cls]) return NODE_PHASES[cls];
		return comfyProgressMessage(workflow);
	}

	function snapshot() {
		return {
			fraction: fraction(),
			value: step?.value ?? null,
			max: step?.max ?? null,
			nodeId: currentId,
			nodeClass: classOf(currentId),
			label: label(),
			stage,
		};
	}

	function enter(id) {
		if (id == null || id === currentId) return;
		if (currentId != null) finished.add(currentId);
		currentId = id;
		currentAt = now();
		step = null;
		stage = nodeStage(classOf(id)) ?? stage;
	}

	function setStep(value, max) {
		step = Number(max) > 1 ? { value: Number(value), max: Number(max) } : null;
	}

	function onEvent(event) {
		if (!event) return null;
		switch (event.kind) {
			case "node-start":
				enter(event.nodeId);
				break;
			case "node-done":
				if (event.nodeId != null) finished.add(event.nodeId);
				if (event.nodeId === currentId) step = null;
				break;
			case "nodes-cached":
				for (const id of event.nodeIds ?? []) finished.add(id);
				break;
			case "step":
				enter(event.nodeId);
				setStep(event.value, event.max);
				break;
			case "state": {
				let running = null;
				for (const node of event.nodes ?? []) {
					if (node.state === "finished") {
						finished.add(node.nodeId);
						continue;
					}
					if (node.state === "error") continue;
					running = node;
				}
				if (running) {
					enter(running.nodeId);
					setStep(running.value, running.max);
				}
				break;
			}
			case "prompt-idle":
			case "success":
				for (const id of ids) finished.add(id);
				currentId = null;
				step = null;
				break;
			default:
				return null;
		}
		return snapshot();
	}

	return { onEvent, snapshot };
}

export function comfyProgressMessage(workflow, value, max) {
	const steps =
		Number.isFinite(Number(value)) && Number.isFinite(Number(max)) && Number(max) > 0
			? ` ${Math.round(Number(value))}/${Math.round(Number(max))}`
			: "";
	switch (workflow) {
		case "i2v":
			return `Wan sampling${steps}`;
		case "talking_s2v":
			return `Wan S2V sampling${steps}`;
		case "trellis_product":
			return `Building 3D${steps}`;
		case "txt2img":
			return `Qwen Image${steps}`;
		case "flux2_klein_edit":
		case "qwen_image_edit_2511":
			return `Composing still${steps}`;
		default:
			return `Sampling${steps}`;
	}
}
