/**
 * A tool server a person adds by its address: Settings → Plugins → Add tool server….
 *
 * There is no file. The app reads the address that was typed
 * (`toolServerAddress`), writes a `plugin.json` for it itself
 * (`toolServerManifest`) and keeps that like an installed plugin: in the same
 * list, switched off until the same prompt is answered, removed the same way.
 * The manifest it writes is one any plugin author could have written, and it
 * is checked by the same rules (`parsePluginManifest`), so nothing typed here
 * can ask for more than a tool server may have.
 *
 * What may be typed:
 *
 * - `https://mcp.example.com/mcp` (or without `https://`): a named host on
 *   the usual port;
 * - `http://127.0.0.1:8787/mcp`, `http://localhost:8787/mcp` or
 *   `local:8787/mcp`: a program on this computer;
 * - `http://192.168.1.20:8000/mcp` or `lan:192.168.1.20:8000/mcp`: one device
 *   on the home network, by a private IPv4 address (D26).
 *
 * Plain http is for the last two only, and never to a port the app itself
 * listens on. An address carries no user name, no query string and no
 * fragment: a key is typed into the app's own window and kept encrypted.
 *
 * Pure, and safe in the page and in Node. Tested in
 * test/plugin-tool-server-entry.test.ts.
 */
import {
	isPluginHostName,
	isPrivateLanAddress,
	isReservedPluginPort,
	networkPermissionFor,
	networkTargetOf,
	networkTargetString,
	PLUGIN_TEXT_MAX,
	PLUGIN_URL_MAX,
	type PluginManifestResult,
	type PluginNetworkTarget,
	parsePluginManifest,
	TOOL_SERVER_ID_PREFIX,
} from "./plugin-manifest";

/** Every tool server added by its address has an id that starts with this; no plugin may take one. */
export { TOOL_SERVER_ID_PREFIX };
/** The one key a tool server added by its address can have: sent as `Authorization: Bearer <key>`. */
export const TOOL_SERVER_SECRET = "key";
export const TOOL_SERVER_VERSION = "1.0.0";

export type ToolServerAddress = { ok: true; url: string; target: PluginNetworkTarget } | { ok: false; error: string };

const HTTP_ONLY_FOR =
	"Plain http is only for a program on this computer (http://127.0.0.1:<port>/… or local:<port>/…) or a device on your home network (lan:<address>:<port>/…). A server on the internet needs an address that starts with https://.";

function refuse(error: string): ToolServerAddress {
	return { ok: false, error };
}

/** `local:8787/mcp` and `lan:192.168.1.20:8000/mcp` written out as addresses; anything else as it is. */
function expandShorthand(text: string): string | ToolServerAddress {
	const local = /^local:(\d{1,5})(\/.*)?$/i.exec(text);
	if (local) return `http://127.0.0.1:${local[1]}${local[2] ?? "/"}`;
	if (/^local:/i.test(text)) return refuse("Write a program on this computer as local:<port>, such as local:8787/mcp.");
	const lan = /^lan:([^/:]+):(\d{1,5})(\/.*)?$/i.exec(text);
	if (lan) {
		const address: string = lan[1];
		// Held as a plain yes or no: the check narrows its argument's type, and the address is still wanted for the sentence.
		const isPrivate: boolean = isPrivateLanAddress(address);
		if (!isPrivate) {
			return refuse(
				`${address.slice(0, 60)} is not an address on a home network: it must be four numbers starting with 10., 172.16. to 172.31. or 192.168. A server on the internet needs an address that starts with https://.`,
			);
		}
		return `http://${address}:${lan[2]}${lan[3] ?? "/"}`;
	}
	if (/^lan:/i.test(text)) return refuse("Write a device on your home network as lan:<address>:<port>, such as lan:192.168.1.20:8000/mcp.");
	// A host with no scheme is meant as https. A port after the host makes `URL` read the host as a scheme, so this comes first.
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && /^[a-z0-9.-]+(?::\d+)?(?:\/|$)/i.test(text)) {
		const host = text.split(/[/:]/)[0].toLowerCase();
		return `${host === "localhost" || host === "127.0.0.1" || isPrivateLanAddress(host) ? "http" : "https"}://${text}`;
	}
	return text;
}

/**
 * The address a person typed, as the one the app will use, or the sentence
 * that says why it will not. `reservedPorts` are the ports the app picked for
 * itself in this launch, beyond the fixed ones the manifest module knows.
 */
export function toolServerAddress(typed: unknown, reservedPorts: readonly number[] = []): ToolServerAddress {
	if (typeof typed !== "string" || !typed.trim()) return refuse("Enter the tool server's address.");
	const text = typed.trim();
	if (text.length > PLUGIN_URL_MAX) return refuse("That address is too long.");
	if (/\s/.test(text)) return refuse("An address has no spaces in it.");
	const expanded = expandShorthand(text);
	if (typeof expanded !== "string") return expanded;
	let url: URL;
	try {
		url = new URL(expanded);
	} catch {
		return refuse("That is not an address. A tool server's address looks like https://mcp.example.com/mcp.");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		return refuse("A tool server is reached at an https address. Starting a program on this computer is not something Action Editor does: start it yourself and enter its address (local:<port>/…).");
	}
	if (url.username || url.password) return refuse("Take the user name and password out of the address.");
	if (url.search) return refuse("Take everything after the ? out of the address. If it is a key, tick “It needs a key” and enter it when asked.");
	if (url.hash) return refuse("Take everything after the # out of the address.");
	const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
	const host = url.hostname;
	const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
	if (url.protocol === "http:") {
		if (!loopback && !isPrivateLanAddress(host)) return refuse(HTTP_ONLY_FOR);
		if (isReservedPluginPort(port, reservedPorts)) return refuse(`Port ${port} is one Action Editor itself uses, so it cannot be a tool server's.`);
	} else {
		if (loopback || isPrivateLanAddress(host)) {
			return refuse("A program on this computer or a device on your home network is reached over plain http: write http:// in front, or local:<port>/… or lan:<address>:<port>/….");
		}
		if (!isPluginHostName(host)) return refuse("An https address must name its host (mcp.example.com), not a number.");
		if (url.port !== "") return refuse("An https address must be on the usual port: leave the port out.");
	}
	const target = networkTargetOf(url);
	if (!target) return refuse("That address cannot be used for a tool server.");
	return { ok: true, url: url.href, target };
}

/** FNV-1a over the address, in base 36: the same address always gives the same id. */
function hashOf(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36).padStart(7, "0");
}

const COMMON_FIRST_LABELS: ReadonlySet<string> = new Set(["mcp", "api", "www", "app", "server", "tools"]);

/** A word for the end of the id, which is what a person sees in a tool's name: the site's own name, `local` or `lan`. */
function wordFor(target: PluginNetworkTarget): string {
	if (target.kind === "local") return "local";
	if (target.kind === "lan") return "lan";
	const labels = target.host.split(".").slice(0, -1);
	const named = labels.filter((label) => !COMMON_FIRST_LABELS.has(label));
	const word = (named[named.length - 1] ?? labels[labels.length - 1] ?? "server").replace(/[^a-z0-9]/g, "").slice(0, 20);
	return /^[a-z0-9]/.test(word) ? word : "server";
}

/** The id the app gives a tool server at this address: `toolserver.u<hash>.<word>`. */
export function toolServerId(url: string, target: PluginNetworkTarget): string {
	return `${TOOL_SERVER_ID_PREFIX}u${hashOf(url)}.${wordFor(target)}`;
}

/** Whether a plugin id is one the app made for a tool server added by its address. */
export function isToolServerId(id: string): boolean {
	return id.startsWith(TOOL_SERVER_ID_PREFIX);
}

/** The place as a person would say it, for the default name: `mcp.example.com`, `127.0.0.1:8787`. */
function placeName(url: string): string {
	return new URL(url).host;
}

export interface ToolServerEntryInput {
	/** As typed. */
	address: unknown;
	/** What to call it in the list. The address's host when left out. */
	name?: unknown;
	/** It asks for a bearer key: one is declared, and typed later into the app's own window. */
	needsKey?: unknown;
}

/**
 * The `plugin.json` for a tool server added by its address, checked like any
 * other, or why it cannot be added. It asks for the address (a `network:`
 * permission), to add tools for the AI, and, with a key, to use that key
 * toward that address alone.
 */
export function toolServerManifest(input: ToolServerEntryInput, reservedPorts: readonly number[] = []): PluginManifestResult {
	const address = toolServerAddress(input.address, reservedPorts);
	if (!address.ok) return address;
	const place = placeName(address.url);
	let name = place;
	if (input.name !== undefined && input.name !== null && input.name !== "") {
		if (typeof input.name !== "string") return { ok: false, error: "The name must be text." };
		name = input.name.trim().replace(/\s+/g, " ");
		if (name.length > PLUGIN_TEXT_MAX) return { ok: false, error: `The name is longer than ${PLUGIN_TEXT_MAX} characters.` };
		if (!name) name = place;
	}
	const target = networkTargetString(address.target);
	const needsKey = input.needsKey === true;
	return parsePluginManifest({
		id: toolServerId(address.url, address.target),
		name,
		version: TOOL_SERVER_VERSION,
		apiVersion: 1,
		// A manifest names who made it. Nobody made this one: it was added from its address, which is what is shown.
		author: place,
		permissions: [networkPermissionFor(address.target), "director.tools", ...(needsKey ? ["secrets"] : [])],
		...(needsKey ? { secrets: [{ name: TOOL_SERVER_SECRET, label: "Key", sendTo: [target] }] } : {}),
		contributes: { mcpServers: [needsKey ? { url: address.url, secret: TOOL_SERVER_SECRET } : { url: address.url }] },
	}, { toolServer: true });
}
