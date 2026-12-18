/**
 * Write our own file index rows for HighLevel files that are already selected
 * in a pipeline or a project, from the id, name and address stored with the
 * selection (lib/storage/provider-file-index.ts indexSelectedFiles).
 *
 * Usage:
 *   npx tsx scripts/backfill-provider-file-index.ts            # count only
 *   npx tsx scripts/backfill-provider-file-index.ts --write    # write rows
 *
 * It never calls HighLevel. It reads only the selection out of each settings
 * row, a page at a time, and can be run again: rows are upserts.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

const WRITE = process.argv.includes("--write");
const PAGE = 200;

async function main() {
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const { indexSelectedFiles, selectionRowsToIndex } = await import(
		"@/lib/storage/provider-file-index"
	);
	const supabase = getServiceSupabase();
	let rows = 0;
	let holders = 0;

	const pass = async (
		table: "pipeline_configs" | "projects",
		ownerColumn: string,
		selection: string,
	) => {
		for (let from = 0; ; from += PAGE) {
			const { data, error } = await supabase
				.from(table)
				.select(`id, ${ownerColumn}, files:${selection}`)
				.order("id")
				.range(from, from + PAGE - 1);
			if (error) throw new Error(`${table}: ${error.message}`);
			const page = (data ?? []) as unknown as Record<string, unknown>[];
			for (const row of page) {
				const userId = String(row[ownerColumn] ?? "");
				if (!userId || !row.files) continue;
				const found = selectionRowsToIndex(userId, row.files).length;
				if (found === 0) continue;
				holders++;
				rows += WRITE
					? await indexSelectedFiles(supabase, userId, row.files)
					: found;
			}
			if (page.length < PAGE) break;
		}
	};

	await pass("pipeline_configs", "user_id", "generation_settings->selectedFiles");
	await pass("projects", "owner_id", "selected_sources");
	console.log(
		`${WRITE ? "wrote" : "would write"} ${rows} rows from ${holders} pipelines and projects`,
	);
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
