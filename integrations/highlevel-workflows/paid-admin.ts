/**
 * /admin → Paid workflow runs, as its route serves it (routes/paid-admin.ts): what the site's owner set and
 * connected for paid runs (paid.ts), what still keeps them from being offered, and the newest runs with
 * their charges. The route has checked that it is the owner who asks. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration } from "@/integrations";
import { missingForMachines } from "@/lib/fleet/own-cloud";
import { ghlAppId } from "@/lib/ghl/webhook-event";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { isOwnKeyProviderId, type OwnKeyModel } from "@/lib/llm/own-keys/uses";
import { cleanModelId, DEFAULT_MODEL_DETAIL } from "@/lib/llm/own-keys/workflow-models";
import { siteUrl } from "@/lib/site/app-origin";
import { openPaidWay, settlePaidRun } from "@/lib/site/paid-runs";
import { OTHER_WAYS, type WayPrices } from "@/lib/site/paid-ways";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import type { WorkflowMeter, WorkflowPrices } from "@/lib/site/workflow-paid";
import { workflowRunPrices } from "@/lib/site/workflow-price-table";
import { type BackendView, HOUSE_SCOPE, listScopeModels, loadHouseViews, setHouseModel } from "./backend-store";
import { isBackendProvider } from "./backends";
import { actionDef, LANGUAGE_CHOICES } from "./catalog";
import { anyPaidOffer, atMonthlyCap, houseReady } from "./paid";
import { type ListedRun, listPaidRuns } from "./paid-store";
import { poolMaxUsdPerDay, resizePool } from "./pool";
import { type WaySale, waySale } from "./sale";
import { cancelPaidCharge, retryPaidCharge } from "./settle";
import { saveScopeBackend } from "./settings";

/** What keeps paid runs from being offered, in the order it is to be put right. */
const PAID_MISSING = ["database", "secret", "app", "prices", "meter", "address", "workerSecret", "machine"] as const;
export type PaidMissing = (typeof PAID_MISSING)[number];

/** One run, for the table of charges. */
export interface PaidChargeView {
	id: string;
	createdAt: string;
	/** How it is paid for (lib/site/paid-ways.ts). */
	way: string;
	/** Who pays for a run that is not HighLevel's: a wallet's address, for example. The next three are HighLevel's only. */
	payer: string | null;
	companyId: string | null;
	locationId: string | null;
	/** The location's name in HighLevel; null when it is not connected any more. */
	locationName: string | null;
	action: string;
	/** The step's name, as HighLevel's workflow builder shows it. */
	actionName: string;
	machine: boolean;
	ai: boolean;
	/** The whole run: the price of a unit times its units. */
	micros: number;
	units: number;
	status: ListedRun["status"];
	ran: boolean;
	error: string | null;
	/** The charge at HighLevel, or what names the payment of another way. */
	chargeId: string | null;
	jobId: string | null;
	nextTryAt: string | null;
}

export interface PaidAdminView {
	on: boolean;
	meter: WorkflowMeter | null;
	prices: WorkflowPrices | null;
	/** What is sold in the other ways, and for how much. */
	ways: WayPrices | null;
	/** The other ways as this site has them: whether each run can be sold there now (sale.ts), the settings a payment needs, and what the buyers read. */
	shops: Array<{ way: string; needs: string[]; ordersUrl: string } & WaySale>;
	/** The most one agency may have started and not paid. */
	unpaidMicros: number;
	/** This site's HighLevel app; null when none is set up. */
	appId: string | null;
	/** Whether HighLevel's workflow calls are answered at all (GHL_WORKFLOW_ACTION_SECRET). */
	configured: boolean;
	/** The public price page. */
	pricesUrl: string;
	/** This site's own connections for paid runs: never a key, only its last four characters. */
	house: BackendView[];
	/** The most a machine rented on Clore may cost a day, in US dollars. */
	cloreUsdPerDay: number;
	/** There are machines, and all of them are at their cap for the month: a step that needs one is not run. */
	machinesCapped: boolean;
	/** The most a run can cost at these prices: for a translation, into every language there is. */
	dearestMicros: number;
	missing: PaidMissing[];
	/** Newest first. */
	charges: PaidChargeView[];
}

/**
 * `request`: names the site's address when no setting does. `acted`: the run that was just cancelled, sent again
 * or settled. Its row says what became of it, so it is listed also when it is an old one that the list leaves
 * out from then on. Throws when the database cannot be read.
 */
export async function loadPaidAdmin(supabase: SupabaseClient, request: { url: string; headers: Headers } | null = null, acted: string | null = null): Promise<PaidAdminView> {
	await refreshSiteSettings({ force: true, supabase });
	// Before the runs are listed: looking at a way ends the ones whose server stopped.
	const sales = await Promise.all(OTHER_WAYS.map((way) => waySale(way.id, () => supabase, true)));
	const rows = await listPaidRuns(supabase, acted);
	// A database older than paid runs may be older than the connections too, and it is the first thing to put right.
	const house = await (rows ? loadHouseViews(supabase) : loadHouseViews(supabase).catch(() => []));
	const { workflowPaid, workflowPaidMeter, workflowPaidPrices, workflowPaidUnpaidMicros, workflowPaidWays } = siteSettings();
	const appId = ghlAppId();
	const configured = !!process.env.GHL_WORKFLOW_ACTION_SECRET;
	const priced = anyPaidOffer(workflowPaidPrices);
	const own = house.map((b) => ({ provider: b.provider, status: b.status, model: b.details[DEFAULT_MODEL_DETAIL] || null, capped: atMonthlyCap(b.details) }));
	// With this site's AI alone, only a translation can be a paid run.
	const { machine } = houseReady(own);
	const forMachines = missingForMachines();
	const there: Record<PaidMissing, boolean> = {
		database: rows !== null,
		secret: configured,
		app: appId !== null,
		prices: priced.machine || priced.ai,
		meter: workflowPaidMeter !== null,
		address: !forMachines.includes("PUBLIC_APP_URL"),
		workerSecret: !forMachines.includes("WORKER_TOKEN_SECRET"),
		machine,
	};
	return {
		on: workflowPaid,
		meter: workflowPaidMeter,
		prices: workflowPaidPrices,
		ways: workflowPaidWays,
		shops: OTHER_WAYS.map((way, n) => ({
			way: way.id,
			needs: getIntegration(way.integration)?.enabledWhen ?? [],
			ordersUrl: siteUrl(way.shop?.orders ?? "/", { request }),
			...sales[n],
		})),
		unpaidMicros: workflowPaidUnpaidMicros,
		appId,
		configured,
		pricesUrl: siteUrl("/ext/workflow-prices", { request }),
		house,
		cloreUsdPerDay: poolMaxUsdPerDay("editor"),
		machinesCapped: machine && !houseReady(own.filter((b) => !b.capped)).machine,
		dearestMicros: Math.max(0, ...workflowRunPrices(workflowPaidPrices), (workflowPaidPrices?.translateAi ?? 0) * LANGUAGE_CHOICES.length),
		missing: PAID_MISSING.filter((what) => !there[what]),
		charges: await chargeViews(supabase, rows ?? []),
	};
}

async function chargeViews(supabase: SupabaseClient, rows: readonly ListedRun[]): Promise<PaidChargeView[]> {
	const names = new Map<string, string>();
	const ids = [...new Set(rows.flatMap((r) => (r.location_id ? [r.location_id] : [])))];
	if (ids.length > 0) {
		const { data } = await supabase.from("ghl_locations").select("location_id, location_name").in("location_id", ids);
		for (const l of (data ?? []) as Array<{ location_id: string; location_name: string | null }>) if (l.location_name) names.set(l.location_id, l.location_name);
	}
	return rows.map((r) => ({
		id: r.id,
		createdAt: r.created_at,
		way: r.way,
		payer: r.payer,
		companyId: r.company_id,
		locationId: r.location_id,
		locationName: names.get(r.location_id ?? "") ?? null,
		action: r.action,
		actionName: actionDef(r.action)?.name ?? r.action,
		machine: r.machine,
		ai: r.ai,
		micros: Number(r.unit_micros) * r.units,
		units: r.units,
		status: r.status,
		ran: r.ran,
		error: r.error,
		chargeId: r.charge_id,
		jobId: r.job_id,
		nextTryAt: r.next_try_at,
	}));
}

/** The models this site's own AI key can use. */
export async function listHouseModels(supabase: SupabaseClient, provider: string): Promise<{ models: OwnKeyModel[] } | { error: string }> {
	if (!isOwnKeyProviderId(provider)) return { error: "Only AI keys have models to choose." };
	try {
		return { models: await listScopeModels(supabase, { scope: "company", id: HOUSE_SCOPE.id, provider }) };
	} catch (e) {
		return { error: e instanceof OwnKeyAccountError ? e.message : "The provider did not list its models; try again in a minute." };
	}
}

const NOT_VALID = "Not a valid change.";
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** What the owner can do with one run, by its id: an error message, or null. */
type RunActs = Record<"cancel" | "retry" | "paid" | "unpaid", (supabase: SupabaseClient, id: string) => Promise<string | null>>;

const settle = (paid: boolean): RunActs["paid"] => async (supabase, id) =>
	(await settlePaidRun(supabase, id, paid)) ? null : "Nothing was changed. The payment of this run is being collected right now, or it is known already how it ended: press Refresh.";

const RUN_ACTS: RunActs = { cancel: cancelPaidCharge, retry: retryPaidCharge, paid: settle(true), unpaid: settle(false) };

/**
 * One change by the site's owner, as the route's PUT takes it: `backend`, `model`, `pool`, `charge` or `way`.
 * An error message, or null.
 */
export async function savePaidAdmin(
	supabase: SupabaseClient,
	body: unknown,
	userId: string,
	/** A test puts something of its own in their place. */
	acts: RunActs = RUN_ACTS,
): Promise<string | null> {
	const change = record(body) ?? {};
	const backend = record(change.backend);
	const model = record(change.model);
	const pool = record(change.pool);
	const charge = record(change.charge);
	const way = record(change.way);
	if ([backend, model, pool, charge, way].filter(Boolean).length !== 1) return NOT_VALID;
	if (backend) {
		if (!isBackendProvider(backend.provider)) return "Unknown connection.";
		// Only null removes a connection: a request that forgot the key must not.
		const values = record(backend.values);
		if (!values && backend.values !== null) return NOT_VALID;
		return saveScopeBackend(supabase, { scope: HOUSE_SCOPE, name: null }, backend.provider, values, userId);
	}
	if (model) return saveHouseModel(supabase, String(model.provider ?? ""), model.model);
	if (pool) {
		const values = record(pool.values);
		if (!values) return NOT_VALID;
		return pool.provider === "clore" ? resizePool(supabase, "clore", HOUSE_SCOPE, values) : "Only Clore has machines to size.";
	}
	const act = Object.hasOwn(acts, String(charge?.do)) ? acts[charge?.do as keyof RunActs] : null;
	const id = charge?.id;
	const opens = way?.do === "open" ? OTHER_WAYS.find((w) => w.id === way.id) : undefined;
	try {
		if (opens) {
			await openPaidWay(supabase, opens.id);
			return null;
		}
		if (!act || typeof id !== "string" || !RUN_ID.test(id)) return NOT_VALID;
		return await act(supabase, id);
	} catch (e) {
		// It says what is known of the money, for example a charge that was given back and could not be written here.
		return e instanceof Error ? e.message : String(e);
	}
}

/** The model paid runs are written with; null: the key is not used until one is chosen again. */
async function saveHouseModel(supabase: SupabaseClient, provider: string, raw: unknown): Promise<string | null> {
	if (!isOwnKeyProviderId(provider)) return "Only AI keys have models to choose.";
	if (raw === null) return setHouseModel(supabase, provider, null);
	const model = cleanModelId(raw);
	if (!model) return "That is not a model name.";
	// A model the key cannot use would fail every paid run that needs it, so one that cannot be checked now is not kept.
	const listed = await listHouseModels(supabase, provider);
	if ("error" in listed) return listed.error;
	if (!listed.models.some((m) => m.id === model)) return "This key cannot use that model.";
	return setHouseModel(supabase, provider, model);
}
