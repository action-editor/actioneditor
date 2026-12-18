/**
 * The frames `test/transition-registry.test.ts` compares, and the fake canvas
 * that records them.
 *
 * Node has no canvas, so a pixel comparison is out of reach here. What can be
 * compared exactly is every call and property write the engine makes on its
 * 2D context, in order, with its arguments: two runs that draw the same list
 * draw the same pixels. `test/fixtures/transition-engine-draw-calls.json` holds
 * that list as the engine drew it when each transition was a `case` in a
 * switch, before there was a registry.
 */

export type DrawLog = Array<[string, ...unknown[]]>;

export const FROM = { label: "<from>", width: 64, height: 36 };
export const TO = { label: "<to>", width: 64, height: 36 };

function show(value: unknown): unknown {
	if (value === FROM) return FROM.label;
	if (value === TO) return TO.label;
	if (typeof value === "number") return Number(value.toFixed(6));
	return value;
}

/** Put a recording `OffscreenCanvas` and `createImageBitmap` on the global. Returns the log and the undo. */
export function installFakeCanvas(): { log: DrawLog; restore: () => void } {
	const log: DrawLog = [];
	const g = globalThis as Record<string, unknown>;
	const before = { canvas: g.OffscreenCanvas, bitmap: g.createImageBitmap };

	class FakeOffscreenCanvas {
		constructor(
			public width: number,
			public height: number,
		) {}
		getContext() {
			const state: Record<string, unknown> = { globalAlpha: 1, fillStyle: "#000000" };
			return new Proxy(state, {
				get(target, key) {
					if (typeof key !== "string") return undefined;
					if (key in target) return target[key];
					return (...args: unknown[]) => {
						log.push([key, ...args.map(show)]);
					};
				},
				set(target, key, value) {
					if (typeof key === "string") {
						target[key] = value;
						log.push([`=${key}`, show(value)]);
					}
					return true;
				},
			});
		}
	}

	g.OffscreenCanvas = FakeOffscreenCanvas;
	g.createImageBitmap = async () => ({ label: "<frame>", width: 64, height: 36, close() {} });
	return {
		log,
		restore: () => {
			g.OffscreenCanvas = before.canvas;
			g.createImageBitmap = before.bitmap;
		},
	};
}

interface Case {
	name: string;
	type: string;
	params: Record<string, unknown>;
}

const PROGRESS = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1, -0.5, 1.5];

function cases(): Case[] {
	const out: Case[] = [];
	const add = (type: string, params: Record<string, unknown> = {}) =>
		out.push({ name: `${type} ${JSON.stringify(params)}`, type, params });

	add("crossfade");
	for (const curve of ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "no-such-curve"]) add("crossfade", { curve });
	for (const type of ["dipToBlack", "dipToWhite"]) {
		add(type);
		add(type, { holdDuration: 0.1 });
		add(type, { holdDuration: 1 });
		add(type, { holdDuration: 0.5, curve: "ease" });
	}
	add("wipe");
	for (const direction of ["left", "right", "up", "down", "diagonal", "sideways"]) {
		add("wipe", { direction });
		add("wipe", { direction, softness: 0.5 });
	}
	add("slide");
	for (const direction of ["left", "right", "up", "down", "sideways"]) {
		add("slide", { direction });
		add("slide", { direction, pushOut: true });
		add("push", { direction });
	}
	add("push");
	add("zoom");
	add("zoom", { scale: 3 });
	add("zoom", { scale: 1.5, center: { x: 0.25, y: 0.75 } });
	add("zoom", { scale: 0, center: { x: 0, y: 0 }, curve: "ease-out" });
	// Types no engine has heard of: a plugin's id with the plugin gone, a
	// misspelling, and names no transition has ever been registered under.
	add("acme/glitch", { amount: 3 });
	add("dissolve");
	add("iris", { shape: "star" });
	add("", { curve: "ease" });
	return out;
}

type Engine = {
	renderTransition(
		from: never,
		to: never,
		transition: never,
		progress: number,
	): Promise<{ gpuAccelerated: boolean }>;
};

/** Draw every case at every progress on a 64x36 engine; the result is keyed `case @progress`. */
export async function drawAllCases(
	makeEngine: (width: number, height: number) => Engine,
	log: DrawLog,
): Promise<Record<string, DrawLog>> {
	const engine = makeEngine(64, 36);
	const out: Record<string, DrawLog> = {};
	for (const c of cases()) {
		for (const progress of PROGRESS) {
			log.length = 0;
			await engine.renderTransition(
				FROM as never,
				TO as never,
				{ id: "t", clipAId: "a", clipBId: "b", type: c.type, duration: 1, params: c.params } as never,
				progress,
			);
			out[`${c.name} @${progress}`] = log.slice();
		}
	}
	return out;
}
