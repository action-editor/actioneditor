/**
 * lib/mcp/mcp-client.ts — Tell two agents on one API key apart.
 *
 * Editor sessions auto-bind per MCP *connection*: an agent never passes a
 * session id, so the server has to infer which caller it is talking to. That
 * inference has to work for every client we support, including the ones that can
 * only be configured with a bare URL:
 *
 *   - Claude, Cursor and other spec-compliant clients echo the `Mcp-Session-Id`
 *     we hand out at `initialize`. That is a real per-connection identity.
 *   - ChatGPT's connector settings accept a URL and nothing else, so the key
 *     travels as `?key=` (see lib/mcp/api-key.ts) and no header comes back. Those
 *     callers can opt into deliberate multi-session binding by adding `?agent=`,
 *     one label per agent.
 *   - Anything else falls back to a fingerprint of the connection. It is coarse —
 *     two agents behind the same proxy with the same user-agent look alike — but
 *     it never *mixes* keys, and an ambiguous resolution asks for a templateId
 *     rather than guessing (see resolveEditorSession).
 *
 * Nothing here is authentication: the key already decided whose account this is.
 * This only decides *which caller on that account*, so a weak fingerprint can
 * cost precision, never isolation between users.
 */

import { createHash, randomUUID } from "node:crypto";

/** Max length we keep from a client-supplied id, to bound what we store. */
const MAX_ID_LENGTH = 96;

export interface McpClientIdentity {
	/** Stable id for this connection — the auto-bind key for editor sessions. */
	clientId: string;
	/**
	 * Value to return in the `Mcp-Session-Id` response header: the id the client
	 * sent back to us, or a freshly minted one at `initialize`. Advisory only —
	 * an unknown id is never rejected, because a stateless client that drops it
	 * must keep working.
	 */
	sessionHeader: string | null;
	/** How clientId was derived, for logs and the `?agent=` opt-in docs. */
	source: "header" | "agent" | "fingerprint";
}

function sanitizeId(raw: string): string {
	return raw
		.trim()
		.replace(/[^A-Za-z0-9._:-]/g, "")
		.slice(0, MAX_ID_LENGTH);
}

function fingerprint(parts: Array<string | null | undefined>): string {
	const hash = createHash("sha256")
		.update(parts.map((p) => p ?? "").join("|"))
		.digest("hex");
	return hash.slice(0, 16);
}

export function resolveMcpClientIdentity(opts: {
	request: Request;
	/** The API key row id, so fingerprints never collide across keys. */
	keyId: string | null;
	/** clientInfo.name from `initialize`, when this request carries one. */
	clientInfoName?: string | null;
	/** True on `initialize`: mint an id for clients that will echo it back. */
	mint?: boolean;
}): McpClientIdentity {
	const { request, keyId } = opts;
	const supplied = sanitizeId(request.headers.get("Mcp-Session-Id") ?? "");
	if (supplied) {
		return {
			clientId: `hdr_${supplied}`,
			sessionHeader: supplied,
			source: "header",
		};
	}

	const agent = sanitizeId(
		new URL(request.url).searchParams.get("agent") ?? "",
	);
	if (agent) {
		// Deliberate, user-chosen identity: two ChatGPT connectors pointed at
		// ?agent=a and ?agent=b get two independent sessions on one key.
		return { clientId: `agt_${agent}`, sessionHeader: null, source: "agent" };
	}

	if (opts.mint) {
		const minted = randomUUID();
		return {
			clientId: `hdr_${minted}`,
			sessionHeader: minted,
			source: "header",
		};
	}

	return {
		clientId: `fp_${fingerprint([
			keyId,
			request.headers.get("user-agent"),
			opts.clientInfoName,
		])}`,
		sessionHeader: null,
		source: "fingerprint",
	};
}
