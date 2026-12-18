#!/usr/bin/env node
/**
 * Lists the public model mirror bucket and reports every object whose license
 * forbids hosting it (third-party/restricted-models.json). With --delete it
 * removes them. Run by .github/workflows/audit-model-bucket.yml, or locally:
 *
 *   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=… \
 *     node scripts/models-bucket-audit.mjs [--delete]
 *
 * Without --delete nothing changes. It also prints every top-level repo in the
 * bucket with its size, so a person can spot anything the list does not know.
 */
import { restrictedReason } from "./licenses/restricted-models.mjs";

const URL_BASE = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const BUCKET = process.env.MODEL_MIRROR_BUCKET || "models";
const DELETE = process.argv.includes("--delete");
if (!URL_BASE || !KEY) {
	console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
	process.exit(1);
}
const headers = { Authorization: `Bearer ${KEY}`, apikey: KEY, "content-type": "application/json" };

async function list(prefix) {
	const out = [];
	for (let offset = 0; ; offset += 1000) {
		const res = await fetch(`${URL_BASE}/storage/v1/object/list/${BUCKET}`, {
			method: "POST",
			headers,
			body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "name", order: "asc" } }),
		});
		if (!res.ok) throw new Error(`list ${prefix || "/"}: ${res.status} ${await res.text()}`);
		const page = await res.json();
		out.push(...page);
		if (page.length < 1000) return out;
	}
}

async function walk(prefix = "", files = []) {
	for (const item of await list(prefix)) {
		const key = prefix ? `${prefix}/${item.name}` : item.name;
		if (item.id === null) await walk(key, files);
		else files.push({ key, size: Number(item.metadata?.size ?? 0) });
	}
	return files;
}

const files = await walk();
const byRepo = new Map();
for (const f of files) {
	const repo = f.key.split("/").slice(0, 2).join("/");
	const r = byRepo.get(repo) ?? { files: 0, bytes: 0 };
	r.files++;
	r.bytes += f.size;
	byRepo.set(repo, r);
}
console.log(`${files.length} objects in bucket "${BUCKET}":`);
for (const [repo, r] of [...byRepo].sort()) {
	const reason = restrictedReason(`${repo}/`);
	console.log(`  ${reason ? "RESTRICTED " : "           "}${repo}  ${r.files} files, ${(r.bytes / 1e6).toFixed(1)} MB${reason ? `  (${reason})` : ""}`);
}

const restricted = files.filter((f) => restrictedReason(f.key));
console.log(`\n${restricted.length} restricted objects, ${(restricted.reduce((n, f) => n + f.size, 0) / 1e9).toFixed(2)} GB.`);
for (const f of restricted) console.log(`  ${f.key}  (${restrictedReason(f.key)})`);

if (!DELETE) {
	console.log("\nDry run. Pass --delete to remove them.");
	process.exit(0);
}
for (let i = 0; i < restricted.length; i += 500) {
	const prefixes = restricted.slice(i, i + 500).map((f) => f.key);
	const res = await fetch(`${URL_BASE}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers, body: JSON.stringify({ prefixes }) });
	if (!res.ok) throw new Error(`delete: ${res.status} ${await res.text()}`);
	console.log(`deleted ${prefixes.length}`);
}
const left = (await walk()).filter((f) => restrictedReason(f.key));
if (left.length) {
	console.error(`${left.length} restricted objects are still there.`);
	process.exit(1);
}
console.log("No restricted objects left.");
