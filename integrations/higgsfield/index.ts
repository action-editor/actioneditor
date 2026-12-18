/**
 * Higgsfield's public surface: the adapter core calls with a person's own key (lib/generators/types.ts).
 *
 * - client.ts: the one fetch wrapper and the one error mapping.
 * - catalog.ts: the models, one row per endpoint.
 * - requests.ts: pure mapping (row → form, input → body, answers → core's words).
 * - browse.ts: what the API can list (Soul IDs and four system catalogues).
 * - uploads.ts: sending Higgsfield a file it could not fetch itself, before a submit.
 *
 * Nothing was exercised with a live key when this was written: every shape comes from
 * Higgsfield's documentation as read on 2026-12-01 (README.md lists what is unconfirmed).
 */
import { type ExternalStatus, type GeneratorProvider, ProviderError, type ProviderGenRequest } from "@/lib/generators/types";
import { browseHiggsfield } from "./browse";
import { MODEL_ROWS, type ModelRow, modelRow } from "./catalog";
import { downloadHeaders, higgsfieldCall, list, obj, seg, str } from "./client";
import { idempotencyKeyFor, type MediaRef, parseEstimate, parseStatus, parseSubmit, readInput, toModel, webhookFor } from "./requests";
import { uploadUnreachableInputs } from "./uploads";

const MODELS = MODEL_ROWS.map(toModel);

/** The endpoint's body for a request, or `invalid_request` with the sentence that says what to change. */
function bodyFor(req: ProviderGenRequest): { row: ModelRow; body: Record<string, unknown>; media: MediaRef[] } {
	const row = modelRow(req.model);
	if (!row) throw new ProviderError("invalid_request", "That Higgsfield model is not one this app offers.");
	const read = readInput(row, req.input);
	if (!read.ok) throw new ProviderError("invalid_request", read.say);
	return { row, body: read.body, media: read.media };
}

/** How far back `verify` sums spend. The usage call takes at most 31 days. */
export const USAGE_DAYS = 30;

/** The usage call's query for the last `USAGE_DAYS` whole UTC days up to the end of today, one bucket a day. */
export function usageWindow(now: Date): Record<string, string | number> {
	const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
	const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
	return { start: iso(end - USAGE_DAYS * 86_400_000), end: iso(end), timeframe: "day", limit: 100 };
}

/**
 * The sum of every `cost` in a usage answer, in US dollars, or undefined when the answer is not
 * the documented shape (`time_series[].results[].cost`, a decimal string) or names another currency.
 */
export function spentIn(usage: unknown): number | undefined {
	const series = obj(usage).time_series;
	if (!Array.isArray(series)) return undefined;
	let total = 0;
	for (const bucket of series) {
		for (const entry of list(obj(bucket).results)) {
			const e = obj(entry);
			const currency = str(e.currency);
			if (currency && currency.toUpperCase() !== "USD") return undefined;
			const cost = typeof e.cost === "number" ? e.cost : typeof e.cost === "string" ? Number(e.cost) : Number.NaN;
			if (!Number.isFinite(cost) || cost < 0) return undefined;
			total += cost;
		}
	}
	return Math.round(total * 100) / 100;
}

export const generator: GeneratorProvider = {
	id: "higgsfield",

	/**
	 * Prove the key works, and say what the account spent lately when Higgsfield tells.
	 *
	 * Higgsfield has no "who am I" call and none that reads a balance. `GET /models/usage`
	 * (docs.higgsfield.ai/docs/enterprise/usage-and-billing) answers the account's completed
	 * generations and their estimated cost in USD: a 200 proves the key, and the costs of the
	 * last 30 days are summed into `spent`. The page sits under "Enterprise" and does not say
	 * whether every account may call it, so any failure that is not about the key falls back to
	 * the cheapest authenticated read (the Soul V2 style list) and nothing about the account
	 * comes back.
	 */
	async verify(secrets, fetchImpl) {
		try {
			const usage = await higgsfieldCall(secrets, { path: "/models/usage", query: usageWindow(new Date()) }, fetchImpl);
			const spent = spentIn(usage);
			return spent === undefined ? {} : { spent: { amount: spent, unit: "USD", days: USAGE_DAYS } };
		} catch (err) {
			if (err instanceof ProviderError && err.code === "bad_key") throw err;
		}
		await higgsfieldCall(secrets, { path: "/v1/text2image/soul-styles/v2" }, fetchImpl);
		return {};
	},

	browse: (req, secrets, fetchImpl) => browseHiggsfield(req, secrets, fetchImpl),

	async resolveImport() {
		throw new ProviderError(
			"unsupported",
			"Nothing in a Higgsfield account can be copied in: its API lists no files. What you generate here is saved to your library when it finishes.",
		);
	},

	async models() {
		return MODELS;
	},

	validate(req, model) {
		const row = modelRow(req.model);
		if (!row || model.id !== row.id) return "That Higgsfield model is not one this app offers.";
		const read = readInput(row, req.input);
		return read.ok ? null : read.say;
	},

	/** `POST /estimate/{model id}` with the body the submit would send. Null when Higgsfield gives no price for it right now. */
	async estimateCost(req, secrets, fetchImpl) {
		const { row, body } = bodyFor(req);
		try {
			return parseEstimate(await higgsfieldCall(secrets, { method: "POST", path: `/estimate/${row.id}`, body, spends: true }, fetchImpl));
		} catch (err) {
			// A price is only information: a model that is away or a busy API is "no price", not a failure.
			if (err instanceof ProviderError && ["not_found", "unavailable", "rate_limited", "no_credit"].includes(err.code)) return null;
			throw err;
		}
	},

	/**
	 * An input Higgsfield could not download itself (a private or expiring address of this app's
	 * storage) is first uploaded to Higgsfield with the person's key, and its address there is
	 * what the model gets. Core says which inputs those are (`ctx.readInput`).
	 */
	async submit(req, secrets, ctx, fetchImpl) {
		const { row, body, media } = bodyFor(req);
		await uploadUnreachableInputs(body, media, secrets, ctx, fetchImpl);
		const idempotencyKey = idempotencyKeyFor(ctx.idempotencyKey);
		const json = await higgsfieldCall(
			secrets,
			{
				method: "POST",
				path: `/${row.id}`,
				query: { hf_webhook: webhookFor(ctx.webhookUrl) },
				body,
				headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
				spends: true,
			},
			fetchImpl,
		);
		const requestId = parseSubmit(json);
		if (!requestId) throw new ProviderError("unavailable", "Higgsfield took the request but sent no request id.");
		return { requestId };
	},

	async poll(requestId, secrets, hint, fetchImpl): Promise<ExternalStatus> {
		const json = await higgsfieldCall(secrets, { path: `/requests/${seg(requestId)}/status` }, fetchImpl);
		const status = parseStatus(json, modelRow(hint?.model ?? "")?.output);
		if (status.state !== "completed") return status;
		return {
			state: "completed",
			outputs: status.outputs.map((output) => {
				const headers = downloadHeaders(output.url, secrets);
				return headers ? { ...output, headers } : output;
			}),
		};
	},

	/**
	 * Higgsfield cancels only while every job of the request is still queued, and answers 400 once
	 * work has started. That refusal is not an error here: the request simply runs on.
	 */
	async cancel(requestId, secrets, _hint, fetchImpl) {
		try {
			await higgsfieldCall(secrets, { method: "POST", path: `/requests/${seg(requestId)}/cancel`, emptyOk: true }, fetchImpl);
		} catch (err) {
			if (err instanceof ProviderError && err.status === 400) return;
			throw err;
		}
	},
};
