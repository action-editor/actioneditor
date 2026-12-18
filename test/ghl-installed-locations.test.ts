/**
 * After an agency install, the sub-accounts HighLevel lists as installed are
 * connected without anyone typing a location id (lib/ghl/installed-locations.ts).
 */
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { connectAgencyLocations, listInstalledLocations } from "@/lib/ghl/installed-locations";

async function main() {
	// Listing: asks with the agency token, our app id, isInstalled=true; pages; skips false rows.
	const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
	const pages = [
		{
			locations: [
				...Array.from({ length: 100 }, (_, i) => ({ _id: `loc${i}`, name: `Sub ${i}`, isInstalled: true })),
			],
			count: 102,
		},
		{ locations: [{ _id: "locX", name: " Shared ", isInstalled: true }, { _id: "locOff", isInstalled: false }], count: 102 },
	];
	const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url, headers: init?.headers as Record<string, string> });
		const page = Number(url.searchParams.get("skip")) / 100;
		return new Response(JSON.stringify(pages[page] ?? { locations: [] }), { status: 200 });
	}) as typeof fetch;
	const listed = await listInstalledLocations("agency-tok", "comp1", { appId: "app1", fetchImpl: fakeFetch });
	assert.equal(calls.length, 2, "second page fetched, then stopped at count");
	assert.equal(calls[0].url.pathname, "/oauth/installedLocations");
	assert.equal(calls[0].url.searchParams.get("companyId"), "comp1");
	assert.equal(calls[0].url.searchParams.get("appId"), "app1");
	assert.equal(calls[0].url.searchParams.get("isInstalled"), "true");
	assert.equal(calls[0].headers.Authorization, "Bearer agency-tok");
	assert.equal(calls[0].headers.Version, "2021-07-28");
	assert.equal(listed.length, 101);
	assert.deepEqual(listed.at(-1), { id: "locX", name: "Shared" });
	assert.ok(!listed.some((l) => l.id === "locOff"), "a row marked not installed is left out");

	// Listing: an error answer throws (the page falls back to typing).
	const failing = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
	await assert.rejects(listInstalledLocations("t", "c", { appId: "a", fetchImpl: failing }), /401/);
	await assert.rejects(listInstalledLocations("t", "c", { appId: null, fetchImpl: failing }), /GHL_CLIENT_ID/);

	// Connecting: one upsert per location with the minted token; a failed mint is reported, others go on.
	const upserts: Array<Record<string, unknown>> = [];
	const supabase = {
		from: (table: string) => ({
			upsert: async (row: Record<string, unknown>, opts: { onConflict: string }) => {
				assert.equal(table, "ghl_locations");
				assert.equal(opts.onConflict, "location_id");
				upserts.push(row);
				return { error: null };
			},
		}),
	} as unknown as SupabaseClient;
	const results = await connectAgencyLocations(
		supabase,
		{ id: "conn1", user_id: "user1", company_id: "comp1", access_token: "agency-tok" },
		[{ id: "good", name: "Shared" }, { id: "bad" }],
		{
			mintToken: async (tok, company, loc) => {
				assert.equal(tok, "agency-tok");
				assert.equal(company, "comp1");
				if (loc === "bad") throw new Error("GHL location token failed: 400");
				return { access_token: `at-${loc}`, refresh_token: `rt-${loc}`, expires_in: 3600 } as never;
			},
		},
	);
	assert.deepEqual(results, [
		{ locationId: "good", ok: true },
		{ locationId: "bad", ok: false, error: "GHL location token failed: 400" },
	]);
	assert.equal(upserts.length, 1);
	assert.equal(upserts[0].location_id, "good");
	assert.equal(upserts[0].location_name, "Shared");
	assert.equal(upserts[0].connection_id, "conn1");
	assert.equal(upserts[0].user_id, "user1");
	assert.equal(upserts[0].access_token, "at-good");
	assert.equal(upserts[0].is_active, true);

	console.log("ghl-installed-locations: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
