/**
 * One-time migration: send existing pending ghl_scheduled_posts to GHL
 * with scheduleDate so they appear in GHL's Social Planner.
 *
 * Run manually: npx tsx scripts/migrate-pending-to-ghl.ts
 *
 * After running, all previously-pending rows will either be "succeeded"
 * (GHL accepted them) or "failed" (GHL rejected them). The cron will no
 * longer process them.
 */

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL!;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";

if (!SUPABASE_URL || !SUPABASE_KEY) {
	console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
	process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

async function main() {
	console.log("Fetching pending ghl_scheduled_posts...");

	const { data: pendingRows, error } = await supabase
		.from("ghl_scheduled_posts")
		.select("*")
		.eq("status", "pending")
		.order("scheduled_for", { ascending: true });

	if (error) {
		console.error("Failed to fetch pending rows:", error.message);
		process.exit(1);
	}

	if (!pendingRows || pendingRows.length === 0) {
		console.log("No pending rows found. Nothing to migrate.");
		return;
	}

	console.log(`Found ${pendingRows.length} pending row(s) to migrate.\n`);

	let succeeded = 0;
	let failed = 0;
	let skipped = 0;

	for (const row of pendingRows) {
		const scheduledFor = row.scheduled_for;
		const payload = row.payload as Record<string, unknown>;

		// Skip rows with no scheduled time or past-due rows that should have
		// been posted already
		if (!scheduledFor) {
			console.log(`  [SKIP] ${row.id} — no scheduled_for`);
			skipped++;
			continue;
		}

		const scheduledTime = new Date(scheduledFor).getTime();
		if (scheduledTime < Date.now() - 5 * 60_000) {
			// More than 5 minutes past due — mark as failed (too late)
			console.log(`  [EXPIRED] ${row.id} — scheduled_for ${scheduledFor} is past due`);
			await supabase
				.from("ghl_scheduled_posts")
				.update({
					status: "failed",
					last_error: "Migration: past due, not sent to GHL",
					updated_at: new Date().toISOString(),
				})
				.eq("id", row.id);
			failed++;
			continue;
		}

		// Send to GHL with scheduleDate
		const ghlPayload = {
			...payload,
			scheduleDate: scheduledFor,
			status: "scheduled",
		};

		try {
			// We need a valid token for this location. Use the ghlFetch helper.
			const { ghlFetch } = await import("../lib/ghl");

			const res = await ghlFetch(
				row.user_id,
				row.location_id,
				`/social-media-posting/${encodeURIComponent(row.location_id)}/posts`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(ghlPayload),
				},
			);

			const responseJson = await res.json().catch(() => null);

			if (!res.ok) {
				console.log(`  [FAIL] ${row.id} — GHL ${res.status}: ${JSON.stringify(responseJson)}`);
				await supabase
					.from("ghl_scheduled_posts")
					.update({
						status: "failed",
						last_error: `Migration: GHL ${res.status}: ${JSON.stringify(responseJson)}`,
						response: responseJson,
						attempts: (row.attempts || 0) + 1,
						updated_at: new Date().toISOString(),
					})
					.eq("id", row.id);
				failed++;
				continue;
			}

			// Extract GHL post ID
			let ghlPostId: string | null = null;
			if (responseJson && typeof responseJson === "object") {
				ghlPostId =
					responseJson.id ??
					responseJson.postId ??
					(responseJson.post as Record<string, unknown> | undefined)?.id ??
					null;
			}

			console.log(`  [OK] ${row.id} → GHL post ${ghlPostId ?? "(no id)"}`);
			await supabase
				.from("ghl_scheduled_posts")
				.update({
					status: "succeeded",
					ghl_post_id: ghlPostId,
					response: responseJson,
					last_error: null,
					attempts: (row.attempts || 0) + 1,
					updated_at: new Date().toISOString(),
				})
				.eq("id", row.id);
			succeeded++;
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Unknown error";
			console.log(`  [ERROR] ${row.id} — ${msg}`);
			await supabase
				.from("ghl_scheduled_posts")
				.update({
					status: "failed",
					last_error: `Migration: ${msg}`,
					attempts: (row.attempts || 0) + 1,
					updated_at: new Date().toISOString(),
				})
				.eq("id", row.id);
			failed++;
		}
	}

	console.log(`\nMigration complete: ${succeeded} succeeded, ${failed} failed, ${skipped} skipped.`);
}

main().catch((err) => {
	console.error("Migration failed:", err);
	process.exit(1);
});
