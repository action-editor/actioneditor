/**
 * Feature coverage matrix — MCP tools × unit tests × Playwright × tours.
 * Used by scripts/feature-coverage-matrix.ts and test/feature-coverage-matrix.test.ts.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MCP_LIVE_BLOCKED_TOOL_SET } from "./live-blocklist";
import { ALL_TOOLS } from "./registry";

export const MCP_LIVE_ADJACENT_TOOLS = new Set([
	"generate_social_meta",
	"queue_get_social_meta",
	"queue_set_social_meta",
	"queue_qc_render",
	"queue_render_frames",
	"queue_reject",
	"queue_reorder",
	"queue_list",
	"queue_delete",
	"pipeline_set_publishing_profiles",
	"pipeline_set_ai_platform_override",
	"pipeline_set_required_text_rules",
	"social_accounts_list",
	"account_connect_link",
	"schedule_get_rules",
	"avatar_set_clip_posts",
	"avatar_uniqueness_preview",
]);

export const FAT_TOOL_OP_FALLBACK = [
	"editor_edit_clip",
	"editor_edit_track",
	"editor_photo",
	"editor_ai_scene",
	"editor_ai_image",
	"editor_set_project",
	"editor_history",
	"editor_captions_io",
	"editor_add_sound",
	"editor_auto_edit",
	"editor_set_mask",
	"editor_add_shape",
	"editor_add_object3d",
	"editor_add_marker",
] as const;

export type PostingRisk = "blocked" | "adjacent" | "none";
export type CoveragePriority =
	| "blocked"
	| "live-locked"
	| "static-only"
	| "untested";

export type CoverageRow = {
	tool: string;
	op: string | null;
	runtime: "server" | "browser";
	longRunning: boolean;
	postingRisk: PostingRisk;
	unitTests: string[];
	playwrightSpecs: string[];
	tours: string[];
	sectionIds: string[];
	inToolReference: boolean;
	priority: CoveragePriority;
};

export type CoverageMatrix = {
	version: 1;
	generatedAt: string;
	toolCount: number;
	rowCount: number;
	orphanTests: string[];
	toursWithoutTool: string[];
	sectionsWithoutTool: string[];
	rows: CoverageRow[];
};

function repoRoot(): string {
	return process.cwd();
}

function walkFiles(dir: string, out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (name === "node_modules" || name === "dist")
			continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walkFiles(full, out);
		else out.push(full);
	}
	return out;
}

function opsOf(tool: (typeof ALL_TOOLS)[number]): string[] {
	const schema = tool.inputSchema as
		| { properties?: { op?: { enum?: string[] } } }
		| undefined;
	return schema?.properties?.op?.enum ?? [];
}

function postingRisk(name: string): PostingRisk {
	if (MCP_LIVE_BLOCKED_TOOL_SET.has(name)) return "blocked";
	if (MCP_LIVE_ADJACENT_TOOLS.has(name)) return "adjacent";
	return "none";
}

function listedUnitTests(pkgJson: string): Set<string> {
	const listed = new Set<string>();
	for (const m of pkgJson.matchAll(/test\/[\w./-]+\.test\.ts/g)) {
		listed.add(m[0]);
	}
	return listed;
}

function collectOrphanTests(root: string, listed: Set<string>): string[] {
	const orphans: string[] = [];
	let names: string[];
	try {
		names = readdirSync(join(root, "test"));
	} catch {
		return orphans;
	}
	for (const name of names) {
		if (!name.endsWith(".test.ts")) continue;
		const rel = `test/${name}`;
		if (!listed.has(rel)) orphans.push(rel);
	}
	return orphans.sort();
}

function extractTourIds(root: string): string[] {
	const dirs = [
		join(root, "packages/actioneditor-editor/tour/tour-hub-steps"),
		join(root, "packages/actioneditor-editor/editor/tour"),
	];
	const ids = new Set<string>();
	for (const dir of dirs) {
		for (const file of walkFiles(dir)) {
			if (!/\.tsx?$/.test(file)) continue;
			const src = readFileSync(file, "utf8");
			for (const m of src.matchAll(
				/createTour\(\s*\{[\s\S]*?\bid:\s*"([^"]+)"/g,
			)) {
				ids.add(m[1]);
			}
		}
	}
	return [...ids].sort();
}

function extractSectionIds(root: string): string[] {
	const file = join(root, "packages/actioneditor-editor/editor/search-registry.ts");
	const src = readFileSync(file, "utf8");
	const ids: string[] = [];
	for (const m of src.matchAll(/\bid:\s*"([^"]+)"/g)) {
		if (m[1] === "all") continue;
		ids.push(m[1]);
	}
	return [...new Set(ids)];
}

const TOOL_HINTS: Record<string, { tours?: string[]; sections?: string[] }> = {
	editor_add_captions: {
		tours: ["captions", "tracks"],
		sections: ["auto-captions"],
	},
	editor_captions_from_audio: {
		tours: ["captions"],
		sections: ["auto-captions"],
	},
	editor_captions_io: { tours: ["captions"], sections: ["auto-captions"] },
	editor_add_presenter: {
		tours: ["presenter", "tracks"],
		sections: ["presenter"],
	},
	editor_add_voiceover: { tours: ["voices"], sections: ["voiceover"] },
	editor_generate_image: { tours: ["generate-image"] },
	editor_ai_image: { tours: ["generate-image"] },
	editor_ai_scene: { tours: ["generate-video"] },
	editor_animate_text: { tours: ["mograph"], sections: ["text-animation"] },
	editor_set_text: { sections: ["text-properties"] },
	editor_set_mask: { sections: ["masking"] },
	editor_set_crop: { sections: ["crop", "auto-reframe"] },
	editor_set_effects: {
		sections: [
			"video-effects",
			"color-grading",
			"green-screen",
			"background-removal",
		],
	},
	editor_set_audio: { sections: ["audio-effects", "audio-ducking"] },
	editor_add_sound: { tours: ["tracks"], sections: ["music-library"] },
	editor_auto_edit: {
		sections: ["auto-cut-silence", "beat-sync", "beat-markers"],
	},
	editor_track_motion: { sections: ["motion-tracking"] },
	editor_add_particle: { sections: ["particle-effects"] },
	editor_set_motion_path: { sections: ["motion-path"] },
	editor_set_keyframes: { sections: ["keyframes"] },
	editor_set_transition: { sections: ["transitions"] },
	editor_set_props: {
		sections: [
			"transform",
			"alignment",
			"blending",
			"transform-3d",
			"pip",
			"emphasis-animation",
		],
	},
	editor_add_marker: { sections: ["markers"] },
	editor_add_media: {
		tours: ["uploads", "tracks"],
		sections: ["media-library"],
	},
	editor_add_shape: { sections: ["shape-properties"] },
	editor_add_scene3d: { tours: ["tracks"] },
	editor_generate_portrait: { sections: ["talking-portrait"] },
	account_record_link: { tours: ["record"], sections: ["record"] },
	provider_browse: { tours: ["integrations"], sections: ["cloud-sources"] },
	source_add_folder: { sections: ["cloud-sources"] },
	source_create_document: { sections: ["cloud-sources"] },
	source_list_documents: { sections: ["cloud-sources"] },
	source_get_document: { sections: ["cloud-sources"] },
	source_update_document: { sections: ["cloud-sources"] },
	source_add_rss_feed: { sections: ["cloud-sources"] },
	source_list_rss_feeds: { sections: ["cloud-sources"] },
	source_update_rss_feed: { sections: ["cloud-sources"] },
	source_delete_rss_feed: { sections: ["cloud-sources"] },
	source_check_rss_feed: { sections: ["cloud-sources"] },
	source_get_rss_item: { sections: ["cloud-sources"] },
	source_add_website: { sections: ["cloud-sources"] },
	source_list_websites: { sections: ["cloud-sources"] },
	source_set_website_pages: { sections: ["cloud-sources"] },
	source_refresh_website: { sections: ["cloud-sources"] },
	source_delete_website: { sections: ["cloud-sources"] },
	source_get_website_page: { sections: ["cloud-sources"] },
	folder_browse: { sections: ["project-folders"] },
	source_move: { sections: ["cloud-sources", "project-folders"] },
	pipeline_list: { tours: ["pipeline"] },
	pipeline_set_agent: { tours: ["pipeline"] },
	pipeline_plan_from_sources: { tours: ["pipeline"] },
	template_list: { tours: ["templates"] },
	template_component_list: { tours: ["templates"] },
	template_component_get: { tours: ["templates"] },
	template_component_compose: { tours: ["templates"] },
	pipeline_adapt_ratio: { tours: ["templates", "bulk-generate"] },
	template_component_insert: { tours: ["templates", "motion-graphics"], sections: ["graphics-library"] },
	template_component_pick: { tours: ["templates"] },
	template_component_save: { tours: ["motion-graphics"], sections: ["graphics-library"] },
	template_component_put: { tours: ["motion-graphics"], sections: ["graphics-library"] },
	template_component_share: { tours: ["motion-graphics"], sections: ["graphics-library"] },
	editor_set_motion: { tours: ["motion-graphics"], sections: ["motion"] },
	editor_set_look: { tours: ["motion-graphics"], sections: ["motion"] },
	editor_graphics_contact_sheet: { tours: ["motion-graphics"], sections: ["graphics-library"] },
	avatar_list: { tours: ["avatars"] },
	object_list: { tours: ["objects"] },
	set_list: { tours: ["sets"] },
	storyline_list: { tours: ["generate-video"] },
	inspiration_list: { tours: ["auto-clip"] },
	content_plan_get: { tours: ["auto-clip"] },
	inspiration_library_list: { tours: ["auto-clip"] },
	ai_list_voices: { tours: ["voices"] },
	ai_list_models: { tours: ["ai-models"] },
	social_accounts_list: { tours: ["integrations", "social-connect"] },
	generate_run: { tours: ["bulk-generate"] },
	clip_list_ideas: { tours: ["auto-clip"] },
	queue_list: { tours: ["review"] },
	product_lab_list: { tours: ["product-lab"] },
	product_lab_plan: { tours: ["product-lab"] },
	product_lab_catalog: { tours: ["product-lab"] },
	product_lab_status: { tours: ["product-lab"] },
	product_lab_zip: { tours: ["product-lab"] },
	product_lab_share: { tours: ["product-lab"] },
	product_lab_accept_invite: { tours: ["product-lab"] },
	product_lab_list_local_documents: { tours: ["product-lab"] },
};

function filesMentioning(
	files: string[],
	root: string,
	needle: string,
): string[] {
	const hits: string[] = [];
	for (const file of files) {
		const src = readFileSync(file, "utf8");
		if (src.includes(needle)) {
			hits.push(file.slice(root.length + 1));
		}
	}
	return hits;
}

export function buildCoverageMatrix(): CoverageMatrix {
	const root = repoRoot();
	const pkgJson = readFileSync(join(root, "package.json"), "utf8");
	const listed = listedUnitTests(pkgJson);
	const orphanTests = collectOrphanTests(root, listed);

	const unitFiles = readdirSync(join(root, "test"))
		.filter((n) => n.endsWith(".test.ts"))
		.map((n) => join(root, "test", n));
	const browserDir = join(root, "test/browser");
	const playwrightFiles = existsSync(browserDir)
		? readdirSync(browserDir)
				.filter((n) => n.endsWith(".spec.ts"))
				.map((n) => join(browserDir, n))
		: [];

	const auditSrc = existsSync(join(root, "test/audit-coverage.test.ts"))
		? readFileSync(join(root, "test/audit-coverage.test.ts"), "utf8")
		: "";
	const renderAuditSrc = existsSync(
		join(root, "test/browser/render-audit.spec.ts"),
	)
		? readFileSync(join(root, "test/browser/render-audit.spec.ts"), "utf8")
		: "";
	const toolReference = existsSync(join(root, "docs/mcp/tool-reference.md"))
		? readFileSync(join(root, "docs/mcp/tool-reference.md"), "utf8")
		: "";

	const tourIds = extractTourIds(root);
	const sectionIds = extractSectionIds(root);

	const rows: CoverageRow[] = [];
	const mentionedTours = new Set<string>();

	for (const tool of ALL_TOOLS) {
		const ops = opsOf(tool);
		const expand =
			ops.length > 0 &&
			(FAT_TOOL_OP_FALLBACK as readonly string[]).includes(tool.name);
		const variants = expand ? ops : [null];
		const unitTests = filesMentioning(unitFiles, root, tool.name);
		const playwrightSpecs = filesMentioning(playwrightFiles, root, tool.name);
		const hints = TOOL_HINTS[tool.name] ?? {};
		for (const t of hints.tours ?? []) mentionedTours.add(t);
		const risk = postingRisk(tool.name);
		const liveLocked =
			auditSrc.includes(tool.name) || renderAuditSrc.includes(tool.name);
		let priority: CoveragePriority = "untested";
		if (risk === "blocked") priority = "blocked";
		else if (liveLocked) priority = "live-locked";
		else if (unitTests.length > 0) priority = "static-only";

		for (const op of variants) {
			rows.push({
				tool: tool.name,
				op,
				runtime: tool.runtime,
				longRunning: tool.longRunning === true,
				postingRisk: risk,
				unitTests,
				playwrightSpecs,
				tours: hints.tours ?? [],
				sectionIds: hints.sections ?? [],
				inToolReference: toolReference.includes(`\`${tool.name}\``),
				priority,
			});
		}
	}

	const toursWithoutTool = tourIds.filter((id) => {
		if (mentionedTours.has(id)) return false;
		return !rows.some(
			(r) => r.tours.includes(id) || r.tool.includes(id.replace(/-/g, "_")),
		);
	});

	const mentionedSections = new Set(rows.flatMap((r) => r.sectionIds));
	const sectionsWithoutTool = sectionIds.filter((id) => {
		if (
			id === "assets" ||
			id === "ai" ||
			id === "video" ||
			id === "audio" ||
			id === "animation" ||
			id === "text"
		) {
			return false;
		}
		return !mentionedSections.has(id);
	});

	return {
		version: 1,
		generatedAt: new Date().toISOString(),
		toolCount: ALL_TOOLS.length,
		rowCount: rows.length,
		orphanTests,
		toursWithoutTool,
		sectionsWithoutTool,
		rows,
	};
}
