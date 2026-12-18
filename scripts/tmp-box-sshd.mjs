/**
 * One-shot: start sshd on a worker and print box-stat (no tokens).
 * Usage: node --env-file=.env.local scripts/tmp-box-sshd.mjs clore-106261
 */
import { createClient } from "@supabase/supabase-js";

const instanceId = process.argv[2] || "clore-106261";
const url = process.env.PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
	console.error("missing supabase env");
	process.exit(1);
}
const sb = createClient(url, key, { auth: { persistSession: false } });
const { data, error } = await sb
	.from("worker_instances")
	.select("instance_id, control_url, control_token")
	.eq("instance_id", instanceId)
	.maybeSingle();
if (error || !data?.control_url || !data?.control_token) {
	console.error("no control endpoint", error?.message || "missing row");
	process.exit(1);
}
const base = String(data.control_url).replace(/\/$/, "");
const headers = { Authorization: `Bearer ${data.control_token}` };
const sshd = await fetch(`${base}/control/sshd`, { method: "POST", headers });
const sshdBody = await sshd.json().catch(() => null);
const stat = await fetch(`${base}/control/box-stat`, { headers });
const statBody = await stat.json().catch(() => null);
console.log(
	JSON.stringify(
		{
			instanceId,
			controlHost: new URL(base).host,
			sshdStatus: sshd.status,
			sshd: sshdBody,
			boxStatStatus: stat.status,
			boxStat: statBody,
		},
		null,
		2,
	),
);
