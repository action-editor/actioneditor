"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { newRealmDeviceId } from "@/lib/clip/claim";
import { backgroundRealmTabs } from "@/lib/editor/tab-groups";
import { detectMaxLiveSessions } from "../services/editor-session-capacity";
import {
	requestSessionPark,
	subscribeSessionParked,
} from "../services/editor-session-idle";
import {
	type EditorTab,
	useEditorTabsStore,
} from "../stores/editor-tabs-store";
import { useProjectStore } from "../stores/project-store";
import { getEditorHost } from "@/packages/editor-host";

/**
 * EditorSessionFrames — one hidden realm per background template.
 *
 * The editor can only hold one project at a time: `useProjectStore` and the
 * `@actioneditor/core` engines are module singletons, so the second template an agent
 * opens needs a second JS realm. These iframes are those realms. Each loads the
 * cut-down session surface (`/media/editor-session`), holds exactly one template,
 * and claims only the jobs pinned to its own session.
 *
 * They are offscreen rather than `display: none`: a frame with no box is not
 * rendered at all, and Chrome stops servicing `requestAnimationFrame` in it. Only
 * playback needs rAF (the master clock and the playback engine; the export
 * encoder drives its own frame loop), and a session realm never plays — but
 * staying offscreen-but-rendered keeps that from being a silent hang if something
 * in the edit path ever starts awaiting a frame.
 *
 * How many exist is a hardware question, not a product one — see
 * editor-session-capacity.ts. With multi-session off this renders nothing at all,
 * and the single live session stays in the main realm exactly as before.
 */

/** Re-check heap headroom this often, so the cap can shrink as well as grow. */
const CAPACITY_RECHECK_MS = 30_000;

/** How long an evicted realm gets to save before its frame is dropped anyway. */
const PARK_GRACE_MS = 20_000;

/** GHL scope keys the realm needs to rebuild the same editor context. */
const GHL_SCOPE_KEYS = ["location_id", "locationId", "company_id", "companyId"];

/**
 * The realm URL for the surface this host is on.
 *
 * A session must be rehydrated where it was authored: the editor context is
 * derived from the path and query (`buildFullEditorContext`), so a GHL session
 * loaded under `/app/...` would point at the app media endpoints and find
 * none of its files. Carrying the GHL location/company across is part of the same
 * requirement — without them the realm has no library to browse.
 */
function sessionRealmUrl(query: URLSearchParams): string {
	if (!window.location.pathname.startsWith("/ext")) {
		return `/app/media/editor-session?${query}`;
	}
	const host = new URLSearchParams(window.location.search);
	for (const key of GHL_SCOPE_KEYS) {
		const value = host.get(key);
		if (value) query.set(key, value);
	}
	return `/ext/media/editor-session?${query}`;
}

export function EditorSessionFrames() {
	const tabs = useEditorTabsStore((s) => s.tabs);
	const activeSessionId = useEditorTabsStore((s) => s.activeSessionId);
	const maxLiveSessions = useEditorTabsStore((s) => s.maxLiveSessions);
	const setMaxLiveSessions = useEditorTabsStore((s) => s.setMaxLiveSessions);
	const setRealmDeviceId = useEditorTabsStore((s) => s.setRealmDeviceId);

	// A realm's device id has to survive re-renders: it is the identity the job
	// queue pins work to, and regenerating it would orphan whatever that realm is
	// already running.
	const realmIds = useRef(new Map<string, string>());

	useEffect(() => {
		let cancelled = false;
		const measure = () => {
			void detectMaxLiveSessions().then((max) => {
				if (!cancelled) setMaxLiveSessions(max);
			});
		};
		measure();
		const timer = setInterval(measure, CAPACITY_RECHECK_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [setMaxLiveSessions]);

	// Nothing is mounted until this page knows which tab it is showing: the first
	// poll of the registry can list that tab before it has been marked active.
	const visibleTemplateId = useProjectStore((s) => s.project.id ?? null);
	const activeKnown = useRef(false);
	if (activeSessionId) activeKnown.current = true;

	// The active tab lives in the main realm, so it never gets a frame. The rest
	// fill the remaining live slots, most recently edited first.
	const wanted = useMemo<EditorTab[]>(
		() =>
			backgroundRealmTabs(tabs, {
				activeKnown: activeKnown.current,
				activeSessionId,
				visibleTemplateId,
				maxLiveSessions,
				ownRealmIds: realmIds.current,
			}),
		[tabs, activeSessionId, visibleTemplateId, maxLiveSessions],
	);

	// What is actually mounted, which lags `wanted` on the way down: a frame stays
	// until its realm reports the session saved and parked. Unmounting first is how
	// you lose everything in that realm that is not yet on a template.
	const [mounted, setMounted] = useState<string[]>([]);

	// A parked realm holds nothing and cannot take its session back, so its frame
	// always goes. The tab list still reads live at this moment, and keeping the
	// frame on that left a dead one in the slot, so the next job for the session sat
	// unclaimed until the worker handoff. That job marks the row live, and the next
	// refresh mounts a fresh frame.
	useEffect(
		() =>
			subscribeSessionParked((sessionId) => {
				useEditorTabsStore.getState().noteSessionParked(sessionId);
				setMounted((cur) => cur.filter((id) => id !== sessionId));
			}),
		[],
	);

	useEffect(() => {
		const keep = new Set(wanted.map((t) => t.sessionId));
		setMounted((cur) => {
			const added = [...keep].filter((id) => !cur.includes(id));
			return added.length > 0 ? [...cur, ...added] : cur;
		});
		const evicted = mounted.filter((id) => !keep.has(id));
		if (evicted.length === 0) return;
		for (const sessionId of evicted) requestSessionPark(sessionId);
		// A realm that never answers (its save failed, or it is wedged) must not
		// hold a slot forever.
		const timer = setTimeout(() => {
			setMounted((cur) => cur.filter((id) => !evicted.includes(id)));
		}, PARK_GRACE_MS);
		return () => clearTimeout(timer);
	}, [wanted, mounted]);

	const background = useMemo<EditorTab[]>(
		() =>
			mounted
				.map((id) => tabs.find((t) => t.sessionId === id))
				.filter((t): t is EditorTab => t != null && t.status !== "closed"),
		[mounted, tabs],
	);

	useEffect(() => {
		// Drop ids for sessions that no longer have a frame, so a session that comes
		// back later is announced as a new realm rather than reusing a dead one.
		const alive = new Set(background.map((t) => t.sessionId));
		for (const sessionId of [...realmIds.current.keys()]) {
			if (!alive.has(sessionId)) {
				realmIds.current.delete(sessionId);
				setRealmDeviceId(sessionId, null);
			}
		}
	}, [background, setRealmDeviceId]);

	if (!getEditorHost().sync.account || background.length === 0) return null;

	return (
		<div
			aria-hidden="true"
			style={{
				position: "fixed",
				left: -10000,
				top: 0,
				width: 1,
				height: 1,
				overflow: "hidden",
				pointerEvents: "none",
			}}
		>
			{background.map((tab) => {
				let realmDeviceId = realmIds.current.get(tab.sessionId);
				if (!realmDeviceId) {
					realmDeviceId = newRealmDeviceId();
					realmIds.current.set(tab.sessionId, realmDeviceId);
				}
				const query = new URLSearchParams({
					sessionId: tab.sessionId,
					__realm: realmDeviceId,
				});
				if (tab.templateId) query.set("templateId", tab.templateId);
				return (
					<iframe
						// Keyed on the session so switching tabs never reloads a realm that
						// is already holding its template.
						key={tab.sessionId}
						title={`editor session ${tab.name}`}
						tabIndex={-1}
						src={sessionRealmUrl(query)}
						style={{ width: 1, height: 1, border: 0 }}
					/>
				);
			})}
		</div>
	);
}

export default EditorSessionFrames;
