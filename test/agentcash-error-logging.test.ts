/**
 * agentcash-error-logging.test.ts — the paid API's error channel stays useful.
 *
 * Production evidence for why this is tested at all: the router's plugin logged
 * every failure with console.error, and because the paid routes are advertised in
 * /openapi.json and /.well-known/x402 they take ~20 unpaid probes a minute. The
 * error feed carried ~29k of those a day, and a real 500 — an SSR crash that had
 * `/worker` returning 500 on every request, so the SaladCloud worker could not run
 * at all — sat in it unnoticed for a week.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	CLIENT_ERROR_SUMMARY_MS,
	createLoggingPlugin,
} from "../integrations/agentcash/error-logging";

type Line = { level: "error" | "warn" | "log"; text: string };

/** Run `fn` with console captured, so assertions are on what an operator sees. */
function capture(fn: (lines: Line[]) => void): Line[] {
	const lines: Line[] = [];
	const original = {
		error: console.error,
		warn: console.warn,
		log: console.log,
	};
	const record =
		(level: Line["level"]) =>
		(...args: unknown[]) => {
			lines.push({ level, text: args.map((a) => String(a)).join(" ") });
		};
	console.error = record("error");
	console.warn = record("warn");
	console.log = record("log");
	try {
		fn(lines);
	} finally {
		console.error = original.error;
		console.warn = original.warn;
		console.log = original.log;
	}
	return lines;
}

const clientError = (over: Partial<Record<string, unknown>> = {}) =>
	({
		status: 400,
		message: "Validation failed",
		settled: false,
		route: "shotstack/render",
		...over,
	}) as never;

const ctx = {} as never;

describe("client failures do not reach the error channel", () => {
	it("logs the first 4xx once, then summarizes", () => {
		let clock = 1_000_000;
		const plugin = createLoggingPlugin(() => clock);
		const lines = capture(() => {
			// A burst like the one production actually gets.
			for (let i = 0; i < 50; i++) {
				clock += 1000;
				plugin.onError?.(ctx, clientError());
			}
		});
		assert.equal(
			lines.filter((l) => l.level === "error").length,
			0,
			"an unpaid probe with a malformed body is not an incident",
		);
		assert.equal(
			lines.length,
			1,
			`50 client errors should produce one line, got ${lines.length}`,
		);
		assert.match(lines[0].text, /client error: shotstack\/render 400/);
	});

	it("emits a count once the window closes, so the log never implies no traffic", () => {
		let clock = 1_000_000;
		const plugin = createLoggingPlugin(() => clock);
		const lines = capture(() => {
			plugin.onError?.(ctx, clientError());
			for (let i = 0; i < 9; i++) plugin.onError?.(ctx, clientError());
			clock += CLIENT_ERROR_SUMMARY_MS + 1;
			plugin.onError?.(ctx, clientError({ status: 402 }));
		});
		assert.equal(lines.length, 2);
		assert.match(lines[1].text, /11 client errors \(4xx\)/);
		assert.equal(
			lines.filter((l) => l.level === "error").length,
			0,
			"a summary is not an error either",
		);
	});
});

describe("what must still be loud", () => {
	it("says nothing for a 5xx, which the router already logs in full", () => {
		const plugin = createLoggingPlugin();
		const lines = capture(() => {
			plugin.onError?.(
				ctx,
				clientError({ status: 500, message: "agent_jobs insert failed" }),
			);
		});
		// logRouterFailure in @agentcash/router prints route, requestId, wallet and
		// stack for anything >= 500. A second one-line copy only made that harder to
		// find, so this hook stays out of the way.
		assert.deepEqual(lines, []);
	});

	it("logs a failure after a settled payment at error level", () => {
		const plugin = createLoggingPlugin();
		const lines = capture(() => {
			plugin.onError?.(
				ctx,
				clientError({
					status: 502,
					settled: true,
					message: "ShotStack production render failed",
					requestId: "req_1",
					verifiedWallet: "0xabc",
				}),
			);
		});
		assert.equal(lines.length, 1);
		assert.equal(lines[0].level, "error");
		assert.match(lines[0].text, /settled payment — the caller was charged/);
	});

	it("keeps alerts at their own level", () => {
		const plugin = createLoggingPlugin();
		const lines = capture(() => {
			plugin.onAlert?.(ctx, {
				level: "error",
				route: "shotstack/render",
				message: "settlement failed",
			} as never);
			plugin.onAlert?.(ctx, {
				level: "warn",
				route: "social/run",
				message: "provider quota low",
			} as never);
		});
		assert.deepEqual(
			lines.map((l) => l.level),
			["error", "warn"],
		);
	});
});

describe("discovery GETs are memoized and CDN-cached", () => {
	it("sets Cache-Control on openapi / llms / health / x402 only", async () => {
		const { GET } = await import("../integrations/agentcash/routes/agent");
		const at = (path: string) => GET(new Request(`https://app.test/api/agent/${path}`));
		for (const path of ["openapi.json", "llms.txt", "health", ".well-known/x402"]) {
			const [first, again] = [await at(path), await at(path)];
			assert.deepEqual([first.status, again.status], [200, 200], path);
			assert.equal(first.headers.get("cache-control"), "public, s-maxage=300, stale-while-revalidate=3600", path);
			// The one that was kept is whole each time it is given out.
			assert.equal(await again.text(), await first.text(), path);
		}
		assert.doesNotMatch((await at("shotstack/render/some-id")).headers.get("cache-control") ?? "", /s-maxage/);
	});
});
