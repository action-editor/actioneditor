import type { SupabaseClient } from "@supabase/supabase-js";
import {
	normalizeSelectedFileSource,
	omitSelectedFilesForSource,
	selectedFileCompositeKey,
} from "@/lib/pipeline/selected-files";
import type { SourceKitFiles } from "@/lib/source/project-kit";
import {
	WEBSITE_PROVIDER,
	websiteSourceId,
} from "./types";

export interface WebsiteSelectedFile {
	fileId: string;
	sourceId: string;
	provider: string;
	name: string;
	url?: string;
	contentType?: string;
}

export function websiteSelectedFile(opts: {
	sourceId: string;
	fileId: string;
	name: string;
	url?: string;
	contentType?: string;
}): WebsiteSelectedFile {
	const n = normalizeSelectedFileSource(
		WEBSITE_PROVIDER,
		websiteSourceId(opts.sourceId),
		opts.url,
	);
	return {
		fileId: opts.fileId,
		sourceId: n.sourceId,
		provider: n.provider,
		name: opts.name,
		url: opts.url,
		contentType: opts.contentType,
	};
}

function filesMapFromList(files: WebsiteSelectedFile[]): SourceKitFiles {
	const out: SourceKitFiles = {};
	for (const f of files) {
		out[selectedFileCompositeKey(f.sourceId, f.fileId)] = f;
	}
	return out;
}

export async function selectWebsiteFiles(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		files: WebsiteSelectedFile[];
	},
): Promise<void> {
	if (opts.files.length === 0) return;
	const map = filesMapFromList(opts.files);
	const { data } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const gen = (data?.generation_settings as Record<string, unknown>) ?? {};
	const selectedFiles = {
		...((gen.selectedFiles as Record<string, unknown>) ?? {}),
		...map,
	};
	await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, selectedFiles },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
}

export async function unselectWebsiteSourceFromKits(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		sourceId: string;
	},
): Promise<void> {
	const accordionId = websiteSourceId(opts.sourceId);
	const { data } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const gen = (data?.generation_settings as Record<string, unknown>) ?? {};
	const selectedFiles = omitSelectedFilesForSource(
		(gen.selectedFiles as Record<string, WebsiteSelectedFile>) ?? {},
		accordionId,
		WEBSITE_PROVIDER,
	);
	await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, selectedFiles },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
}

/** Drop this source's kit rows, then select the current page files. */
export async function replaceWebsiteFiles(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		sourceId: string;
		files: WebsiteSelectedFile[];
	},
): Promise<void> {
	await unselectWebsiteSourceFromKits(supabase, {
		pipelineId: opts.pipelineId,
		sourceId: opts.sourceId,
	});
	await selectWebsiteFiles(supabase, opts);
}
