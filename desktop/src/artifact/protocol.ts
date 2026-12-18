/**
 * Messages between the artifact editor page (page-bridge.ts) and its helper
 * (sidecar.ts): one JSON object per line, page to helper on stdin, helper to
 * page on stdout. Bytes travel as base64; a large request body goes as files
 * the page wrote to the temp folder.
 */

/** Bytes inside an argument or a result: an ArrayBuffer or typed array, as base64. */
export interface WireBytes {
	__aeBytes: string;
}

export type PageToHelper =
	/** `ipcRenderer.invoke(channel, ...args)`. */
	| { t: "invoke"; id: number; ch: string; args: unknown[] }
	/** `ipcRenderer.send(channel, ...args)`: no answer. */
	| { t: "send"; ch: string; args: unknown[] }
	/** A request the page may not make itself: loopback, another host. */
	| {
			t: "http";
			id: number;
			url: string;
			method: string;
			headers: [string, string][];
			body: null | { b64: string } | { files: string[] };
	  }
	| { t: "http-cancel"; id: number }
	/** The page's answer to an `ask`. */
	| { t: "answer"; id: number; value: unknown };

export type HelperToPage =
	| { t: "ready"; assetOrigin: string; version: string; pid: number }
	| { t: "result"; id: number; ok: true; value: unknown }
	| { t: "result"; id: number; ok: false; error: string }
	/** `webContents.send(channel, ...args)`. */
	| { t: "event"; ch: string; args: unknown[] }
	| { t: "http-head"; id: number; status: number; statusText: string; headers: [string, string][]; url: string }
	| { t: "http-data"; id: number; b64: string }
	| { t: "http-end"; id: number }
	| { t: "http-error"; id: number; error: string }
	/** Something only the page can do: show a dialog. */
	| { t: "ask"; id: number; kind: string; payload: unknown };

export function isWireBytes(value: unknown): value is WireBytes {
	return typeof value === "object" && value !== null && typeof (value as WireBytes).__aeBytes === "string";
}
