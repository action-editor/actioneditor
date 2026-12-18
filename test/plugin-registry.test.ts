/**
 * The desktop app's list of plugins and how a row of it changes
 * (lib/desktop/plugin-registry.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { type PluginPermission, shortPluginId } from "../lib/desktop/plugin-manifest";
import {
	disableRow,
	enableRow,
	FILES_CHANGED,
	findRow,
	installRefusal,
	installRow,
	MANIFEST_CHANGED,
	type PluginRow,
	parseRegistry,
	permissionsToApprove,
	recheckRow,
	removeRow,
	revokeGrant,
	serializeRegistry,
} from "../lib/desktop/plugin-registry";

const ID = "com.example.hello";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = "2026-12-01T10:00:00.000Z";

function manifest(over: { id?: string; version?: string; permissions?: PluginPermission[] } = {}) {
	return { id: over.id ?? ID, version: over.version ?? "1.0.0", permissions: over.permissions ?? (["project.read", "network:hooks.example.com"] as PluginPermission[]) };
}

function added(rows: PluginRow[] = [], over: Parameters<typeof manifest>[0] = {}, extra: { source?: "package" | "folder"; dir?: string; hash?: string } = {}) {
	const m = manifest(over);
	const change = installRow(rows, {
		manifest: m,
		source: extra.source ?? "package",
		dir: extra.dir ?? `/data/plugins/${m.id}/${m.version}`,
		hash: extra.hash ?? HASH_A,
		now: NOW,
	});
	assert.ok(change.ok, change.ok ? "" : change.error);
	return change;
}

function on(rows: PluginRow[], over: Parameters<typeof manifest>[0] = {}, hash = HASH_A) {
	const change = enableRow(rows, over.id ?? ID, { manifest: manifest(over), hash });
	assert.ok(change.ok, change.ok ? "" : change.error);
	return change;
}

test("a plugin is added switched off, with nothing granted", () => {
	const { rows, row } = added();
	assert.equal(rows.length, 1);
	assert.deepEqual(row, {
		id: ID,
		version: "1.0.0",
		source: "package",
		dir: `/data/plugins/${ID}/1.0.0`,
		hash: HASH_A,
		enabled: false,
		grants: [],
		lastError: null,
		installedAt: NOW,
	});
});

test("switching on stores what the manifest asks for, with the hash it was approved against", () => {
	const { row } = on(added().rows, {}, HASH_B);
	assert.equal(row.enabled, true);
	assert.equal(row.hash, HASH_B);
	assert.deepEqual(row.grants, ["project.read", "network:hooks.example.com"]);
	assert.equal(enableRow([], ID, { manifest: manifest(), hash: HASH_A }).ok, false);
	// The files turned out to be another plugin's.
	assert.equal(enableRow(added().rows, ID, { manifest: manifest({ id: "com.example.other" }), hash: HASH_A }).ok, false);
});

test("an update to a higher version is switched off and keeps only the grants it still asks for", () => {
	const before = on(added().rows).rows;
	const change = added(before, { version: "1.1.0", permissions: ["network:hooks.example.com", "media.read"] }, { hash: HASH_B });
	assert.equal(change.rows.length, 1);
	assert.equal(change.row.version, "1.1.0");
	assert.equal(change.row.enabled, false);
	assert.equal(change.row.hash, HASH_B);
	// project.read was dropped by the new manifest; media.read is new and not yet approved.
	assert.deepEqual(change.row.grants, ["network:hooks.example.com"]);
	assert.deepEqual(permissionsToApprove(change.row, manifest({ permissions: ["network:hooks.example.com", "media.read"] })), [
		{ permission: "network:hooks.example.com", approvedBefore: true },
		{ permission: "media.read", approvedBefore: false },
	]);
});

test("the same or a lower version is refused", () => {
	const rows = added([], { version: "1.2.0" }).rows;
	assert.match(installRefusal(rows, { id: ID, version: "1.2.0", source: "package" }) ?? "", /already installed/);
	assert.match(installRefusal(rows, { id: ID, version: "1.1.9", source: "package" }) ?? "", /newer version/);
	assert.match(installRefusal(rows, { id: ID, version: "1.2.0-beta.1", source: "package" }) ?? "", /newer version/);
	assert.equal(installRefusal(rows, { id: ID, version: "1.2.1", source: "package" }), null);
	const refused = installRow(rows, { manifest: manifest({ version: "1.0.0" }), source: "package", dir: "/x", hash: HASH_B, now: NOW });
	assert.equal(refused.ok, false);
});

test("an id whose short id another plugin already has is refused", () => {
	// Two real ids that shorten to the same thing are thirty-two bits apart, so the shortening is stood in for here.
	const lastWord = (id: string) => id.slice(id.lastIndexOf(".") + 1);
	const pair = ["com.example.tool", "org.copycat.tool"] as const;
	assert.notEqual(shortPluginId(pair[0]), shortPluginId(pair[1]));
	const rows = added([], { id: pair[0] }).rows;
	assert.equal(installRefusal(rows, { id: pair[1], version: "1.0.0", source: "package" }), null);
	assert.match(installRefusal(rows, { id: pair[1], version: "1.0.0", source: "package" }, lastWord) ?? "", /cannot be added beside "com\.example\.tool"/);
	assert.match(installRefusal(rows, { id: pair[1], version: "1.0.0", source: "folder", dir: "/dev/x" }, lastWord) ?? "", /cannot be added beside/);
	// The same id again is an update, not a clash; an unrelated id is fine.
	assert.equal(installRefusal(rows, { id: pair[0], version: "2.0.0", source: "package" }, lastWord), null);
	assert.equal(installRefusal(rows, { id: "org.other.thing", version: "1.0.0", source: "package" }, lastWord), null);
});

test("a package and a developer folder never replace each other", () => {
	const packaged = added().rows;
	assert.match(installRefusal(packaged, { id: ID, version: "9.0.0", source: "folder", dir: "/dev/hello" }) ?? "", /already installed from a file/);
	const folder = added([], {}, { source: "folder", dir: "/dev/hello" }).rows;
	assert.match(installRefusal(folder, { id: ID, version: "9.0.0", source: "package" }) ?? "", /developer folder/);
	assert.match(installRefusal(folder, { id: ID, version: "1.0.0", source: "folder", dir: "/dev/elsewhere" }) ?? "", /another folder/);
	// The same folder again, at any version: loaded afresh, switched off, grants it still asks for kept.
	const again = added(on(folder).rows, { version: "0.9.0", permissions: ["project.read"] }, { source: "folder", dir: "/dev/hello", hash: HASH_B });
	assert.equal(again.row.enabled, false);
	assert.deepEqual(again.row.grants, ["project.read"]);
});

test("switching off keeps the grants; taking one back keeps the plugin on", () => {
	const rows = on(added().rows).rows;
	const off = disableRow(rows, ID);
	assert.ok(off.ok);
	assert.equal(off.row.enabled, false);
	assert.deepEqual(off.row.grants, ["project.read", "network:hooks.example.com"]);

	const revoked = revokeGrant(rows, ID, "network:hooks.example.com");
	assert.ok(revoked.ok);
	assert.equal(revoked.row.enabled, true);
	assert.deepEqual(revoked.row.grants, ["project.read"]);
	assert.equal(revokeGrant(revoked.rows, ID, "network:hooks.example.com").ok, false);
	assert.equal(revokeGrant(rows, "com.example.none", "project.read").ok, false);
	assert.equal(disableRow(rows, "com.example.none").ok, false);
});

test("removing takes the row out and says which it was", () => {
	const rows = added(added().rows, { id: "com.example.second" }).rows;
	const change = removeRow(rows, ID);
	assert.ok(change.ok);
	assert.equal(change.removed.id, ID);
	assert.deepEqual(
		change.rows.map((row) => row.id),
		["com.example.second"],
	);
	assert.equal(removeRow(change.rows, ID).ok, false);
});

test("on start: a switched-on plugin whose files changed is switched off and says why", () => {
	const row = on(added().rows).row;
	assert.equal(recheckRow(row, { ok: true, hash: HASH_A }), row);

	const changed = recheckRow(row, { ok: true, hash: HASH_B });
	assert.equal(changed.enabled, false);
	assert.equal(changed.lastError, FILES_CHANGED);
	// Kept for the prompt that asks again; the old hash stays until the person approves the new files.
	assert.deepEqual(changed.grants, row.grants);
	assert.equal(changed.hash, HASH_A);

	const gone = recheckRow(row, { ok: false, error: "The plugin's folder is not there." });
	assert.equal(gone.enabled, false);
	assert.equal(gone.lastError, "The plugin's folder is not there.");

	const folder = on(added([], {}, { source: "folder", dir: "/dev/hello" }).rows).row;
	assert.equal(recheckRow(folder, { ok: true, hash: HASH_B }).lastError, MANIFEST_CHANGED);

	// A plugin that is off is left as it is.
	const off = added().row;
	assert.equal(recheckRow(off, { ok: true, hash: HASH_B }), off);
});

test("the list survives a round trip, and a damaged one is no list", () => {
	const rows = on(added(added().rows, { id: "com.example.second" }, { source: "folder", dir: "/dev/second" }).rows).rows;
	assert.deepEqual(parseRegistry(serializeRegistry(rows)), rows);
	assert.deepEqual(parseRegistry(""), []);
	assert.deepEqual(parseRegistry("{"), []);
	assert.deepEqual(parseRegistry("[]"), []);
	assert.deepEqual(parseRegistry(JSON.stringify({ version: 99, plugins: rows })), []);
});

test("rows that are not rows are left out, and nothing in one is trusted", () => {
	const good = added().row;
	const text = JSON.stringify({
		version: 1,
		plugins: [
			null,
			"x",
			{ ...good, id: "Not An Id" },
			{ ...good, id: "com.example.badhash", hash: "zz" },
			{ ...good, id: "com.example.badsource", source: "the-web" },
			{ ...good, id: "com.example.nodir", dir: "" },
			{ ...good, id: "com.example.badversion", version: "one" },
			{ ...good, enabled: "yes", grants: ["project.read", "project.read", "fly", 7, "network:*.example.com"], lastError: 5, installedAt: 9 },
			{ ...good, version: "2.0.0" },
		],
	});
	const rows = parseRegistry(text);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0], { ...good, enabled: false, grants: ["project.read"], lastError: null, installedAt: "" });
	assert.equal(findRow(rows, ID)?.version, "1.0.0");
});
