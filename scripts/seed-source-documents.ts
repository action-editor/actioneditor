/**
 * Upload a directory of markdown files into My Files and attach them to a
 * project's source kit — the same path as `source_create_document`.
 *
 *   dotenv -e .env.local -- tsx scripts/seed-source-documents.ts \
 *     --user-id UUID --project-id UUID \
 *     --folder-name "Create Apps With AI" \
 *     --dir /path/to/chapters
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { config } from "dotenv";
import { createDocumentSource } from "../lib/mcp/create-document";
import { addFilesToProjectSourceKit } from "../lib/source/project-kit-db";
import { getServiceSupabase } from "../lib/supabase/service";
import { ensureSharedGhlNamedFolder } from "../integrations/highlevel/shared-storage";
import { uploadToSharedMyFiles } from "../lib/my-files/upload";

config({ path: ".env.local" });

function arg(name: string): string {
	const i = process.argv.indexOf(name);
	const v = i >= 0 ? process.argv[i + 1] : "";
	if (!v || v.startsWith("--")) {
		throw new Error(`Missing ${name}`);
	}
	return v;
}

async function main() {
	const userId = arg("--user-id");
	const projectId = arg("--project-id");
	const folderName = arg("--folder-name");
	const dir = arg("--dir");
	const supabase = getServiceSupabase();

	const files = readdirSync(dir)
		.filter((n) => /\.(md|markdown|txt)$/i.test(n))
		.sort();
	if (files.length === 0) throw new Error(`No documents in ${dir}`);

	for (const name of files) {
		const markdown = readFileSync(join(dir, name), "utf8");
		const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
		const title =
			heading ||
			basename(name, ".md")
				.replace(/^\d+-/, "")
				.replace(/-/g, " ");
		const created = await createDocumentSource({
			userId,
			title,
			markdown,
			filename: name,
			createFolderName: folderName,
			projectId,
			upload: uploadToSharedMyFiles,
			ensureFolder: ensureSharedGhlNamedFolder,
			addToProjectKit: (id, kitFiles) =>
				addFilesToProjectSourceKit(supabase, id, kitFiles),
		});
		console.log(name, created.fileId, created.url, created.selectedKey);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
