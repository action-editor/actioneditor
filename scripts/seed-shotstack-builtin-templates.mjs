#!/usr/bin/env node
/**
 * Seed built-in generator templates into `shotstack_templates`.
 *
 * Sources:
 *   1. Remote: `generator/templates/<slug>/template.json` from the
 *      `contentrewardsai/ExtensibleContentExtension` repo (at a pinned commit).
 *   2. Local: JSON files in `scripts/local-templates/<slug>.json` that ship
 *      with this repo (new templates not yet pushed to the extension repo).
 *
 * Inserts rows with `is_builtin = true, user_id = null` so every
 * authenticated extension user sees the same starter library.
 *
 * Safe to re-run: a built-in that already exists (matched on `source_path`)
 * is left as it is, because built-ins are also repaired in the database
 * (narration converted to hosted audio, caption SRTs, text positions) and a
 * reseed must not undo that. Pass `--overwrite=<slug>[,<slug>]` to replace
 * the named ones on purpose.
 *
 * A local file wins over a remote template with the same slug.
 * `local-templates/video-rich-captions.json` is the database copy of that
 * built-in after its ShotStack `text-to-speech` clip was converted to hosted
 * narration audio; the extension repo's copy still has the text-to-speech clip.
 *
 * Required env:
 *   PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *
 * Optional env:
 *   EXTENSION_TEMPLATES_REF   Commit SHA / branch / tag to fetch from (default: pinned SHA below)
 *
 * Usage:
 *   pnpm seed:shotstack-builtins
 *   pnpm seed:shotstack-builtins --dry-run
 *   pnpm seed:shotstack-builtins --overwrite=quote-card,lower-third
 *   EXTENSION_TEMPLATES_REF=main pnpm seed:shotstack-builtins
 */

import { createClient } from "@supabase/supabase-js";
import { readdir, readFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";

// Pinned so reseeds are reproducible. Bump when the extension ships new
// built-ins; the upsert is idempotent on `source_path`.
const DEFAULT_REF = "03292705b91d7ae9984f274a28f11cc503775ac8";
const REPO = "contentrewardsai/ExtensibleContentExtension";
const REF = process.env.EXTENSION_TEMPLATES_REF || DEFAULT_REF;
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/${REF}/generator/templates`;

const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes("--dry-run");
/** Slugs whose existing row may be replaced. Everything else is insert-only. */
const OVERWRITE = new Set(
	ARGS.filter((a) => a.startsWith("--overwrite="))
		.flatMap((a) => a.slice("--overwrite=".length).split(","))
		.map((s) => s.trim())
		.filter(Boolean),
);
const UNKNOWN_ARGS = ARGS.filter((a) => a !== "--dry-run" && !a.startsWith("--overwrite="));
if (UNKNOWN_ARGS.length > 0) {
	console.error(`[seed] Unknown argument(s): ${UNKNOWN_ARGS.join(" ")}`);
	process.exit(1);
}

/**
 * Remote templates the app does not offer. They are in the extension repo's
 * manifest but were never a built-in here, so the seed leaves them out.
 */
const SKIP_REMOTE = new Set(["ad-real-estate"]);

const SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
	console.error("[seed] Missing PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
	console.error("[seed] Run via `pnpm dotenv -e .env.local -- pnpm seed:shotstack-builtins`.");
	process.exit(1);
}

async function fetchJson(url) {
	const res = await fetch(url, {
		headers: { Accept: "application/json, */*" },
	});
	if (!res.ok) {
		throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
	}
	return res.json();
}

/** Pull a string replace value out of the ShotStack merge array. */
function readMerge(edit, key) {
	const merge = edit?.merge;
	if (!Array.isArray(merge)) return null;
	for (const entry of merge) {
		if (entry && typeof entry === "object" && entry.find === key) {
			return typeof entry.replace === "string" ? entry.replace : null;
		}
	}
	return null;
}

/** Human-readable name: "Ad Apple Notes" from "ad-apple-notes". */
function slugToName(slug) {
	return slug
		.split("-")
		.map((part) => (part.length === 0 ? part : part[0].toUpperCase() + part.slice(1)))
		.join(" ");
}

/**
 * Insert a built-in template, or replace it when its slug is in `--overwrite`.
 * Returns "inserted" | "updated" | "kept", or false on a database error.
 */
async function upsertTemplate(supabase, slug, edit) {
	const name = readMerge(edit, "__CFS_TEMPLATE_NAME") || slugToName(slug);
	const now = new Date().toISOString();

	const { data: existing, error: findErr } = await supabase
		.from("shotstack_templates")
		.select("id")
		.eq("source_path", slug)
		.eq("is_builtin", true)
		.maybeSingle();

	if (findErr) {
		console.error(`[seed] Lookup failed for ${slug}: ${findErr.message}`);
		return false;
	}

	if (existing?.id && !OVERWRITE.has(slug)) {
		console.log(`[seed] = ${slug} already exists, kept as it is (--overwrite=${slug} to replace)`);
		return "kept";
	}

	if (DRY_RUN) {
		console.log(`[seed] (dry run) ${slug} → "${name}" would be ${existing?.id ? "updated" : "inserted"}`);
		return existing?.id ? "updated" : "inserted";
	}

	if (existing?.id) {
		const { error } = await supabase
			.from("shotstack_templates")
			.update({ name, edit, default_env: "v1", updated_at: now })
			.eq("id", existing.id);
		if (error) {
			console.error(`[seed] Update failed for ${slug}: ${error.message}`);
			return false;
		}
		console.log(`[seed] ↻ ${slug} → "${name}" (updated)`);
		return "updated";
	} else {
		const { error } = await supabase.from("shotstack_templates").insert({
			is_builtin: true,
			user_id: null,
			project_id: null,
			source_path: slug,
			name,
			edit,
			default_env: "v1",
			updated_at: now,
		});
		if (error) {
			console.error(`[seed] Insert failed for ${slug}: ${error.message}`);
			return false;
		}
		console.log(`[seed] ✔ ${slug} → "${name}" (inserted)`);
		return "inserted";
	}
}

/** Load local template JSON files from scripts/local-templates/. */
async function loadLocalTemplates() {
	const __dirname = fileURLToPath(new URL(".", import.meta.url));
	const dir = join(__dirname, "local-templates");
	let files;
	try {
		files = await readdir(dir);
	} catch {
		return [];
	}
	const results = [];
	for (const f of files.filter((f) => f.endsWith(".json"))) {
		try {
			const raw = await readFile(join(dir, f), "utf-8");
			const edit = JSON.parse(raw);
			const slug = basename(f, ".json");
			results.push({ slug, edit });
		} catch (err) {
			console.error(`[seed] Skipping local ${f}: ${err.message}`);
		}
	}
	return results;
}

async function main() {
	console.log(`[seed] Using ${REPO}@${REF}`);

	const manifest = await fetchJson(`${RAW_BASE}/manifest.json`);
	const remoteSlugs = Array.isArray(manifest?.templates) ? manifest.templates : [];
	console.log(`[seed] Remote manifest lists ${remoteSlugs.length} templates: ${remoteSlugs.join(", ")}`);

	const localTemplates = await loadLocalTemplates();
	if (localTemplates.length > 0) {
		console.log(`[seed] Found ${localTemplates.length} local templates: ${localTemplates.map((t) => t.slug).join(", ")}`);
	}

	// A local file replaces the remote template of the same slug.
	const localSlugs = new Set(localTemplates.map((t) => t.slug));
	const overridden = remoteSlugs.filter((slug) => localSlugs.has(slug));
	if (overridden.length > 0) {
		console.log(`[seed] Local file used in place of the remote template: ${overridden.join(", ")}`);
	}
	const skipped = remoteSlugs.filter((slug) => SKIP_REMOTE.has(slug) && !localSlugs.has(slug));
	if (skipped.length > 0) {
		console.log(`[seed] Left out (SKIP_REMOTE): ${skipped.join(", ")}`);
	}
	const remoteToSeed = remoteSlugs.filter((slug) => !localSlugs.has(slug) && !SKIP_REMOTE.has(slug));

	const unknownOverwrite = [...OVERWRITE].filter((slug) => !localSlugs.has(slug) && !remoteToSeed.includes(slug));
	if (unknownOverwrite.length > 0) {
		throw new Error(`--overwrite names no known template: ${unknownOverwrite.join(", ")}`);
	}

	const totalExpected = remoteToSeed.length + localTemplates.length;
	if (totalExpected === 0) {
		throw new Error("No templates found (remote manifest empty and no local files)");
	}

	const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
		auth: { persistSession: false, autoRefreshToken: false },
	});

	const counts = { inserted: 0, updated: 0, kept: 0 };
	const tally = (outcome) => {
		if (outcome) counts[outcome] += 1;
	};

	// Remote templates from GitHub
	for (const slug of remoteToSeed) {
		const url = `${RAW_BASE}/${slug}/template.json`;
		let edit;
		try {
			edit = await fetchJson(url);
		} catch (err) {
			console.error(`[seed] Skipping ${slug}: ${err.message}`);
			continue;
		}
		tally(await upsertTemplate(supabase, slug, edit));
	}

	// Local templates from scripts/local-templates/
	for (const { slug, edit } of localTemplates) {
		tally(await upsertTemplate(supabase, slug, edit));
	}

	const handled = counts.inserted + counts.updated + counts.kept;
	console.log(
		`[seed] Done${DRY_RUN ? " (dry run, nothing written)" : ""}. ${counts.inserted} inserted, ${counts.updated} updated, ${counts.kept} kept, of ${totalExpected} built-in templates.`,
	);
	if (handled !== totalExpected) {
		process.exit(1);
	}
}

main().catch((err) => {
	console.error("[seed] Fatal:", err);
	process.exit(1);
});
