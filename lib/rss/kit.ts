import type { SupabaseClient } from "@supabase/supabase-js";
import {
	normalizeSelectedFileSource,
	omitSelectedFilesForSource,
	selectedFileCompositeKey,
} from "@/lib/pipeline/selected-files";
import type { SourceKitFiles } from "@/lib/source/project-kit";
import {
	RSS_PROVIDER,
	rssSourceId,
} from "./types";

export interface RssSelectedFile {
	fileId: string;
	sourceId: string;
	provider: string;
	name: string;
	url?: string;
	contentType?: string;
}

export function rssSelectedFile(opts: {
	feedId: string;
	itemId: string;
	name: string;
	url?: string;
	contentType?: string;
}): RssSelectedFile {
	const n = normalizeSelectedFileSource(
		RSS_PROVIDER,
		rssSourceId(opts.feedId),
		opts.url,
	);
	return {
		fileId: opts.itemId,
		sourceId: n.sourceId,
		provider: n.provider,
		name: opts.name,
		url: opts.url,
		contentType: opts.contentType,
	};
}

export function filesMapFromList(files: RssSelectedFile[]): SourceKitFiles {
	const out: SourceKitFiles = {};
	for (const f of files) {
		out[selectedFileCompositeKey(f.sourceId, f.fileId)] = f;
	}
	return out;
}

export async function selectRssFiles(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		files: RssSelectedFile[];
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

export async function unselectRssFeedFromKits(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		feedId: string;
	},
): Promise<void> {
	const accordionId = rssSourceId(opts.feedId);
	const { data } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const gen = (data?.generation_settings as Record<string, unknown>) ?? {};
	const selectedFiles = omitSelectedFilesForSource(
		(gen.selectedFiles as Record<string, RssSelectedFile>) ?? {},
		accordionId,
		RSS_PROVIDER,
	);
	await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, selectedFiles },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
}
