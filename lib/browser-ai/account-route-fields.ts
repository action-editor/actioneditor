/**
 * The fields of the browser AI preference that belong to the account, not
 * to one device: where each kind of work runs (Settings → AI Models, "Where
 * work runs") and the cloud nudity level. The relay reads them for the
 * account's jobs, whichever device sent the work, so they have to agree
 * across every row of `device_ai_preferences`.
 *
 * The rows are per device (a phone and a desktop pick different models), and
 * a device writes its whole preference on every change, defaults included,
 * so a fresh profile's first save used to become "the newest row" and reset
 * the account's routes to auto. Now a device's save keeps the row's account
 * fields unless the panel says the user changed them (`routes` on the PATCH),
 * and an explicit change is written to every row. Pure; the API route
 * supplies rows.
 */

import { type NudenetLevel, normalizeNudenetLevel } from "../vision/nudenet-policy";
import {
	formatRunOrder,
	parseRowModel,
	parseRunOrder,
	parseWhenDown,
	ROW_MODEL_FIELDS,
	RUN_ORDER_FIELDS,
	type RowModelField,
	type RunOrderField,
	WHEN_DOWN_FIELDS,
	type WhenDownField,
} from "../compute/work-routes";
import { formatWorkRows, parseMachineAddressesText, parseWorkRowsText } from "../node-link/router";

export const ACCOUNT_ROUTE_FIELDS = [
	"languageInBrowser",
	"indexInBrowser",
	"understandInBrowser",
	"transcribeInBrowser",
	"translateInBrowser",
	"voiceInBrowser",
	"nudenetCloud",
	// Generation rows (lib/compute/work-routes.ts): each row's runner order and model.
	...RUN_ORDER_FIELDS,
	...ROW_MODEL_FIELDS,
	// What each row does when the person's own runners are down (D4): wait or the site.
	...WHEN_DOWN_FIELDS,
	// Exports and captions (lib/node-link/router.ts): each kind's order of this device, the person's
	// Spaces and the cloud, and the places turned off, as one JSON string.
	"peerOrder",
	// Where each of the person's desktop apps is reachable now (its tunnel's address changes each time
	// it starts), so their browsers can reach it straight (lib/node-link/browser-spaces.ts).
	"peerAddresses",
] as const;

export type AccountRouteField = (typeof ACCOUNT_ROUTE_FIELDS)[number];
export type AccountRoutes = Partial<Record<AccountRouteField, string>>;

const THREE_WAY = new Set(["auto", "box-first", "browser-first"]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The valid account fields present in a raw object, nothing else. */
export function parseAccountRoutes(raw: unknown): AccountRoutes {
	const out: AccountRoutes = {};
	if (!isRecord(raw)) return out;
	for (const field of ACCOUNT_ROUTE_FIELDS) {
		const value = raw[field];
		if (typeof value !== "string") continue;
		if (field === "nudenetCloud") {
			const level: Exclude<NudenetLevel, "off"> = normalizeNudenetLevel(value, { allowOff: false }) as Exclude<
				NudenetLevel,
				"off"
			>;
			if (level === value) out[field] = level;
		} else if ((RUN_ORDER_FIELDS as readonly string[]).includes(field)) {
			const order = parseRunOrder(value);
			if (order) out[field as RunOrderField] = formatRunOrder(order);
		} else if ((ROW_MODEL_FIELDS as readonly string[]).includes(field)) {
			const model = parseRowModel(field as RowModelField, value);
			if (model) out[field as RowModelField] = model;
		} else if (field === "peerAddresses") {
			const all = parseMachineAddressesText(value);
			if (Object.keys(all).length) out[field] = JSON.stringify(all);
		} else if (field === "peerOrder") {
			const rows = formatWorkRows(parseWorkRowsText(value));
			if (rows && rows !== "{}") out[field] = rows;
		} else if ((WHEN_DOWN_FIELDS as readonly string[]).includes(field)) {
			const choice = parseWhenDown(value);
			if (choice) out[field as WhenDownField] = choice;
		} else if (THREE_WAY.has(value)) {
			out[field] = value;
		}
	}
	return out;
}

export interface MergeAccountRoutesInput {
	/** The preference the device sent. */
	incoming: Record<string, unknown>;
	/** This device's stored preference, when it has a row. */
	own: unknown;
	/** The account's newest stored preference on another device, when any. */
	account: unknown;
	/** The fields the user changed in the panel, already parsed. */
	explicit?: AccountRoutes | null;
}

/**
 * The preference to store for the device: the incoming one, with the account
 * fields taken from the user's explicit change, else from this device's own
 * row, else from the account's newest row. A first save from a brand-new
 * profile therefore adopts the account's routes instead of its defaults.
 */
export function mergeAccountRoutes(input: MergeAccountRoutesInput): Record<string, unknown> {
	const explicit = input.explicit ?? {};
	if (Object.keys(explicit).length > 0) return { ...input.incoming, ...explicit };
	const source = isRecord(input.own) ? input.own : isRecord(input.account) ? input.account : null;
	if (!source) return { ...input.incoming };
	return { ...input.incoming, ...parseAccountRoutes(source) };
}

/**
 * The field from the newest row that has it, rows newest first; undefined
 * when none does. A row a device wrote before it had the preference, or
 * the MCP model tool's bare upsert, must not hide the account's choice.
 */
export function newestAccountField(rows: ReadonlyArray<{ browser_ai: unknown }>, field: AccountRouteField): unknown {
	for (const row of rows) {
		if (!isRecord(row.browser_ai)) continue;
		const value = row.browser_ai[field];
		if (value !== undefined && value !== null) return value;
	}
	return undefined;
}

/** Another device's stored preference with the explicit change applied, or null when it has none to update. */
export function withAccountRoutes(row: unknown, routes: AccountRoutes): Record<string, unknown> | null {
	if (!isRecord(row) || Object.keys(routes).length === 0) return null;
	let changed = false;
	for (const field of ACCOUNT_ROUTE_FIELDS) {
		if (routes[field] !== undefined && row[field] !== routes[field]) changed = true;
	}
	return changed ? { ...row, ...routes } : null;
}
