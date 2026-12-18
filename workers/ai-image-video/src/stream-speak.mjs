/**
 * stream-speak.mjs — FIFO speak turns with optional barge-in.
 * Live delivery plays on the compositor; playlist delivery is marked
 * rendering until the baked MP4 is inserted.
 */

import { randomUUID } from "node:crypto";

/**
 * @typedef {"pending" | "rendering" | "ready" | "playing" | "cancelled"} SpeakStatus
 * @typedef {"live" | "playlist"} SpeakDelivery
 * @typedef {{
 *   id: string,
 *   text: string,
 *   voiceId: string | null,
 *   delivery: SpeakDelivery,
 *   status: SpeakStatus,
 *   lookaheadSec: number,
 *   queueItemId: string | null,
 *   createdAt: number,
 * }} SpeakTurn
 */

export function createSpeakQueue() {
	/** @type {SpeakTurn[]} */
	let turns = [];

	function notTerminal(t) {
		return t.status !== "cancelled" && t.status !== "playing";
	}

	return {
		list() {
			return turns.map((t) => ({ ...t }));
		},

		/**
		 * @param {{
		 *   text: string,
		 *   voiceId?: string | null,
		 *   delivery: SpeakDelivery,
		 *   lookaheadSec?: number,
		 *   bargeIn?: boolean,
		 *   queueItemId?: string | null,
		 * }} opts
		 */
		enqueue(opts) {
			if (opts.bargeIn) {
				for (const t of turns) {
					if (t.status === "pending" || t.status === "rendering" || t.status === "ready") {
						t.status = "cancelled";
					}
				}
			}
			const delivery = opts.delivery === "playlist" ? "playlist" : "live";
			const lookahead =
				typeof opts.lookaheadSec === "number" && Number.isFinite(opts.lookaheadSec)
					? opts.lookaheadSec
					: 0.6;
			/** @type {SpeakTurn} */
			const turn = {
				id: randomUUID(),
				text: String(opts.text),
				voiceId: opts.voiceId ?? null,
				delivery,
				status: delivery === "live" ? "pending" : "rendering",
				lookaheadSec: lookahead,
				queueItemId: opts.queueItemId ?? null,
				createdAt: Date.now(),
			};
			turns.push(turn);
			return { ...turn };
		},

		/** First not-yet-playing live turn, FIFO (enqueue order). Lookahead is metadata for the compositor. */
		nextLive() {
			return (
				turns.find((t) => t.delivery === "live" && t.status === "pending") ?? null
			);
		},

		/** @param {string} id */
		markPlaying(id) {
			const t = turns.find((x) => x.id === id);
			if (t) t.status = "playing";
			return t ? { ...t } : null;
		},

		/** @param {string} id @param {string} [queueItemId] */
		markReady(id, queueItemId) {
			const t = turns.find((x) => x.id === id);
			if (!t) return null;
			t.status = "ready";
			if (queueItemId) t.queueItemId = queueItemId;
			return { ...t };
		},

		/** @param {string} [id] */
		cancel(id) {
			if (!id) {
				let n = 0;
				for (const t of turns) {
					if (notTerminal(t) && t.status !== "playing") {
						t.status = "cancelled";
						n++;
					}
				}
				return { cancelled: n };
			}
			const t = turns.find((x) => x.id === id);
			if (!t) return { cancelled: 0 };
			if (t.status === "playing") return { cancelled: 0, playing: true };
			t.status = "cancelled";
			return { cancelled: 1 };
		},

		active() {
			return turns.filter(
				(t) => t.status === "pending" || t.status === "rendering" || t.status === "ready" || t.status === "playing",
			);
		},
	};
}
