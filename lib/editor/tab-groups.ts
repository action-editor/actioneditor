/**
 * editor-tab-groups.ts — turn open editor sessions into tabs.
 *
 * Each aspect ratio of a video is its own Shotstack template, and therefore its
 * own editor session: the 9:16 and the 16:9 cut have different canvases, so an
 * edit to one is not an edit to the other, and an agent must be able to hold both
 * at once without them bleeding together.
 *
 * That is correct for routing but wrong for a tab bar — four near-identical tabs
 * for what the user thinks of as one video. So the tab is the **template group**
 * (the thing the Generate section calls a video), and the ratios inside it are
 * buttons on that tab. Clicking one opens that ratio's template, which is a
 * separate session underneath.
 *
 * Pure and React-free so it can be tested directly: the mapping from sessions to
 * tabs is the part with real cases in it (forked rows, ungrouped templates,
 * ratios that exist in the group but were never opened).
 */

import {
	normalizeBulkGenerate,
	ratioVariantsForGroup,
	type TemplateGroup,
	templateIdsInGroup,
} from "../bulk-generate/template-groups";

export interface TabSession {
	sessionId: string;
	templateId: string | null;
	name: string;
	status: "live" | "hibernated" | "closed";
	lastEditAt: string;
	activity?: { tool: string } | null;
	/** Recorded when the session was opened from a known pipeline. */
	pipelineId?: string | null;
}

export interface PipelineLike {
	id?: string;
	name?: string;
	generation_settings?: Record<string, unknown>;
}

export interface TabRatio {
	/** Ratio label ("9:16"), or null for a template with no group slot. */
	ratio: string | null;
	templateId: string;
	/** The open session for this ratio, or null when it isn't open yet. */
	sessionId: string | null;
	/** Set when an agent is working in this ratio's session. */
	activity?: { tool: string } | null;
	/** A parked session: still a tab, woken by the next edit. */
	hibernated: boolean;
}

export interface EditorTab {
	/** Stable identity for React keys and active-tab comparison. */
	key: string;
	label: string;
	groupId: string | null;
	pipelineId: string | null;
	ratios: TabRatio[];
	/** Sessions this tab stands for — closing the tab closes all of them. */
	sessionIds: string[];
	/** Newest edit across the tab's ratios, for ordering and LRU display. */
	lastEditAt: string;
}

function groupsOf(pipeline: PipelineLike): TemplateGroup[] {
	const settings = pipeline.generation_settings as
		| { bulkGenerate?: unknown }
		| undefined;
	return (
		normalizeBulkGenerate(
			settings?.bulkGenerate as Parameters<typeof normalizeBulkGenerate>[0],
		).groups ?? []
	);
}

interface Owner {
	pipelineId: string | null;
	group: TemplateGroup;
}

/**
 * The group that owns a template. Walks pipelines directly rather than using
 * `findTemplateGroupForTemplate` because the tab needs the **pipeline** too:
 * group ids are only unique within a pipeline, so two pipelines' default groups
 * would otherwise collapse into one tab.
 */
function ownerOf(pipelines: PipelineLike[], templateId: string): Owner | null {
	for (const pipeline of pipelines) {
		for (const group of groupsOf(pipeline)) {
			if (group.kind === "folder") continue;
			if (templateIdsInGroup(group).includes(templateId)) {
				return { pipelineId: pipeline.id ?? null, group };
			}
		}
	}
	return null;
}

function newer(a: string, b: string): string {
	return (a ?? "") > (b ?? "") ? a : b;
}

/**
 * The tabs that should hold a hidden realm on this page: what fills the live slots
 * left after the one on screen. The template on screen never gets one, even before
 * its session is marked active, because a second copy of it would park over
 * whatever is saved here in the meantime.
 */
export function backgroundRealmTabs<
	T extends {
		sessionId: string;
		templateId: string | null;
		status: string;
		realmOnline?: boolean;
		holderDeviceId?: string | null;
	},
>(
	tabs: T[],
	opts: {
		activeKnown: boolean;
		activeSessionId: string | null;
		visibleTemplateId: string | null;
		maxLiveSessions: number;
		/** The frame id this page gave each session it already mounted. */
		ownRealmIds?: ReadonlyMap<string, string>;
	},
): T[] {
	const slots = Math.max(0, opts.maxLiveSessions - 1);
	if (slots === 0 || !opts.activeKnown) return [];
	return tabs
		.filter(
			(t) =>
				t.sessionId !== opts.activeSessionId &&
				t.templateId !== opts.visibleTemplateId &&
				t.status !== "closed" &&
				// A session that parked itself keeps its row but gives up its realm.
				// Re-mounting it here would undo the hibernation it just did; the
				// server marks it live again when an agent edits it, and then it
				// comes back.
				t.status !== "hibernated" &&
				// Held by a live realm that is not this page's frame for it: the
				// visible tab (which took the session itself), or another app tab's
				// frame. A frame here would be a second copy, and the two used to
				// split the session's calls, so a save landed in the copy without
				// the edit before it.
				!heldByOtherRealm(t, opts.ownRealmIds?.get(t.sessionId) ?? null),
		)
		.slice(0, slots);
}

function heldByOtherRealm(
	tab: { realmOnline?: boolean; holderDeviceId?: string | null },
	ownRealmId: string | null,
): boolean {
	return !!tab.realmOnline && !!tab.holderDeviceId && tab.holderDeviceId !== ownRealmId;
}

/** The pipeline that owns this template's group, if any. */
export function pipelineIdForTemplate(
	pipelines: PipelineLike[],
	templateId: string | null | undefined,
): string | null {
	if (!templateId) return null;
	return ownerOf(pipelines, templateId)?.pipelineId ?? null;
}

/**
 * Group open sessions into tabs, newest edit first.
 *
 * A tab lists every ratio its group has a template for — including ratios with no
 * open session — so switching from 9:16 to 16:9 is one click whether or not that
 * template has been opened yet. Sessions whose template belongs to no group (a
 * one-off template, or one never assigned to a size slot) each get their own tab.
 */
export function buildEditorTabs(
	sessions: TabSession[],
	pipelines: PipelineLike[],
): EditorTab[] {
	const tabs = new Map<string, EditorTab>();
	const sessionByTemplate = new Map<string, TabSession>();
	for (const session of sessions) {
		if (session.templateId) sessionByTemplate.set(session.templateId, session);
	}

	for (const session of sessions) {
		if (session.status === "closed") continue;

		// A session with no template has never been saved: it exists only in the
		// realm holding it, so it is always its own tab.
		const owner = session.templateId
			? ownerOf(pipelines, session.templateId)
			: null;

		if (!owner) {
			const key = `session:${session.sessionId}`;
			tabs.set(key, {
				key,
				label: session.name,
				groupId: null,
				pipelineId: session.pipelineId ?? null,
				ratios: session.templateId
					? [
							{
								ratio: null,
								templateId: session.templateId,
								sessionId: session.sessionId,
								activity: session.activity ?? null,
								hibernated: session.status === "hibernated",
							},
						]
					: [],
				sessionIds: [session.sessionId],
				lastEditAt: session.lastEditAt,
			});
			continue;
		}

		const key = `group:${owner.pipelineId ?? ""}:${owner.group.id}`;
		const existing = tabs.get(key);
		// One button per size on the group, the same templates Generate lists.
		// A row fork is another template id for a size that already has a button,
		// so it must not add a second 9:16 or 16:9.
		const variants = ratioVariantsForGroup(owner.group);
		const ratios: TabRatio[] = variants.map((variant) => {
			const open = sessionByTemplate.get(variant.templateId);
			return {
				ratio: variant.ratio,
				templateId: variant.templateId,
				sessionId: open?.sessionId ?? null,
				activity: open?.activity ?? null,
				hibernated: open?.status === "hibernated",
			};
		});

		if (!existing) {
			tabs.set(key, {
				key,
				label: owner.group.name || session.name,
				groupId: owner.group.id,
				pipelineId: owner.pipelineId,
				ratios,
				sessionIds: [session.sessionId],
				lastEditAt: session.lastEditAt,
			});
			continue;
		}

		existing.sessionIds = [
			...new Set([...existing.sessionIds, session.sessionId]),
		];
		existing.lastEditAt = newer(existing.lastEditAt, session.lastEditAt);
		const seen = new Set(existing.ratios.map((r) => r.ratio ?? r.templateId));
		for (const ratio of ratios) {
			const slot = ratio.ratio ?? ratio.templateId;
			if (!seen.has(slot)) {
				existing.ratios.push(ratio);
				seen.add(slot);
			}
		}
	}

	return [...tabs.values()].sort((a, b) =>
		(b.lastEditAt ?? "").localeCompare(a.lastEditAt ?? ""),
	);
}

/** The tab that contains a session, for highlighting the active one. */
export function tabForSession(
	tabs: EditorTab[],
	sessionId: string | null,
): EditorTab | null {
	if (!sessionId) return null;
	return tabs.find((tab) => tab.sessionIds.includes(sessionId)) ?? null;
}
