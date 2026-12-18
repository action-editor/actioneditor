#!/usr/bin/env node
/**
 * One-off: update Position Y of the "Content Rewards AI" title clip
 * (AD_APPLE_NOTES_NAME_1) in ALL Apple Notes templates (builtin + copies).
 *
 * Sets padding.top to 120 → inspector Position Y = (120 - 540) = -420 px
 * on a 1080×1080 canvas.
 *
 * Usage:
 *   pnpm dotenv -e .env.local -- node scripts/fix-apple-notes-copy-position.mjs
 */

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
	console.error("Missing PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
	process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
	auth: { persistSession: false, autoRefreshToken: false },
});

const TARGET_ALIAS = "AD_APPLE_NOTES_NAME_1";
const NEW_PADDING_TOP = 120; // → Position Y = -420 on 1080px canvas

async function main() {
	// Find ALL templates with "Apple Notes" in the name
	const { data: rows, error: findErr } = await supabase
		.from("shotstack_templates")
		.select("id, name, is_builtin, edit")
		.ilike("name", "%Apple Notes%");

	if (findErr) {
		console.error("Query failed:", findErr.message);
		process.exit(1);
	}

	if (!rows || rows.length === 0) {
		console.error("No Apple Notes templates found.");
		process.exit(1);
	}

	console.log(`Found ${rows.length} Apple Notes template(s):\n`);

	for (const row of rows) {
		console.log(`  [${row.id}] "${row.name}" (builtin=${row.is_builtin})`);
		const edit = row.edit;
		if (!edit?.timeline?.tracks) {
			console.warn(`    → No timeline tracks — skipping.`);
			continue;
		}

		let patched = false;
		for (const track of edit.timeline.tracks) {
			for (const clip of track.clips || []) {
				if (clip.alias === TARGET_ALIAS) {
					const oldTop = clip.asset?.padding?.top;
					if (!clip.asset) clip.asset = {};
					if (!clip.asset.padding) clip.asset.padding = {};
					clip.asset.padding.top = NEW_PADDING_TOP;
					console.log(`    → ${TARGET_ALIAS}: padding.top ${oldTop} → ${NEW_PADDING_TOP}`);
					patched = true;
				}
			}
		}

		if (!patched) {
			console.warn(`    → Clip "${TARGET_ALIAS}" not found — skipping.`);
			continue;
		}

		const { error: updateErr } = await supabase
			.from("shotstack_templates")
			.update({ edit, updated_at: new Date().toISOString() })
			.eq("id", row.id);

		if (updateErr) {
			console.error(`    → Update failed:`, updateErr.message);
		} else {
			console.log(`    → ✔ Updated successfully.`);
		}
	}
}

main().catch((err) => {
	console.error("Fatal:", err);
	process.exit(1);
});
