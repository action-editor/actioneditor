/**
 * Which pipeline and template group the director is working in.
 * One pipeline with nothing selected still counts as the current one.
 */

export interface DirectorWorkPlace {
	pipelineId: string | null;
	pipelineName: string | null;
	groupId: string | null;
	groupName: string | null;
	pipelineCount: number;
}

export const EMPTY_WORK_PLACE: DirectorWorkPlace = {
	pipelineId: null,
	pipelineName: null,
	groupId: null,
	groupName: null,
	pipelineCount: 0,
};

interface PipelineRow {
	id?: unknown;
	name?: unknown;
	updated_at?: unknown;
	generation_settings?: unknown;
}

function groupFromSettings(settings: unknown): { id: string | null; name: string | null } {
	if (!settings || typeof settings !== "object") return { id: null, name: null };
	const bulk = (settings as { bulkGenerate?: unknown }).bulkGenerate;
	if (!bulk || typeof bulk !== "object") return { id: null, name: null };
	const record = bulk as { selectedGroupId?: unknown; groups?: unknown };
	const groups = Array.isArray(record.groups) ? record.groups : [];
	const selectedId =
		typeof record.selectedGroupId === "string" ? record.selectedGroupId : null;
	const named = groups.filter(
		(group): group is { id?: unknown; name?: unknown } =>
			!!group && typeof group === "object",
	);
	const match = selectedId
		? named.find((group) => group.id === selectedId)
		: named.length === 1
			? named[0]
			: null;
	if (!match) return { id: null, name: null };
	return {
		id: typeof match.id === "string" ? match.id : null,
		name: typeof match.name === "string" && match.name.trim() ? match.name.trim() : null,
	};
}

export function describeWorkPlace(
	configs: PipelineRow[],
	preferredId: string | null,
): DirectorWorkPlace {
	const rows = configs.filter((row) => typeof row.id === "string" && row.id);
	const chosen =
		rows.find((row) => row.id === preferredId) ?? (rows.length === 1 ? rows[0] : null);
	if (!chosen || typeof chosen.id !== "string") {
		return { ...EMPTY_WORK_PLACE, pipelineCount: rows.length };
	}
	const group = groupFromSettings(chosen.generation_settings);
	const name =
		typeof chosen.name === "string" && chosen.name.trim() ? chosen.name.trim() : "Untitled pipeline";
	return {
		pipelineId: chosen.id,
		pipelineName: name,
		groupId: group.id,
		groupName: group.name,
		pipelineCount: rows.length,
	};
}

export async function fetchWorkPlace(preferredId: string | null): Promise<DirectorWorkPlace> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return EMPTY_WORK_PLACE;
	const data = (await res.json().catch(() => null)) as { configs?: PipelineRow[] } | null;
	return describeWorkPlace(data?.configs ?? [], preferredId);
}

export interface DirectorChoice {
	label: string;
	value: string;
	detail: string;
}

export interface DirectorCatalog {
	place: DirectorWorkPlace;
	configs: PipelineRow[];
	pipelineChoices: DirectorChoice[];
	groupChoices: DirectorChoice[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function videoGroups(settings: unknown): Record<string, unknown>[] {
	const bulk = asRecord(asRecord(settings)?.bulkGenerate);
	const groups = Array.isArray(bulk?.groups) ? bulk.groups : [];
	return groups.filter((group): group is Record<string, unknown> => {
		const row = asRecord(group);
		return !!row && row.kind !== "folder" && typeof row.id === "string";
	});
}

function lengthLabel(group: Record<string, unknown>): string | null {
	const scenes = Array.isArray(group.componentScenes) ? group.componentScenes : [];
	let sceneSec = 0;
	for (const scene of scenes) {
		const duration = Number(asRecord(scene)?.duration);
		if (Number.isFinite(duration) && duration > 0) sceneSec += duration;
	}
	if (sceneSec > 0) return formatSeconds(sceneSec);

	const rows = Array.isArray(asRecord(group.mergeData)?.rows)
		? (asRecord(group.mergeData)?.rows as unknown[])
		: [];
	let sec = 0;
	for (const raw of rows) {
		const row = asRecord(raw);
		if (!row) continue;
		const ideas = asRecord(row.clipIdeas);
		if (ideas) {
			for (const idea of Object.values(ideas)) {
				const item = asRecord(idea);
				const start = Number(item?.startSec);
				const end = Number(item?.endSec);
				if (Number.isFinite(start) && Number.isFinite(end) && end > start) sec += end - start;
			}
		}
		const hops = asRecord(row.aiContent)?.hops;
		if (Array.isArray(hops)) {
			for (const hop of hops) {
				const duration = Number(asRecord(hop)?.durationSec);
				if (Number.isFinite(duration) && duration > 0) sec += duration;
			}
		}
	}
	return sec > 0 ? formatSeconds(sec) : null;
}

function formatSeconds(sec: number): string {
	const rounded = Math.round(sec);
	if (rounded < 60) return `${rounded}s`;
	return `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

function rowCounts(group: Record<string, unknown>): { rows: number; clips: number; ai: number } {
	const rows = Array.isArray(asRecord(group.mergeData)?.rows)
		? (asRecord(group.mergeData)?.rows as unknown[])
		: [];
	let clips = 0;
	let ai = 0;
	for (const raw of rows) {
		const row = asRecord(raw);
		if (!row) continue;
		const ideas = asRecord(row.clipIdeas);
		const bindings = asRecord(row.clipBindings);
		if ((ideas && Object.keys(ideas).length > 0) || (bindings && Object.keys(bindings).length > 0)) {
			clips += 1;
		}
		const content = asRecord(row.aiContent);
		const hops = content?.hops;
		const values = asRecord(row.values);
		const mode = typeof values?.AI_MODE === "string" ? values.AI_MODE.trim() : "";
		if ((Array.isArray(hops) && hops.length > 0) || content?.status === "ready" || mode) ai += 1;
	}
	if (clips === 0 && Array.isArray(asRecord(group.clipMatch)?.clipIds)) {
		clips = (asRecord(group.clipMatch)?.clipIds as unknown[]).length;
	}
	return { rows: rows.length, clips, ai };
}

function savedLabel(updatedAt: unknown): string | null {
	if (typeof updatedAt !== "string" || !updatedAt) return null;
	const date = new Date(updatedAt);
	if (Number.isNaN(date.getTime())) return null;
	return `saved ${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

export function groupChoicesFor(
	settings: unknown,
	updatedAt?: unknown,
): DirectorChoice[] {
	const saved = savedLabel(updatedAt);
	return videoGroups(settings).map((group) => {
		const name = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Untitled group";
		const ratios = Object.entries(asRecord(group.templatesByRatio) ?? {})
			.filter(([, id]) => typeof id === "string" && id.trim())
			.map(([ratio]) => ratio);
		const counts = rowCounts(group);
		const parts = [
			ratios.length ? ratios.join(", ") : "no size yet",
			counts.rows === 1 ? "1 row" : `${counts.rows} rows`,
			counts.clips === 1 ? "1 clip" : counts.clips > 0 ? `${counts.clips} clips` : "no clips",
			counts.ai === 1 ? "1 AI video" : counts.ai > 0 ? `${counts.ai} AI videos` : "no AI video",
			lengthLabel(group),
			saved,
		].filter((part): part is string => Boolean(part));
		return {
			label: name,
			value: String(group.id),
			detail: parts.join(" · "),
		};
	});
}

export function catalogFromConfigs(
	configs: PipelineRow[],
	preferredId: string | null,
): DirectorCatalog {
	const rows = configs.filter((row) => typeof row.id === "string" && row.id);
	const place = describeWorkPlace(rows, preferredId);
	const pipelineChoices = rows.map((row) => {
		const groups = videoGroups(row.generation_settings);
		return {
			label: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Untitled pipeline",
			value: String(row.id),
			detail: groups.length === 1 ? "1 template group" : `${groups.length} template groups`,
		};
	});
	const chosen = rows.find((row) => row.id === place.pipelineId);
	return {
		place,
		configs: rows,
		pipelineChoices,
		groupChoices: chosen
			? groupChoicesFor(chosen.generation_settings, chosen.updated_at)
			: [],
	};
}

/** Keep groups whose name or details match the question. An empty filter means nothing matched. */
export function narrowGroupChoices(
	choices: DirectorChoice[],
	query: string,
): { choices: DirectorChoice[]; note: string | null } {
	const text = query.toLowerCase();
	let next = choices;
	let note: string | null = null;
	if (/\bclips?\b/.test(text)) {
		next = next.filter((choice) => /\d+ clips?\b/.test(choice.detail) && !choice.detail.includes("no clips"));
		note = next.length ? null : "None of the template groups have clips.";
	}
	if (/\bai\b/.test(text)) {
		next = next.filter((choice) => /AI video/.test(choice.detail) && !choice.detail.includes("no AI video"));
		note = next.length ? note : "None of the template groups have an AI video.";
	}
	const words = text.split(/[^a-z0-9:]+/).filter((word) => word.length > 2);
	const named = next.filter((choice) =>
		words.some((word) => choice.label.toLowerCase().includes(word)),
	);
	if (named.length > 0 && named.length < next.length) next = named;
	return { choices: next, note };
}

export async function fetchDirectorCatalog(preferredId: string | null): Promise<DirectorCatalog> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) {
		return { place: EMPTY_WORK_PLACE, configs: [], pipelineChoices: [], groupChoices: [] };
	}
	const data = (await res.json().catch(() => null)) as { configs?: PipelineRow[] } | null;
	return catalogFromConfigs(data?.configs ?? [], preferredId);
}
