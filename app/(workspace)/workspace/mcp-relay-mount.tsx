"use client";

import { useEffect } from "react";
import {
	startMcpRelay,
	stopMcpRelay,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { useRelayPagePresence } from "./media/components/use-page-presence";

/**
 * Mounts the MCP relay bus for the signed-in user so remote MCP clients can run
 * browser-runtime tools (local-LLM clip ideas, social copy, rendering) through
 * this open tab. Rendered once in the experience layout, next to the presence
 * heartbeat.
 *
 * `enabled` is true for every signed-in account: in-app work is queued for this
 * tab whether or not the account uses MCP, so the relay has to run to claim it.
 * No experience id: a job that needs one gets the app's
 * (lib/experience/app.ts), so the tab has nothing to fill in.
 */
export function McpRelayMount({
	internalUserId,
	enabled,
}: {
	internalUserId: string;
	enabled: boolean;
}) {
	useEffect(() => {
		if (!enabled || !internalUserId) return;
		startMcpRelay(internalUserId);
		return () => stopMcpRelay();
	}, [internalUserId, enabled]);

	// A page that claims jobs says it is open, whichever page it is: the server
	// asks presence whether a tab can take a job (lib/mcp/page-runner.ts).
	useRelayPagePresence(enabled && !!internalUserId);

	return null;
}

export default McpRelayMount;
