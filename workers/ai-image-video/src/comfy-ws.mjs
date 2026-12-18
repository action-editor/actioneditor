/**
 * ComfyUI publishes execution progress on the websocket only. Upstream has no
 * `GET /progress` route, so the HTTP poll this worker used always 404'd and a
 * job bar sat on the worker's 8% floor until the run finished.
 *
 * Progress frames are addressed to the `client_id` that queued the prompt
 * (`send_json` targets `sid in self.sockets`), so the socket must be open with
 * `?clientId=<id>` *before* `/prompt` is posted with the same id, or the frames
 * go nowhere.
 */

/**
 * Node 20 has WebSocket only behind this flag, and the progress socket below
 * needs it (boot.mjs passes it to the controller). Nothing where WebSocket is
 * already there (Node 22) or the flag is unknown.
 */
export function websocketFlags(
	hasWebSocket = typeof globalThis.WebSocket === "function",
	allowed = process.allowedNodeEnvironmentFlags,
) {
	return !hasWebSocket && allowed?.has("--experimental-websocket") ? ["--experimental-websocket"] : [];
}

/** Normalize one raw ws frame into a progress event, or null when irrelevant. */
export function normalizeComfyMessage(raw) {
	let msg = raw;
	if (typeof raw === "string") {
		try {
			msg = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!msg || typeof msg !== "object") return null;
	const data = msg.data && typeof msg.data === "object" ? msg.data : {};
	const promptId = data.prompt_id ?? data.promptId ?? null;
	switch (msg.type) {
		case "progress": {
			const value = Number(data.value);
			const max = Number(data.max);
			if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0)
				return null;
			return { kind: "step", promptId, nodeId: idOf(data.node), value, max };
		}
		case "progress_state": {
			const nodes = [];
			for (const [nodeId, state] of Object.entries(data.nodes ?? {})) {
				const value = Number(state?.value);
				const max = Number(state?.max);
				nodes.push({
					nodeId: idOf(state?.real_node_id ?? state?.node_id ?? nodeId),
					state: typeof state?.state === "string" ? state.state : "running",
					value: Number.isFinite(value) ? value : 0,
					max: Number.isFinite(max) ? max : 0,
				});
			}
			if (nodes.length === 0) return null;
			return { kind: "state", promptId, nodes };
		}
		case "executing":
			// `node: null` is Comfy's end-of-prompt marker.
			return data.node == null
				? { kind: "prompt-idle", promptId }
				: { kind: "node-start", promptId, nodeId: idOf(data.node) };
		case "executed":
			return { kind: "node-done", promptId, nodeId: idOf(data.node) };
		case "execution_cached":
			return {
				kind: "nodes-cached",
				promptId,
				nodeIds: (Array.isArray(data.nodes) ? data.nodes : [])
					.map(idOf)
					.filter(Boolean),
			};
		case "execution_error":
			return {
				kind: "error",
				promptId,
				nodeId: idOf(data.node_id),
				message:
					typeof data.exception_message === "string"
						? data.exception_message
						: null,
			};
		case "execution_success":
			return { kind: "success", promptId };
		default:
			return null;
	}
}

function idOf(v) {
	return v == null ? null : String(v);
}

export function comfyWsUrl(httpOrigin, clientId) {
	const base = String(httpOrigin).replace(/^http/i, (m) =>
		m === "HTTP" ? "WS" : "ws",
	);
	return `${base}/ws?clientId=${encodeURIComponent(clientId)}`;
}

/**
 * Open a progress socket that survives a mid-run reconnect. Returns a handle
 * whose `frames` counter lets the caller decide the socket is dead and fall
 * back to polling.
 */
export function openComfyProgressSocket({
	origin,
	clientId,
	onEvent,
	log = () => {},
}) {
	const Sock = globalThis.WebSocket;
	const handle = {
		frames: 0,
		connected: false,
		supported: Boolean(Sock),
		close: () => {},
	};
	if (!Sock) {
		log("[comfy] no global WebSocket — falling back to HTTP progress polling");
		return handle;
	}
	let closed = false;
	let sock = null;
	let retry = null;

	const connect = () => {
		if (closed) return;
		try {
			sock = new Sock(comfyWsUrl(origin, clientId));
		} catch (e) {
			log(`[comfy] progress socket failed: ${e?.message ?? e}`);
			schedule();
			return;
		}
		sock.onopen = () => {
			handle.connected = true;
		};
		sock.onmessage = (ev) => {
			// Binary frames are image previews; only JSON carries progress.
			if (typeof ev.data !== "string") return;
			const event = normalizeComfyMessage(ev.data);
			if (!event) return;
			handle.frames++;
			try {
				onEvent(event);
			} catch {
				// progress is best-effort
			}
		};
		sock.onerror = () => {};
		sock.onclose = () => {
			handle.connected = false;
			schedule();
		};
	};

	const schedule = () => {
		if (closed || retry) return;
		retry = setTimeout(() => {
			retry = null;
			connect();
		}, 1_000);
	};

	handle.close = () => {
		closed = true;
		if (retry) clearTimeout(retry);
		retry = null;
		try {
			sock?.close();
		} catch {
			// already gone
		}
	};

	connect();
	return handle;
}

/**
 * Comfy drops frames addressed to a client_id it has no socket for, so give the
 * handshake a moment before queueing the prompt. Never fatal — a run without
 * progress is better than no run.
 */
export async function waitForComfySocket(handle, timeoutMs = 2_000) {
	if (!handle?.supported) return false;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (handle.connected) return true;
		await new Promise((r) => setTimeout(r, 50));
	}
	return handle.connected;
}
