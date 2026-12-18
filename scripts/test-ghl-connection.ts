/**
 * Quick diagnostic script to test the GHL API connection.
 * Run: npx tsx scripts/test-ghl-connection.ts
 */

import "dotenv/config";

const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL!;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

async function main() {
	console.log("=== GHL Connection Diagnostic ===\n");

	// Check env vars
	const envVars = ["GHL_CLIENT_ID", "GHL_CLIENT_SECRET", "GHL_REDIRECT_URI", "GHL_API_BASE"];
	for (const v of envVars) {
		const val = process.env[v];
		console.log(`  ${v}: ${val ? `✅ set (${val.slice(0, 20)}...)` : "❌ MISSING"}`);
	}
	console.log(`  SUPABASE_URL: ${SUPABASE_URL ? "✅ set" : "❌ MISSING"}`);
	console.log(`  SUPABASE_KEY: ${SUPABASE_KEY ? "✅ set" : "❌ MISSING"}`);
	console.log();

	if (!SUPABASE_URL || !SUPABASE_KEY) {
		console.error("Missing Supabase credentials");
		process.exit(1);
	}

	// Query ghl_locations for active locations
	const { createClient } = await import("@supabase/supabase-js");
	const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

	const { data: locations, error: locErr } = await supabase
		.from("ghl_locations")
		.select("id, location_id, access_token, refresh_token, token_expires_at, is_active, connection_id, updated_at")
		.eq("is_active", true);

	if (locErr) {
		console.error("❌ Failed to query ghl_locations:", locErr.message);
		process.exit(1);
	}

	console.log(`Found ${locations?.length ?? 0} active GHL locations:\n`);

	for (const loc of locations || []) {
		const expiresAt = new Date(loc.token_expires_at);
		const isExpired = Date.now() > expiresAt.getTime();
		const hasToken = loc.access_token && loc.access_token !== "pending" && loc.access_token !== "pending-link";
		const hasRefresh = loc.refresh_token && loc.refresh_token !== "pending" && loc.refresh_token !== "pending-link";
		
		console.log(`📍 Location: ${loc.location_id}`);
		console.log(`   DB ID: ${loc.id}`);
		console.log(`   Connection ID: ${loc.connection_id}`);
		console.log(`   Access token: ${hasToken ? `✅ present (${loc.access_token.slice(0, 20)}...)` : `❌ ${loc.access_token || "NULL"}`}`);
		console.log(`   Refresh token: ${hasRefresh ? `✅ present (${loc.refresh_token.slice(0, 20)}...)` : `❌ ${loc.refresh_token || "NULL"}`}`);
		console.log(`   Token expires: ${expiresAt.toISOString()} ${isExpired ? "❌ EXPIRED" : "✅ valid"}`);
		console.log(`   Updated: ${loc.updated_at}`);

		// Try to use the token (or refresh if expired)
		if (hasToken) {
			const tokenToUse = isExpired ? null : loc.access_token;
			
			if (!tokenToUse && hasRefresh) {
				console.log(`   🔄 Token expired, attempting refresh...`);
				try {
					const refreshRes = await fetch(`${GHL_API_BASE}/oauth/token`, {
						method: "POST",
						headers: {
							Accept: "application/json",
							"Content-Type": "application/x-www-form-urlencoded",
						},
						body: new URLSearchParams({
							client_id: process.env.GHL_CLIENT_ID!,
							client_secret: process.env.GHL_CLIENT_SECRET!,
							grant_type: "refresh_token",
							refresh_token: loc.refresh_token,
							user_type: "Location",
							redirect_uri: process.env.GHL_REDIRECT_URI!,
						}),
					});

					if (refreshRes.ok) {
						const refreshData = await refreshRes.json();
						console.log(`   ✅ Token refresh succeeded!`);
						console.log(`   New access_token: ${refreshData.access_token?.slice(0, 20)}...`);
						console.log(`   New refresh_token: ${refreshData.refresh_token?.slice(0, 20)}...`);
						console.log(`   Expires in: ${refreshData.expires_in}s`);

						// Save the refreshed tokens
						const newExpiresAt = new Date(Date.now() + refreshData.expires_in * 1000).toISOString();
						const { error: updateErr } = await supabase
							.from("ghl_locations")
							.update({
								access_token: refreshData.access_token,
								refresh_token: refreshData.refresh_token || loc.refresh_token,
								token_expires_at: newExpiresAt,
								updated_at: new Date().toISOString(),
							})
							.eq("id", loc.id);

						if (updateErr) {
							console.log(`   ⚠️ Failed to save refreshed tokens: ${updateErr.message}`);
						} else {
							console.log(`   ✅ Refreshed tokens saved to DB`);
						}

						// Test API call with refreshed token
						await testApiCall(refreshData.access_token, loc.location_id);
					} else {
						const errBody = await refreshRes.text();
						console.log(`   ❌ Token refresh FAILED: ${refreshRes.status} ${errBody.slice(0, 300)}`);
					}
				} catch (err) {
					console.log(`   ❌ Token refresh exception: ${err}`);
				}
			} else if (tokenToUse) {
				// Token still valid, test API
				await testApiCall(tokenToUse, loc.location_id);
			}
		}
		console.log();
	}

	// Also check ghl_connections
	const { data: connections } = await supabase
		.from("ghl_connections")
		.select("id, company_id, ghl_user_id, user_type, status, updated_at")
		.limit(10);

	console.log(`\n=== GHL Connections (${connections?.length ?? 0}) ===`);
	for (const conn of connections || []) {
		console.log(`  Connection ${conn.id}: company=${conn.company_id}, userType=${conn.user_type}, status=${conn.status}, updated=${conn.updated_at}`);
	}

	// Check recent ghl_scheduled_posts
	const { data: recentPosts } = await supabase
		.from("ghl_scheduled_posts")
		.select("id, status, scheduled_for, last_error, ghl_post_id, created_at")
		.order("created_at", { ascending: false })
		.limit(5);

	console.log(`\n=== Recent GHL Scheduled Posts (${recentPosts?.length ?? 0}) ===`);
	for (const post of recentPosts || []) {
		console.log(`  ${post.id}: status=${post.status}, scheduled=${post.scheduled_for}, ghlPostId=${post.ghl_post_id || "NONE"}, error=${post.last_error || "none"}, created=${post.created_at}`);
	}
}

async function testApiCall(token: string, locationId: string) {
	try {
		// Test: GET accounts for this location
		const url = `${GHL_API_BASE}/social-media-posting/${encodeURIComponent(locationId)}/accounts`;
		console.log(`   🧪 Testing API call: GET ${url.replace(GHL_API_BASE, "")}`);

		const res = await fetch(url, {
			method: "GET",
			headers: {
				Accept: "application/json",
				Version: "v3",
				Authorization: `Bearer ${token}`,
			},
		});

		if (res.ok) {
			const data = await res.json();
			const keys = Object.keys(data);
			console.log(`   ✅ API call succeeded! Response keys: ${keys.join(", ")}`);
			
			// Count accounts by platform
			const results = data.results && typeof data.results === "object" ? data.results : data;
			for (const key of Object.keys(results)) {
				if (Array.isArray(results[key])) {
					console.log(`      ${key}: ${results[key].length} account(s)`);
				}
			}
		} else {
			const errBody = await res.text();
			console.log(`   ❌ API call FAILED: ${res.status} ${errBody.slice(0, 300)}`);
		}
	} catch (err) {
		console.log(`   ❌ API call exception: ${err}`);
	}
}

main().catch(console.error);
