import { TemplateNeedsPluginError } from "@/lib/template/requires";
import { HttpError } from "@agentcash/router";
import { z } from "zod";
import {
	STAGE_FRAME_RATE_LIMIT,
	STAGE_FRAME_RATE_WINDOW_MS,
	STAGE_RENDER_RATE_LIMIT,
	STAGE_RENDER_RATE_WINDOW_MS,
	SHOTSTACK_FRAME_MAX_COUNT,
	SHOTSTACK_FRAME_MAX_PRICE_USD,
	SHOTSTACK_V1_MAX_PRICE_USD,
	expandFrameTimes,
	shotstackFramePriceUsd,
	shotstackV1PriceUsd,
	type ExpandFrameTimesInput,
} from "./pricing";
import {
	countRecentAgentJobs,
	getAgentJobByExternalId,
	insertAgentJob,
	listFrameJobsByParent,
	updateAgentJob,
	type AgentJobRow,
} from "./jobs";
import { router } from "./router";
import {
	buildFrameEdit,
	editProblems,
	extractOutputSpec,
	hasFrameOutputSpec,
	outputSpecFromJobPayload,
	type FrameOutputSpec,
} from "./shotstack-frames";
import {
	SHOTSTACK_MAX_RENDER_SECONDS,
	billableRenderSeconds,
	renderLimitProblems,
} from "./shotstack-duration";
import { getShotStackStatus, renderShotStack, shotstackApiKey } from "@/integrations/shotstack";

const EditSchema = z
	.record(z.string(), z.unknown())
	.superRefine((edit, ctx) => {
		for (const message of editProblems(edit))
			ctx.addIssue({ code: "custom", message });
	});

/** Smallest edit ShotStack accepts: one title clip, explicit output size. */
const EXAMPLE_EDIT = {
	timeline: {
		tracks: [
			{
				clips: [
					{
						asset: { type: "title", text: "Hello" },
						start: 0,
						length: 5,
					},
				],
			},
		],
	},
	output: { format: "mp4", resolution: "hd", aspectRatio: "9:16" },
};

/**
 * A render body. The billable length is worked out from `edit`
 * (shotstack-duration.ts), never taken from the caller: `duration_seconds` is
 * optional and only checked, so a declared length shorter than the edit's own
 * is refused before any payment instead of under-pricing the render.
 */
const RenderBody = z
	.object({
		edit: EditSchema,
		duration_seconds: z.number().positive().max(SHOTSTACK_MAX_RENDER_SECONDS).optional(),
	})
	.superRefine((body, ctx) => {
		// editProblems already reported a missing timeline or output.
		if (editProblems(body.edit).length > 0) return;
		for (const message of renderLimitProblems(body.edit, body.duration_seconds))
			ctx.addIssue({ code: "custom", message, path: ["edit"] });
	});

const StageRenderBody = RenderBody;
const ProdRenderBody = RenderBody;

const FramesFields = {
	times: z
		.array(z.number().min(0).max(SHOTSTACK_MAX_RENDER_SECONDS))
		.max(SHOTSTACK_FRAME_MAX_COUNT)
		.optional(),
	every_second: z.boolean().optional(),
	/** Used when every_second is true if parent payload lacks duration. */
	duration_seconds: z.number().positive().max(SHOTSTACK_MAX_RENDER_SECONDS).optional(),
};

const FramesBody = z
	.object(FramesFields)
	.refine((b) => (b.times?.length ?? 0) > 0 || b.every_second === true, {
		message: "Provide times and/or every_second: true",
	});

/** Paid production frames — render id in body so pricing can run before path bind. */
const PaidFramesBody = z
	.object({
		render_id: z.string().min(1),
		...FramesFields,
	})
	.refine((b) => (b.times?.length ?? 0) > 0 || b.every_second === true, {
		message: "Provide times and/or every_second: true",
	})
	.refine((b) => !b.every_second || b.duration_seconds != null, {
		message: "duration_seconds is required when every_second is true",
	});

const RenderOutput = z.object({
	id: z.string(),
	status: z.string(),
	url: z.string().optional(),
	env: z.enum(["stage", "v1"]),
	paid_amount: z.string().nullable(),
});

const FramesOutput = z.object({
	parent_id: z.string(),
	env: z.enum(["stage", "v1"]),
	paid_amount: z.string().nullable(),
	frames: z.array(
		z.object({
			t: z.number(),
			id: z.string(),
			status: z.string(),
		}),
	),
});

function requireWallet(wallet: string | null): string {
	if (!wallet) throw new HttpError("Wallet identity required", 401);
	return wallet;
}

/**
 * Render, and report an upstream failure as upstream.
 *
 * `renderShotStack` throws on a non-2xx from ShotStack and on a 2xx whose body
 * carries no render id. Unhandled, both surface as a 500 — which reads to a
 * paying caller as our bug and tells their retry logic nothing. Worse, before the
 * id was checked at the source, a response without one reached `insertAgentJob`
 * and came back as a Postgres NOT NULL violation on `external_id` in a 500 body,
 * on a production render someone had already paid for.
 *
 * A render with no id is unusable regardless: `GET /shotstack/render/{id}` is the
 * only way to collect the result.
 */
async function renderOrFail(
	options: Parameters<typeof renderShotStack>[0],
	what: string,
) {
	let result: Awaited<ReturnType<typeof renderShotStack>>;
	try {
		result = await renderShotStack(options);
	} catch (error) {
		if (error instanceof TemplateNeedsPluginError) throw new HttpError(`${what}: ${error.message}`, 422);
		const message = error instanceof Error ? error.message : "upstream failure";
		// ShotStack rejecting the edit itself (400/422) is the caller's to fix;
		// anything else (our key, its outage) is upstream.
		const status = Number(message.match(/^ShotStack render failed: (\d{3}) /)?.[1]);
		throw new HttpError(
			`${what}: ${message}`,
			status === 400 || status === 422 ? 400 : 502,
		);
	}
	if (!result?.id) throw new HttpError(`${what} returned no render id`, 502);
	return result;
}

function managedKeyForEnv(env: "stage" | "v1"): string {
	const key = shotstackApiKey(env);
	if (!key) {
		throw new HttpError(
			env === "stage"
				? "SHOTSTACK_STAGING_API_KEY not configured"
				: "SHOTSTACK_API_KEY not configured",
			503,
		);
	}
	return key;
}

function jobEnv(job: AgentJobRow): "stage" | "v1" {
	return job.env === "stage" ? "stage" : "v1";
}

function isFrameJob(job: AgentJobRow): boolean {
	return job.payload?.kind === "frame";
}

function renderJobPayload(
	durationSeconds: number,
	edit: Record<string, unknown>,
): Record<string, unknown> {
	const output = extractOutputSpec(edit);
	return {
		kind: "render",
		duration_seconds: durationSeconds,
		...(hasFrameOutputSpec(output) ? { output } : {}),
	};
}

async function assertStageRenderRateLimit(wallet: string): Promise<void> {
	const recent = await countRecentAgentJobs({
		wallet,
		provider: "shotstack",
		env: "stage",
		sinceMs: STAGE_RENDER_RATE_WINDOW_MS,
		kind: "render",
	});
	if (recent >= STAGE_RENDER_RATE_LIMIT) {
		throw new HttpError(
			`Stage render rate limit exceeded (${STAGE_RENDER_RATE_LIMIT} per 24h). Use production /shotstack/render.`,
			429,
		);
	}
}

async function assertStageFrameRateLimit(
	wallet: string,
	additional: number,
): Promise<void> {
	const recent = await countRecentAgentJobs({
		wallet,
		provider: "shotstack",
		env: "stage",
		sinceMs: STAGE_FRAME_RATE_WINDOW_MS,
		kind: "frame",
	});
	if (recent + additional > STAGE_FRAME_RATE_LIMIT) {
		throw new HttpError(
			`Stage frame rate limit exceeded (${STAGE_FRAME_RATE_LIMIT} per 24h). Use production frames ($0.002 each).`,
			429,
		);
	}
}

function resolveFrameTimes(
	body: { times?: number[]; every_second?: boolean; duration_seconds?: number },
	parent: AgentJobRow,
): number[] {
	const durationSeconds =
		body.duration_seconds ??
		(typeof parent.payload?.duration_seconds === "number"
			? parent.payload.duration_seconds
			: 0);
	const input: ExpandFrameTimesInput = {
		times: body.times,
		every_second: body.every_second,
		durationSeconds,
	};
	const times = expandFrameTimes(input);
	if (times.length === 0) {
		throw new HttpError("No frame timestamps to extract", 400);
	}
	if (times.length > SHOTSTACK_FRAME_MAX_COUNT) {
		throw new HttpError(
			`Max ${SHOTSTACK_FRAME_MAX_COUNT} frames per request`,
			400,
		);
	}
	return times;
}

async function resolveParentOutputSpec(
	parent: AgentJobRow,
	parentId: string,
	env: "stage" | "v1",
): Promise<{ parent: AgentJobRow; output: FrameOutputSpec }> {
	let output = outputSpecFromJobPayload(parent.payload);
	let status = parent.status;
	let resultUrl = parent.result_url;
	let payload = parent.payload;

	const needsStatus =
		status !== "done" || !resultUrl || !hasFrameOutputSpec(output);
	if (needsStatus) {
		const apiKey = managedKeyForEnv(env);
		const live = await getShotStackStatus(parentId, { env, apiKey });
		if (live?.status === "done" && live.url) {
			status = "done";
			resultUrl = live.url;
			const fromStatus = extractOutputSpec(
				live.data?.output ? { output: live.data.output } : null,
			);
			if (!hasFrameOutputSpec(output) && hasFrameOutputSpec(fromStatus)) {
				output = fromStatus;
			}
		}
	}

	if (status !== "done" || !resultUrl) {
		throw new HttpError("Parent render is not done yet", 409);
	}

	const shouldPersistOutput =
		hasFrameOutputSpec(output) && !hasFrameOutputSpec(outputSpecFromJobPayload(payload));
	if (status !== parent.status || resultUrl !== parent.result_url || shouldPersistOutput) {
		payload = {
			...(payload ?? {}),
			...(shouldPersistOutput ? { output } : {}),
		};
		await updateAgentJob(parent.id, {
			status,
			result_url: resultUrl,
			...(shouldPersistOutput ? { payload } : {}),
		});
	}

	return {
		parent: {
			...parent,
			status,
			result_url: resultUrl,
			payload,
		},
		output,
	};
}

async function ensureParentReady(
	parent: AgentJobRow,
	parentId: string,
	env: "stage" | "v1",
): Promise<AgentJobRow> {
	const { parent: ready } = await resolveParentOutputSpec(parent, parentId, env);
	return ready;
}

async function queueFrameExtracts(options: {
	wallet: string;
	parent: AgentJobRow;
	parentId: string;
	env: "stage" | "v1";
	times: number[];
	paidAmount: string | null;
}): Promise<z.infer<typeof FramesOutput>> {
	const { wallet, parentId, env, times, paidAmount } = options;
	const { parent, output } = await resolveParentOutputSpec(
		options.parent,
		parentId,
		env,
	);
	if (!parent.result_url) {
		throw new HttpError("Parent render is not done yet", 409);
	}

	const apiKey = managedKeyForEnv(env);
	const frames: { t: number; id: string; status: string }[] = [];

	for (const t of times) {
		const result = await renderOrFail(
			{
				edit: buildFrameEdit(parent.result_url, t, output),
				env,
				apiKey,
			},
			"ShotStack frame extract failed",
		);
		const status = result.status ?? "queued";
		const perFramePaid = env === "v1" ? shotstackFramePriceUsd(1) : null;
		await insertAgentJob({
			wallet,
			provider: "shotstack",
			externalId: result.id,
			status,
			env,
			resultUrl: result.url ?? null,
			paidAmount: perFramePaid,
			payload: {
				kind: "frame",
				parent_external_id: parentId,
				t,
				output,
			},
		});
		frames.push({ t, id: result.id, status });
	}

	return {
		parent_id: parentId,
		env,
		paid_amount: paidAmount,
		frames,
	};
}

async function refreshFrameRow(
	row: AgentJobRow,
	apiKey: string,
	env: "stage" | "v1",
): Promise<{
	t: number;
	id: string;
	status: string;
	url?: string;
	parent_id?: string;
}> {
	const t = typeof row.payload?.t === "number" ? row.payload.t : 0;
	const parentId =
		typeof row.payload?.parent_external_id === "string"
			? row.payload.parent_external_id
			: undefined;
	if (row.status === "done" || row.status === "failed") {
		return {
			t,
			id: row.external_id,
			status: row.status,
			url: row.result_url ?? undefined,
			parent_id: parentId,
		};
	}
	const status = await getShotStackStatus(row.external_id, { env, apiKey });
	if (!status) {
		return {
			t,
			id: row.external_id,
			status: row.status,
			url: row.result_url ?? undefined,
			parent_id: parentId,
		};
	}
	if (status.url || status.status !== row.status) {
		await updateAgentJob(row.id, {
			status: status.status,
			result_url: status.url ?? row.result_url,
		});
	}
	return {
		t,
		id: status.id,
		status: status.status,
		url: status.url,
		parent_id: parentId,
	};
}

/** Free watermarked staging render (SIWX). */
router
	.route("shotstack/render/stage")
	.siwx()
	.description(
		"Queue a free watermarked staging video render (SIWX). Body.edit is ShotStack Edit JSON — see https://shotstack.io/docs/api/ and https://github.com/shotstack/json-examples (slideshows, trim/clip source video, captions, overlays). Prefer html text with padding on vertical videos; title assets often clip. Poll GET /shotstack/render/{id}; optionally POST .../frames for QC stills.",
	)
	.body(StageRenderBody)
	.output(RenderOutput)
	.inputExample({
		edit: EXAMPLE_EDIT,
		duration_seconds: 5,
	})
	.validate(async () => {
		managedKeyForEnv("stage");
	})
	.handler(async ({ body, wallet }) => {
		const w = requireWallet(wallet);
		await assertStageRenderRateLimit(w);
		const apiKey = managedKeyForEnv("stage");
		const result = await renderOrFail(
			{ edit: body.edit, env: "stage", apiKey },
			"ShotStack staging render failed",
		);
		const status = result.status ?? "queued";
		await insertAgentJob({
			wallet: w,
			provider: "shotstack",
			externalId: result.id,
			status,
			env: "stage",
			resultUrl: result.url ?? null,
			paidAmount: null,
			payload: renderJobPayload(billableRenderSeconds(body.edit), body.edit),
		});
		return {
			id: result.id,
			status,
			url: result.url,
			env: "stage" as const,
			paid_amount: null,
		};
	});

/**
 * Paid production render — $0.10/min of the edit's own timeline (the latest
 * clip end, shotstack-duration.ts). Wallet from payment.
 */
router
	.route("shotstack/render")
	.paid(
		(body: z.infer<typeof ProdRenderBody>) =>
			shotstackV1PriceUsd(billableRenderSeconds(body.edit)),
		{ maxPrice: SHOTSTACK_V1_MAX_PRICE_USD },
	)
	.description(
		"Queue a production video render at $0.10/min USDC (billed by the second, rounded to $0.001). Billed length is the edit's timeline (latest clip start + length): clip lengths are numbers or \"end\", at most 1 hour, up to 1080p and 60 fps. duration_seconds is optional; shorter than the timeline is refused. Same Edit JSON as staging. Poll status; POST /shotstack/frames for stills at $0.002 each.",
	)
	.body(ProdRenderBody)
	.output(RenderOutput)
	.inputExample({
		edit: EXAMPLE_EDIT,
		duration_seconds: 5,
	})
	.validate(async () => {
		managedKeyForEnv("v1");
	})
	.handler(async ({ body, wallet, payment }) => {
		const w = requireWallet(wallet ?? payment?.payer ?? null);
		const apiKey = managedKeyForEnv("v1");
		const seconds = billableRenderSeconds(body.edit);
		const paidAmount = shotstackV1PriceUsd(seconds);
		const result = await renderOrFail(
			{ edit: body.edit, env: "v1", apiKey },
			"ShotStack production render failed",
		);
		const status = result.status ?? "queued";
		await insertAgentJob({
			wallet: w,
			provider: "shotstack",
			externalId: result.id,
			status,
			env: "v1",
			resultUrl: result.url ?? null,
			paidAmount,
			payload: renderJobPayload(seconds, body.edit),
		});
		return {
			id: result.id,
			status,
			url: result.url,
			env: "v1" as const,
			paid_amount: paidAmount,
		};
	});

/**
 * Free stage frame extracts (SIWX). For production stills use
 * POST /shotstack/frames ($0.002/frame).
 */
router
	.route({ path: "shotstack/render/{id}/frames", method: "POST" })
	.siwx()
	.description(
		"Extract free watermarked jpg stills from a completed STAGE render you own (SIWX). Body: { times?: number[], every_second?: boolean }. Max 60/request, 60/wallet/24h. For production stills use POST /api/agent/shotstack/frames at $0.002/frame.",
	)
	.body(FramesBody)
	.output(FramesOutput)
	.inputExample({
		times: [0, 3.25],
		every_second: false,
	})
	.handler(async ({ params, body, wallet }) => {
		const w = requireWallet(wallet);
		const parentId = params.id;
		if (!parentId) throw new HttpError("Missing render id", 400);

		const parent = await getAgentJobByExternalId("shotstack", parentId);
		if (!parent || parent.wallet !== w.toLowerCase()) {
			throw new HttpError("Render not found", 404);
		}
		if (isFrameJob(parent)) {
			throw new HttpError("Cannot extract frames from a frame job", 400);
		}
		const env = jobEnv(parent);
		if (env !== "stage") {
			throw new HttpError(
				"Production frames require USDC. POST /api/agent/shotstack/frames with { render_id, times?, every_second? } at $0.002/frame.",
				402,
			);
		}

		const ready = await ensureParentReady(parent, parentId, env);
		const times = resolveFrameTimes(body, ready);
		await assertStageFrameRateLimit(w, times.length);
		return queueFrameExtracts({
			wallet: w,
			parent: ready,
			parentId,
			env,
			times,
			paidAmount: null,
		});
	});

/** Paid production frame extracts — $0.002 × N USDC. */
router
	.route("shotstack/frames")
	.paid((body: z.infer<typeof PaidFramesBody>) => {
		const times = expandFrameTimes({
			times: body.times,
			every_second: body.every_second,
			durationSeconds: body.duration_seconds ?? 0,
		});
		if (times.length === 0) {
			throw new HttpError(
				"No frame timestamps — provide times and/or every_second with duration_seconds",
				400,
			);
		}
		return shotstackFramePriceUsd(times.length);
	}, { maxPrice: SHOTSTACK_FRAME_MAX_PRICE_USD })
	.description(
		"Extract jpg stills from a completed PRODUCTION render at $0.002 per frame (1s @ $0.10/min, 3 dp). Body: { render_id, times?, every_second?, duration_seconds? }. Max 60/request. Stage stills: POST /api/agent/shotstack/render/{id}/frames (SIWX, free).",
	)
	.body(PaidFramesBody)
	.output(FramesOutput)
	.inputExample({
		render_id: "00000000-0000-0000-0000-000000000000",
		times: [0, 3.25],
	})
	.validate(async () => {
		managedKeyForEnv("v1");
	})
	.handler(async ({ body, wallet, payment }) => {
		const w = requireWallet(wallet ?? payment?.payer ?? null);
		const parentId = body.render_id;
		const parent = await getAgentJobByExternalId("shotstack", parentId);
		if (!parent || parent.wallet !== w.toLowerCase()) {
			throw new HttpError("Render not found", 404);
		}
		if (isFrameJob(parent)) {
			throw new HttpError("Cannot extract frames from a frame job", 400);
		}
		const env = jobEnv(parent);
		if (env !== "v1") {
			throw new HttpError(
				"This paid endpoint is for production renders. Use POST /api/agent/shotstack/render/{id}/frames (SIWX) for stage.",
				400,
			);
		}

		const ready = await ensureParentReady(parent, parentId, env);
		const times = resolveFrameTimes(body, ready);
		const paidAmount = shotstackFramePriceUsd(times.length);
		return queueFrameExtracts({
			wallet: w,
			parent: ready,
			parentId,
			env,
			times,
			paidAmount,
		});
	});

/** Free status poll for a wallet-owned render or frame. */
router
	.route({ path: "shotstack/render/{id}", method: "GET" })
	.siwx()
	.description(
		"Poll render or frame status for a job owned by this wallet. Video jobs include frames[] for any child stills. Frame jobs include t and parent_id.",
	)
	.handler(async ({ params, wallet }) => {
		const w = requireWallet(wallet);
		const id = params.id;
		if (!id) throw new HttpError("Missing render id", 400);
		const job = await getAgentJobByExternalId("shotstack", id);
		if (!job || job.wallet !== w.toLowerCase()) {
			throw new HttpError("Render not found", 404);
		}
		const env = jobEnv(job);
		const apiKey = managedKeyForEnv(env);
		const status = await getShotStackStatus(id, { env, apiKey });
		if (!status) throw new HttpError("Unable to fetch ShotStack status", 502);
		if (status.url || status.status !== job.status) {
			await updateAgentJob(job.id, {
				status: status.status,
				result_url: status.url ?? job.result_url,
			});
		}

		if (isFrameJob(job)) {
			const t = typeof job.payload?.t === "number" ? job.payload.t : undefined;
			const parent_id =
				typeof job.payload?.parent_external_id === "string"
					? job.payload.parent_external_id
					: undefined;
			return {
				id: status.id,
				status: status.status,
				url: status.url,
				env,
				error: status.error,
				paid_amount: job.paid_amount,
				t,
				parent_id,
				poster: status.poster ?? undefined,
				thumbnail: status.thumbnail ?? undefined,
				billable: status.billable,
			};
		}

		const childRows = await listFrameJobsByParent(id);
		const frames = await Promise.all(
			childRows.map((row) => refreshFrameRow(row, apiKey, env)),
		);

		return {
			id: status.id,
			status: status.status,
			url: status.url,
			env,
			error: status.error,
			paid_amount: job.paid_amount,
			poster: status.poster ?? undefined,
			thumbnail: status.thumbnail ?? undefined,
			billable: status.billable,
			frames,
		};
	});
