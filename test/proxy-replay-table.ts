/**
 * The host and path table proxy.ts is replayed against (test/proxy-replay.test.ts): every kind of host the
 * project answers on, the paths whose answer depends on the host, both methods and a frame. The
 * recorded answers are in test/fixtures/proxy-replay.json; regenerate them only for a change that
 * means to change an answer: `pnpm exec tsx test/proxy-replay-table.ts --write`.
 */
import { writeFileSync } from "node:fs";
import { AppRequest } from "@/src/web/http";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { proxy } from "../proxy";

/** The site's own address and the old domains that forward to it, as /admin → Site would hold them. */
const ADDRESS = "https://www.example.com";
const FORWARD_HOSTS = ["old.example.org", "www.old.example.org"];

const HOSTS = [
	"example.com",
	"www.example.com",
	"old.example.org",
	"www.old.example.org",
	"list.old.example.org",
	"other.example.net",
	"preview.vercel.app",
	"localhost:3000",
];
const PATHS = [
	"/",
	"/?ref=x",
	"/?site=action-editor",
	"/start",
	"/app",
	"/app/media/editor/abc",
	"/workspace/media/editor/abc",
	"/login",
	"/guest",
	"/privacy",
	"/host/editor",
	"/ext/media",
	"/worker",
	"/api/health",
];

export type ReplayRow = { key: string; status: number; location: string | null; rewrite: string | null };

export async function replay(): Promise<ReplayRow[]> {
	const rows: ReplayRow[] = [];
	const env = process.env as Record<string, string | undefined>;
	const nodeEnv = env.NODE_ENV;
	const appUrl = env.PUBLIC_APP_URL;
	env.PUBLIC_APP_URL = ADDRESS;
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, address: ADDRESS, forwardHosts: FORWARD_HOSTS });
	for (const mode of ["production", "development"]) {
	env.NODE_ENV = mode;
	for (const guest of ["1", "0"]) {
		env.PUBLIC_GUEST_EDITOR = guest;
		for (const host of HOSTS) {
			for (const path of PATHS) {
				for (const [method, dest] of [["GET", "document"], ["POST", "document"], ["GET", "iframe"]] as const) {
					const req = new AppRequest(`https://${host}${path}`, {
						method,
						headers: { host, "sec-fetch-dest": dest },
					});
					const res = await proxy(req);
					rows.push({
						key: `${mode} guest=${guest} ${method} ${dest} ${host}${path}`,
						status: res.status,
						location: res.headers.get("location"),
						rewrite: res.headers.get("x-middleware-rewrite"),
					});
				}
			}
		}
	}
	}
	env.NODE_ENV = nodeEnv;
	if (appUrl === undefined) delete env.PUBLIC_APP_URL;
	else env.PUBLIC_APP_URL = appUrl;
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	delete env.PUBLIC_GUEST_EDITOR;
	return rows;
}

if (process.argv.includes("--write")) {
	replay().then((rows) => {
		writeFileSync(new URL("./fixtures/proxy-replay.json", import.meta.url), `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`);
		console.log(`${rows.length} rows written`);
	});
}
