/**
 * Every call a plugin can make over its message line, and what the user must
 * have approved for it.
 *
 * This is the one table. The broker answers nothing that is not in it, and
 * test/plugin-call-table.test.ts fails when the script plugins load
 * (public/sdk/v1.js) names a method that has no row here.
 *
 * Pure: no imports but types, safe anywhere.
 *
 * To add a call: a row here (its permission is one of PLUGIN_FIXED_PERMISSIONS
 * in lib/desktop/plugin-manifest.ts, "network", "account" or null), its
 * handler under the same name in ./handlers.ts (or handlers-network.ts,
 * handlers-ai.ts, handlers-account.ts), the method in public/sdk/v1.js with
 * its type in public/sdk/v1.d.ts (copied over packages/plugin-sdk-types/
 * v1.d.ts), and its entry in docs/PLUGINS.md. test/plugin-call-table.test.ts
 * holds the rows, the handlers and the SDK to one list; test/plugin-docs.test.ts
 * holds the guide to it. Do not answer a method in the broker or the line
 * that has no row here, and do not check a grant in a handler in place of the
 * row's `permission`: the line (./line.ts) checks it before any handler runs.
 */
import type { PluginFixedPermission } from "@/lib/desktop/plugin-manifest";

/**
 * `null`: any plugin that is switched on may call it. `"network"`: the call
 * names an address, and which `network:` permission covers it is decided
 * where the request is made (the main process); here it needs at least one.
 * `"account"`: `account.call` names a tool, and which `account.*` permission
 * covers it is decided by its handler (lib/desktop/plugin-account.ts); here it
 * needs at least one.
 */
export type PluginCallPermission = PluginFixedPermission | "network" | "account" | null;

export interface PluginCallSpec {
	permission: PluginCallPermission;
	/** The stage of the plan that builds it. A row above `PLUGIN_STAGE_BUILT` answers "not yet available". */
	stage: 2 | 3 | 4 | 5;
	/** How long the editor's side may take before the plugin is told it timed out. The default is `PLUGIN_CALL_LIMITS.callMs`. */
	timeoutMs?: number;
	/**
	 * The parameters may hold a Blob. A Blob crosses the line as a reference to
	 * a file, not as its bytes, so it is left out of the call's size; the
	 * handler has its own limit for it (./media.ts).
	 */
	blobs?: boolean;
}

/**
 * What this build of the editor answers.
 *
 * One number for every Stage 4 row, and Stage 4 is built in two halves (the
 * AI half: `tools.*` and `llm.chat`, with handlers in ./handlers-ai.ts and
 * calls in the SDK; the network half: `fetch`, `secrets.*`, `exports.onSend`).
 * Raised to 4 by the network half, with the AI half's handlers and calls
 * already in: a row without a handler answers "not yet available" either way
 * (./line.ts), and test/plugin-call-table.test.ts holds the SDK, the handlers
 * and the rows up to this number to the same list.
 */
export const PLUGIN_STAGE_BUILT = 5;

export const PLUGIN_CALL_TABLE = {
	// No permission: what a plugin has by being switched on.
	info: { permission: null, stage: 2 },
	log: { permission: null, stage: 2 },
	"ui.toast": { permission: null, stage: 2 },
	"commands.register": { permission: null, stage: 2 },
	"commands.unregister": { permission: null, stage: 2 },
	"storage.get": { permission: null, stage: 2 },
	"storage.set": { permission: null, stage: 2 },
	"storage.delete": { permission: null, stage: 2 },
	// project.read: the same state `editor_state` gives the AI.
	"project.state": { permission: "project.read", stage: 2 },
	"project.selection": { permission: "project.read", stage: 2 },
	"project.onChange": { permission: "project.read", stage: 2 },
	// Stage 3: editing, media, the panel.
	"editor.call": { permission: "project.write", stage: 3, timeoutMs: 120_000 },
	"media.list": { permission: "media.read", stage: 3 },
	"media.open": { permission: "media.read", stage: 3 },
	// `media.add({ url })` is a download the app times itself (lib/desktop/plugin-fetch.ts): this is the backstop.
	"media.add": { permission: "media.import", stage: 3, timeoutMs: 1_860_000, blobs: true },
	"ui.showPanel": { permission: "ui.panel", stage: 3 },
	"ui.hidePanel": { permission: "ui.panel", stage: 3 },
	// Stage 4: the outside world.
	// The network half, built in ./handlers-network.ts. The app's main process times a request (30 s, or
	// 30 s without a byte moving and 30 minutes in all when a file is sent); this is the backstop. A body
	// that is a Blob counts as a reference.
	fetch: { permission: "network", stage: 4, timeoutMs: 1_860_000, blobs: true },
	"secrets.has": { permission: "secrets", stage: 4 },
	"secrets.ask": { permission: "secrets", stage: 4, timeoutMs: 300_000 },
	"secrets.delete": { permission: "secrets", stage: 4 },
	"exports.onSend": { permission: "export.receive", stage: 4 },
	// The AI half, built in ./handlers-ai.ts. `llm.chat` stops itself at 120 s (PLUGIN_LLM_LIMITS.timeoutMs); this is the backstop.
	"tools.register": { permission: "director.tools", stage: 4 },
	"tools.unregister": { permission: "director.tools", stage: 4 },
	"llm.chat": { permission: "llm.local", stage: 4, timeoutMs: 130_000 },
	// Clip kinds (./clip-kinds.ts): the page says it draws one of the kinds its manifest lists.
	"clips.onRender": { permission: "clips.kinds", stage: 4 },
	// AI backends (./llm-backends.ts): the page says it answers the models its manifest lists under `llmBackends`.
	"ai.onComplete": { permission: "ai.backend", stage: 4 },
	// Stage P5 (the plan's "Site plugin directories"): the signed-in account, in ./handlers-account.ts. A confirm the
	// site asks for waits on the person, so these are long.
	"account.files.list": { permission: "account.files.read", stage: 5, timeoutMs: 120_000 },
	"account.files.open": { permission: "account.files.read", stage: 5, timeoutMs: 1_860_000 },
	"account.files.save": { permission: "account.files.write", stage: 5, timeoutMs: 1_860_000, blobs: true },
	"account.call": { permission: "account", stage: 5, timeoutMs: 1_860_000 },
} as const satisfies Record<string, PluginCallSpec>;

export type PluginMethod = keyof typeof PLUGIN_CALL_TABLE;

export const PLUGIN_METHODS = Object.keys(PLUGIN_CALL_TABLE) as PluginMethod[];

export function isPluginMethod(value: unknown): value is PluginMethod {
	return typeof value === "string" && Object.hasOwn(PLUGIN_CALL_TABLE, value);
}

export function pluginCallSpec(method: PluginMethod): PluginCallSpec {
	return PLUGIN_CALL_TABLE[method];
}

/** Whether what the user approved covers a row of the table. */
export function isCallGranted(permission: PluginCallPermission, grants: readonly string[]): boolean {
	if (permission === null) return true;
	if (permission === "network") return grants.some((grant) => grant.startsWith("network:"));
	if (permission === "account") return grants.some((grant) => grant.startsWith("account."));
	return grants.includes(permission);
}

/** The limits on the message line. One plugin cannot slow the editor by talking a lot. */
export const PLUGIN_CALL_LIMITS = {
	/** One call's parameters, measured roughly (`approximateSize`). Large files never travel as messages. */
	maxCallBytes: 1024 * 1024,
	/** How long a call may take when its row names no time of its own. */
	callMs: 30_000,
	/** Calls allowed in a burst, and how many are given back each second. */
	burst: 120,
	perSecond: 60,
	/** Calls being answered at once. */
	maxInFlight: 32,
	/** The longest call id a plugin may send. */
	maxIdLength: 64,
} as const;

export interface PluginCallLimits {
	maxCallBytes: number;
	callMs: number;
	burst: number;
	perSecond: number;
	maxInFlight: number;
	maxIdLength: number;
}

/**
 * About how many bytes a value takes to send, stopping as soon as it passes
 * `cap` (the answer is then just "more than cap"). The message has already
 * arrived when this runs, so it is a guard on what the editor goes on to do
 * with it, not on memory. Cycles and anything deeper than 64 levels count as
 * over the cap. With `blobs: false` a Blob counts as a reference (see
 * `PluginCallSpec.blobs`).
 */
export function approximateSize(value: unknown, cap: number, options: { blobs?: boolean } = {}): number {
	let total = 0;
	const seen = new Set<object>();
	const walk = (item: unknown, depth: number): void => {
		if (total > cap) return;
		if (depth > 64) {
			total = cap + 1;
			return;
		}
		switch (typeof item) {
			case "string":
				total += item.length * 2 + 2;
				return;
			case "number":
			case "bigint":
				total += 8;
				return;
			case "boolean":
			case "undefined":
				total += 4;
				return;
			case "function":
			case "symbol":
				total = cap + 1;
				return;
		}
		if (item === null) {
			total += 4;
			return;
		}
		const object = item as object;
		if (seen.has(object)) {
			total = cap + 1;
			return;
		}
		seen.add(object);
		if (object instanceof ArrayBuffer) {
			total += object.byteLength;
			return;
		}
		if (ArrayBuffer.isView(object)) {
			total += object.byteLength;
			return;
		}
		if (typeof Blob !== "undefined" && object instanceof Blob) {
			total += options.blobs === false ? 16 : object.size;
			return;
		}
		if (Array.isArray(object)) {
			total += 8;
			for (const entry of object) {
				walk(entry, depth + 1);
				if (total > cap) return;
			}
			return;
		}
		if (object instanceof Map || object instanceof Set) {
			total += 8;
			for (const entry of object) {
				walk(entry, depth + 1);
				if (total > cap) return;
			}
			return;
		}
		if (object instanceof Date) {
			total += 8;
			return;
		}
		total += 8;
		for (const key of Object.keys(object)) {
			total += key.length * 2 + 2;
			walk((object as Record<string, unknown>)[key], depth + 1);
			if (total > cap) return;
		}
	};
	walk(value, 0);
	return total;
}
