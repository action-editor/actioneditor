"use client";

import { useEffect, useState } from "react";
import { getDeviceId } from "@/lib/clip/claim";
import {
	giveUpUnloadedSession,
	listenForParkRequests,
	startSessionIdleHibernation,
} from "@/packages/actioneditor-editor/services/editor-session-idle";
import {
	adoptEditorSession,
	EDITOR_REALM_PRESENCE_TOPIC,
	releaseEditorSession,
	setEditorRealmRole,
} from "@/packages/actioneditor-editor/services/editor-session-realm";
import {
	startMcpRelay,
	stopMcpRelay,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";

/**
 * Client boot for a background editor-session realm.
 *
 * Mirrors worker-boot.tsx, with two differences that matter:
 *
 *   - The realm declares itself a *session* realm, so its relay only claims jobs
 *     pinned to the session it holds and never steals general work from the tab
 *     the user is looking at (see editor-session-realm.ts).
 *   - Its presence row is labelled as a realm rather than a device, because a
 *     browser holding five sessions is still one machine — not five.
 */

const HEARTBEAT_MS = 60_000;

function presenceBody(action: "connect" | "heartbeat" | "disconnect", deviceId: string): string {
	return JSON.stringify({
		action,
		deviceId,
		topic: EDITOR_REALM_PRESENCE_TOPIC,
		isGenerating: false,
	});
}

async function postPresence(
	action: "connect" | "heartbeat" | "disconnect",
	deviceId: string,
): Promise<void> {
	try {
		await fetch("/api/presence", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			keepalive: action === "disconnect",
			body: presenceBody(action, deviceId),
		});
	} catch {
		// Best-effort: the relay's own poll still drains this session's jobs.
	}
}

/**
 * The tab around this realm closing unloads it with no React cleanup, so the
 * realm says it is gone with a beacon, which outlives the page: until its row
 * ages out, a render of the template it holds would otherwise wait on it
 * (lib/mcp/save-first.ts).
 */
function beaconDisconnect(deviceId: string): void {
	try {
		const body = new Blob([presenceBody("disconnect", deviceId)], { type: "application/json" });
		if (typeof navigator.sendBeacon === "function" && navigator.sendBeacon("/api/presence", body)) return;
	} catch {
		// The keepalive fetch below.
	}
	void postPresence("disconnect", deviceId);
}

export function EditorSessionBoot({
	userId,
	sessionId,
	templateId,
}: {
	userId: string;
	sessionId: string;
	templateId: string | null;
}) {
	const [status, setStatus] = useState("starting");

	useEffect(() => {
		if (!sessionId) {
			setStatus("no sessionId — nothing to hold");
			return;
		}
		setEditorRealmRole("session");
		adoptEditorSession(sessionId, templateId);
		// Reads the ?__realm id from this iframe's URL: same-origin iframes share
		// their parent's sessionStorage, so without that the realm would report the
		// parent's device id and the queue would see one device, not two.
		const deviceId = getDeviceId();

		void postPresence("connect", deviceId).then(() => {
			startMcpRelay(userId);
			setStatus("online");
		});
		const timer = setInterval(() => {
			void postPresence("heartbeat", deviceId);
		}, HEARTBEAT_MS);
		const onPageHide = () => beaconDisconnect(deviceId);
		// Back from the back/forward cache: its pagehide closed the row.
		const onPageShow = (event: PageTransitionEvent) => {
			if (event.persisted) void postPresence("connect", deviceId);
		};
		window.addEventListener("pagehide", onPageHide);
		window.addEventListener("pageshow", onPageShow);

		return () => {
			clearInterval(timer);
			window.removeEventListener("pagehide", onPageHide);
			window.removeEventListener("pageshow", onPageShow);
			stopMcpRelay();
			releaseEditorSession();
			void postPresence("disconnect", deviceId);
		};
	}, [userId, sessionId, templateId]);

	// Quiet sessions save and park themselves once the project exists, which is
	// what keeps a fixed number of live realms from capping how many templates a
	// user can have open. Until editor_begin / editor_open (or a template load)
	// finishes, the store is the blank default canvas and this realm stays up so
	// it can claim that job. The host can also ask for this slot early — and it
	// waits for the save before dropping this frame.
	useEffect(() => {
		if (!sessionId) return;
		const stopIdle = startSessionIdleHibernation({
			onHibernated: () => setStatus("hibernated"),
		});
		const stopPark = listenForParkRequests({
			onParked: () => setStatus("hibernated"),
		});
		return () => {
			stopIdle();
			stopPark();
		};
	}, [sessionId]);

	// Load the session's template so the first agent edit lands on a hydrated
	// timeline instead of paying for the load. Uses the same path editor_open
	// uses — media is re-resolved through the provider endpoints, because provider
	// download URLs can expire and a snapshot of blobs would wake with dead media.
	useEffect(() => {
		// No once-only guard: React runs this effect, cleans it up and runs it again
		// in development, and a guard set by the first run (which the cleanup then
		// cancels) left a dev page's frames never loading their template. A run that
		// was cancelled stops before it touches the store, so the second one loads.
		if (!sessionId || !templateId) return;
		let cancelled = false;
		void (async () => {
			try {
				setStatus("loading template");
				const { loadSessionTemplateWithRetry } = await import(
					"@/packages/actioneditor-editor/services/editor-session-load"
				);
				await loadSessionTemplateWithRetry({
					sessionId,
					templateId,
					isCancelled: () => cancelled,
				});
				if (cancelled) return;
				setStatus("holding template");
			} catch (err) {
				console.warn("[editor-session] failed to load template", err);
				if (cancelled) return;
				setStatus("template load failed");
				// Holding a blank canvas, every call for the session waited and
				// failed. Give it up: the next call gets a fresh frame.
				await giveUpUnloadedSession(sessionId);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [sessionId, templateId]);

	// Visible only if someone opens this URL directly; the host mounts it hidden.
	return (
		<div style={{ fontFamily: "monospace", padding: 12 }}>
			<div>editor session realm</div>
			<div>session: {sessionId || "(none)"}</div>
			<div>template: {templateId ?? "(unsaved)"}</div>
			<div>status: {status}</div>
		</div>
	);
}

export default EditorSessionBoot;
