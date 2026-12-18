/**
 * Every scheduled route runs lib/cron/auth.ts `cronRefusal` first. It used to
 * be a copy in each route that let every request through when CRON_SECRET was
 * unset, so a self-hosted copy without the variable exposed fleet-rerent (Clore
 * SSH endpoints, renting and cancelling machines) and every sweep to anyone.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cronRefusal, isLocalDevRequest } from "../lib/cron/auth";

const env = process.env as Record<string, string | undefined>;

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
	return async () => {
		const saved: Record<string, string | undefined> = {};
		for (const k of Object.keys(vars)) {
			saved[k] = env[k];
			if (vars[k] === undefined) delete env[k];
			else env[k] = vars[k];
		}
		try {
			await fn();
		} finally {
			for (const k of Object.keys(saved)) {
				if (saved[k] === undefined) delete env[k];
				else env[k] = saved[k];
			}
		}
	};
}

const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const SITE = "https://example.com/api/cron/fleet-rerent";
const LOCAL = "http://localhost:3000/api/cron/fleet-rerent";

test(
	"unset secret: refused with 503 naming the variable",
	withEnv({ CRON_SECRET: undefined, NODE_ENV: "production", VERCEL: undefined }, async () => {
		const res = cronRefusal(req(SITE));
		assert.ok(res);
		assert.equal(res.status, 503);
		assert.match(((await res.json()) as { error: string }).error, /CRON_SECRET/);
		// Even with a bearer header, and even on localhost in a production build.
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer " }))?.status, 503);
		assert.equal(cronRefusal(req(LOCAL))?.status, 503);
	}),
);

test(
	"empty secret counts as unset",
	withEnv({ CRON_SECRET: "", NODE_ENV: "production", VERCEL: undefined }, () => {
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer " }))?.status, 503);
	}),
);

test(
	"secret set: wrong or missing header is 401, the right one passes",
	withEnv({ CRON_SECRET: "s3cret-value", NODE_ENV: "production" }, () => {
		assert.equal(cronRefusal(req(SITE))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer wrong" }))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer s3cret-valu" }))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "s3cret-value" }))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer s3cret-value-and-more" }))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "bearer s3cret-value" }))?.status, 401);
		assert.equal(cronRefusal(req(SITE, { authorization: "Bearer s3cret-value" })), null);
	}),
);

test(
	"the secret in the query string is ignored",
	withEnv({ CRON_SECRET: "s3cret-value", NODE_ENV: "production" }, () => {
		assert.equal(cronRefusal(req(`${SITE}?secret=s3cret-value&token=s3cret-value&CRON_SECRET=s3cret-value`))?.status, 401);
		assert.equal(cronRefusal(req(`${SITE}?authorization=Bearer%20s3cret-value`))?.status, 401);
	}),
);

test(
	"secret set: localhost in development still needs the header",
	withEnv({ CRON_SECRET: "s3cret-value", NODE_ENV: "development", VERCEL: undefined }, () => {
		assert.equal(cronRefusal(req(LOCAL))?.status, 401);
		assert.equal(cronRefusal(req(LOCAL, { authorization: "Bearer s3cret-value" })), null);
	}),
);

test(
	"unset secret: only a local request in development passes",
	withEnv({ CRON_SECRET: undefined, NODE_ENV: "development", VERCEL: undefined }, () => {
		assert.equal(cronRefusal(req(LOCAL)), null);
		assert.equal(cronRefusal(req("http://127.0.0.1:3000/api/cron/worker-monitor")), null);
		assert.equal(cronRefusal(req("http://[::1]:3000/api/cron/worker-monitor")), null);
		assert.equal(cronRefusal(req(SITE))?.status, 503);
		assert.equal(cronRefusal(req("http://localhost.example.com/api/cron/x"))?.status, 503);
		assert.equal(cronRefusal(req("http://192.168.1.5:3000/api/cron/x"))?.status, 503);
		// A tunnel that forwards a public host to the dev server is not local.
		assert.equal(cronRefusal(req(LOCAL, { "x-forwarded-host": "abc.trycloudflare.com" }))?.status, 503);
		assert.equal(cronRefusal(req(LOCAL, { "x-forwarded-host": "localhost:3000" })), null);
	}),
);

test(
	"the local exception is never reachable in production or on Vercel",
	withEnv({ CRON_SECRET: undefined, NODE_ENV: "production", VERCEL: undefined }, () => {
		assert.equal(isLocalDevRequest(req(LOCAL)), false);
	}),
);

test(
	"the local exception is never reachable on Vercel, whatever NODE_ENV says",
	withEnv({ CRON_SECRET: undefined, NODE_ENV: "development", VERCEL: "1" }, () => {
		assert.equal(isLocalDevRequest(req(LOCAL)), false);
		assert.equal(cronRefusal(req(LOCAL))?.status, 503);
	}),
);

test("every cron route imports the guard and runs it in every handler", () => {
	const dir = join(process.cwd(), "app/api/cron");
	const routes = readdirSync(dir, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => join("app/api/cron", d.name, "route.ts"));
	assert.ok(routes.length >= 9, `found ${routes.length} cron routes`);
	for (const route of routes) {
		const src = readFileSync(join(process.cwd(), route), "utf8");
		assert.match(src, /import \{ cronRefusal \} from "@\/lib\/cron\/auth";/, `${route} imports cronRefusal`);
		const handlers = [...src.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\((\w+)[^)]*\)\s*\{\n([\s\S]*?)\n\}/g)];
		const reexports = /export \{[^}]*\bas (GET|POST|PUT|PATCH|DELETE)\b/.test(src);
		assert.ok(handlers.length > 0 && !reexports, `${route} declares its handlers as functions`);
		for (const [, method, param, body] of handlers) {
			const guard = new RegExp(`const refused = cronRefusal\\(${param}\\);\\n\\tif \\(refused\\) return refused;`);
			assert.match(body, guard, `${route} ${method} runs cronRefusal`);
		}
		assert.doesNotMatch(src, /process\.env\.CRON_SECRET/, `${route} does not check CRON_SECRET by itself`);
		assert.doesNotMatch(src, /cronAuthorized/, `${route} has no local copy of the check`);
	}
});
