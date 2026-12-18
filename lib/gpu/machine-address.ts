/**
 * The address and MCP key of a person's own GPU machine: the checks the editor's Settings → My GPU panel and the
 * account route (/api/user/gpu-machine) both run. Pure.
 */

/** https://1.2.3.4, https://host:8443 — no path, no trailing slash. Plain http only for localhost. */
export function normalizeMachineUrl(raw: string): string | null {
	let text = String(raw || "").trim();
	if (!text) return null;
	if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
	return `${url.protocol}//${url.host}`;
}

export function isMachineKey(key: string): boolean {
	return /^lg_[a-f0-9]{16,}$/.test(String(key || "").trim());
}
