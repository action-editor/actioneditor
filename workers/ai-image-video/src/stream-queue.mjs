/**
 * stream-queue.mjs — In-memory view of the active playlist for next/skip/seek.
 * Membership lives in Supabase; this never writes Postgres. The path of the
 * currently playing file is frozen until the inner ffmpeg exits — reorder and
 * setItems must not mutate it.
 */

/**
 * @typedef {{ id: string, url?: string, path?: string, durationSec?: number | null }} StreamItem
 */

export function createStreamQueue() {
	/** @type {StreamItem[]} */
	let items = [];
	let loop = true;
	/** @type {string | null} */
	let nowPlayingId = null;
	/** Frozen filesystem path of the playing file. Never rewritten in place. */
	/** @type {string | null} */
	let nowPlayingPath = null;
	/** Last real item that finished (not __idle__). nextReady advances from here. */
	/** @type {string | null} */
	let lastId = null;
	let playheadSec = 0;

	function indexOf(id) {
		return items.findIndex((i) => i.id === id);
	}

	return {
		snapshot() {
			return {
				items: items.map((i) => ({ ...i })),
				loop,
				nowPlayingId,
				nowPlayingPath,
				playheadSec,
			};
		},

		setLoop(value) {
			loop = Boolean(value);
		},

		getLoop() {
			return loop;
		},

		/**
		 * Replace the active list. If the playing id is gone, caller should skip.
		 * @param {StreamItem[]} nextItems
		 * @param {{ cut?: boolean }} [opts]
		 */
		setItems(nextItems, opts = {}) {
			items = (nextItems ?? []).map((i) => ({
				id: String(i.id),
				url: i.url,
				path: i.path,
				durationSec: i.durationSec ?? null,
			}));
			const stillHere =
				nowPlayingId != null && items.some((i) => i.id === nowPlayingId);
			if (opts.cut) return { skip: true, cut: true };
			if (nowPlayingId && !stillHere) return { skip: true, cut: false };
			return { skip: false, cut: false };
		},

		/** @param {string} id @param {string} path */
		markPlaying(id, path) {
			nowPlayingId = id;
			nowPlayingPath = path;
			playheadSec = 0;
		},

		clearPlaying() {
			if (nowPlayingId && nowPlayingId !== "__idle__") lastId = nowPlayingId;
			nowPlayingId = null;
			nowPlayingPath = null;
			playheadSec = 0;
		},

		currentPath() {
			return nowPlayingPath;
		},

		nowPlayingId() {
			return nowPlayingId;
		},

		setPlayhead(sec) {
			playheadSec = Number.isFinite(sec) ? Math.max(0, sec) : 0;
		},

		getPlayhead() {
			return playheadSec;
		},

		itemById(id) {
			return items.find((i) => i.id === id) ?? null;
		},

		itemAt(index) {
			if (!Number.isInteger(index) || index < 0 || index >= items.length) {
				return null;
			}
			return items[index] ?? null;
		},

		/**
		 * Next item after the current one. Loop wraps; empty list → null.
		 * Does not advance nowPlaying (ffmpeg exit / skip does that).
		 */
		nextReady() {
			if (items.length === 0) return null;
			const from = nowPlayingId && nowPlayingId !== "__idle__" ? nowPlayingId : lastId;
			if (!from) return items[0] ?? null;
			const idx = indexOf(from);
			if (idx < 0) return items[0] ?? null;
			if (nowPlayingId && nowPlayingId !== "__idle__") {
				const nxt = items[idx + 1];
				if (nxt) return nxt;
				return loop ? items[0] ?? null : null;
			}
			const nxt = items[idx + 1];
			if (nxt) return nxt;
			return loop ? items[0] ?? null : null;
		},

		/**
		 * Kill-current semantics: return the item that should play after skip.
		 */
		skipTarget() {
			return this.nextReady();
		},

		/**
		 * @param {{ itemId?: string, index?: number, timeSec?: number }} opts
		 */
		seek(opts = {}) {
			let target = null;
			if (typeof opts.itemId === "string" && opts.itemId) {
				target = this.itemById(opts.itemId);
			} else if (typeof opts.index === "number") {
				target = this.itemAt(opts.index);
			} else if (nowPlayingId) {
				target = this.itemById(nowPlayingId);
			} else {
				target = items[0] ?? null;
			}
			const timeSec =
				typeof opts.timeSec === "number" && Number.isFinite(opts.timeSec)
					? Math.max(0, opts.timeSec)
					: 0;
			playheadSec = timeSec;
			return { item: target, timeSec, restart: true };
		},

		/**
		 * Same membership, new order. 409 if the set differs.
		 * Does not restart the current file.
		 * @param {string[]} ids
		 */
		reorder(ids) {
			const current = new Set(items.map((i) => i.id));
			const next = ids ?? [];
			if (next.length !== current.size || next.some((id) => !current.has(id))) {
				const err = new Error("reorder set differs from current membership");
				err.status = 409;
				throw err;
			}
			const byId = new Map(items.map((i) => [i.id, i]));
			items = next.map((id) => byId.get(id));
			return { nowPlayingId, nowPlayingPath };
		},
	};
}
