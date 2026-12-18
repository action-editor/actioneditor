/**
 * Pure helpers for the Settings "Tool servers" panel (ToolServersPanel.tsx): reading what
 * /api/user/tool-servers answers and turning the typed form into the body it takes.
 *
 * No React and no server imports: test/tool-servers-panel.test.ts runs these in Node.
 */
import {
	cleanHeaderName,
	cleanToolServerUrl,
	hostOfUrl,
	TOOL_SERVER_AUTH_KINDS,
	type ToolServerAuthKind,
	type ToolServerInfo,
	type ToolServerPreset,
	type ToolServerUrlProblem,
} from "@/lib/tool-servers/shared";

export const TOOL_SERVERS_PATH = "/api/user/tool-servers";
export const TOOL_SERVERS_TEST_PATH = "/api/user/tool-servers/test";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const authKindOf = (value: unknown): ToolServerAuthKind => TOOL_SERVER_AUTH_KINDS.find((k) => k === value) ?? "none";

/** One server as the card draws it, or null for an entry with no id or address. */
export function readToolServer(value: unknown): ToolServerInfo | null {
	if (!isRecord(value) || !text(value.id) || !text(value.url)) return null;
	const url = text(value.url);
	return {
		id: text(value.id),
		label: text(value.label) || hostOfUrl(url),
		url,
		host: text(value.host) || hostOfUrl(url),
		authKind: authKindOf(value.authKind),
		headerName: text(value.headerName) || null,
		hint: text(value.hint),
		status: value.status === "needs_reconnect" || value.status === "pending" ? value.status : "ok",
		lastError: text(value.lastError) || null,
		lastVerifiedAt: text(value.lastVerifiedAt) || null,
		serverName: text(value.serverName) || null,
		toolCount: typeof value.toolCount === "number" && Number.isFinite(value.toolCount) ? value.toolCount : null,
		createdAt: text(value.createdAt),
	};
}

export interface ToolServerList {
	servers: ToolServerInfo[];
	presets: ToolServerPreset[];
	max: number;
}

/** A GET answer. An entry the panel could not draw is dropped; a preset must be an https address. */
export function readToolServerList(body: unknown): ToolServerList {
	const servers = isRecord(body) && Array.isArray(body.servers) ? body.servers.map(readToolServer).filter((s): s is ToolServerInfo => s !== null) : [];
	const presets: ToolServerPreset[] = [];
	for (const p of isRecord(body) && Array.isArray(body.presets) ? body.presets : []) {
		if (!isRecord(p) || !text(p.id) || !text(p.label)) continue;
		const cleaned = cleanToolServerUrl(p.url);
		if ("problem" in cleaned) continue;
		presets.push({ id: text(p.id), label: text(p.label), url: cleaned.url, authKind: authKindOf(p.authKind), docsUrl: text(p.docsUrl) });
	}
	const max = isRecord(body) && typeof body.max === "number" && body.max > 0 ? body.max : 0;
	return { servers, presets, max };
}

/** A POST answer: the server row, and for OAuth the https page to open. Anything else is dropped. */
export function readAddAnswer(body: unknown): { server: ToolServerInfo; authorizeUrl: string | null } | null {
	if (!isRecord(body)) return null;
	const server = readToolServer(body.server);
	if (!server) return null;
	let authorizeUrl: string | null = null;
	try {
		const parsed = new URL(text(body.authorizeUrl));
		if (parsed.protocol === "https:") authorizeUrl = parsed.toString();
	} catch {
		// No sign-in page in the answer.
	}
	return { server, authorizeUrl };
}

export function toolServerErrorMessage(body: unknown): string | null {
	return isRecord(body) && text(body.error).trim() ? text(body.error).trim() : null;
}

export interface ToolServerForm {
	label: string;
	url: string;
	authKind: ToolServerAuthKind;
	token: string;
	headerName: string;
	headerValue: string;
}

export const EMPTY_TOOL_SERVER_FORM: ToolServerForm = { label: "", url: "", authKind: "oauth", token: "", headerName: "", headerValue: "" };

export type ToolServerFormProblem = { field: "url"; problem: ToolServerUrlProblem } | { field: "token" | "headerName" | "headerValue" };

/**
 * What the form sends, or the first field that is wrong. Only the fields the chosen sign-in
 * uses are sent, so a token typed before switching to another kind does not leave the page.
 */
export function toolServerAddBody(form: ToolServerForm): { body: Record<string, string> } | { problem: ToolServerFormProblem } {
	const cleaned = cleanToolServerUrl(form.url);
	if ("problem" in cleaned) return { problem: { field: "url", problem: cleaned.problem } };
	const body: Record<string, string> = { label: form.label.trim(), url: cleaned.url, authKind: form.authKind };
	if (form.authKind === "bearer") {
		if (!form.token.trim()) return { problem: { field: "token" } };
		body.token = form.token.trim();
	} else if (form.authKind === "header") {
		const name = cleanHeaderName(form.headerName);
		if (!name) return { problem: { field: "headerName" } };
		if (!form.headerValue.trim()) return { problem: { field: "headerValue" } };
		body.headerName = name;
		body.headerValue = form.headerValue.trim();
	}
	return { body };
}
