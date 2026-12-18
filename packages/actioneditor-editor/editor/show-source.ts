/** A Sources row the chat's Show me button should open and highlight. */

export interface ShowSourceRequest {
	kind: "website" | "rss";
	url: string;
}

let pending: ShowSourceRequest | null = null;

export function requestShowSource(req: ShowSourceRequest): void {
	pending = req;
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent("ec-show-source", { detail: req }));
}

export function peekShowSource(): ShowSourceRequest | null {
	return pending;
}

export function sameSourceHost(a: string, b: string): boolean {
	try {
		const host = (value: string) =>
			new URL(value).hostname.replace(/^www\./i, "").toLowerCase();
		return host(a) === host(b);
	} catch {
		return false;
	}
}
