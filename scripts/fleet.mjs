#!/usr/bin/env node
/**
 * scripts/fleet.mjs — Admin CLI for the render fleet.
 *
 *   FLEET_ADMIN_TOKEN=… FLEET_API=https://app.example.com node scripts/fleet.mjs list
 *   node scripts/fleet.mjs cordon <instanceId>
 *   node scripts/fleet.mjs uncordon <instanceId>
 *   node scripts/fleet.mjs probe <instanceId>
 *   node scripts/fleet.mjs unhealthy <instanceId> [reason]
 */
const base = (process.env.FLEET_API || process.env.PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");
const token = process.env.FLEET_ADMIN_TOKEN;
if (!token) {
	console.error("FLEET_ADMIN_TOKEN is required");
	process.exit(1);
}

const [op, instanceId, ...rest] = process.argv.slice(2);
if (!op) {
	console.error("usage: fleet.mjs list|register|cordon|uncordon|probe|unhealthy|set-url <instanceId> [args]");
	process.exit(1);
}

async function get() {
	const res = await fetch(`${base}/api/fleet/machines`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
	return res.json();
}

async function post(body) {
	const res = await fetch(`${base}/api/fleet/machines`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
	return res.json();
}

if (op === "list") {
	const data = await get();
	console.log(JSON.stringify(data, null, 2));
} else if (op === "register") {
	console.log(
		JSON.stringify(
			await post({
				op: "register",
				instanceId,
				controlUrl: rest[0],
				controlToken: rest[1],
			}),
			null,
			2,
		),
	);
} else if (op === "cordon") {
	console.log(JSON.stringify(await post({ op: "cordon", instanceId }), null, 2));
} else if (op === "uncordon") {
	console.log(JSON.stringify(await post({ op: "uncordon", instanceId }), null, 2));
} else if (op === "probe") {
	console.log(JSON.stringify(await post({ op: "probe", instanceId }), null, 2));
} else if (op === "unhealthy") {
	console.log(
		JSON.stringify(
			await post({ op: "unhealthy", instanceId, reason: rest.join(" ") || "cli" }),
			null,
			2,
		),
	);
} else if (op === "set-url") {
	console.log(
		JSON.stringify(await post({ op: "set-url", instanceId, controlUrl: rest[0] }), null, 2),
	);
} else {
	console.error("unknown op", op);
	process.exit(1);
}
