/**
 * The clip kinds a livestream player's template needs (./player.ts): which
 * kinds its clips name, and the wait for the plugins that draw them to start.
 * Reads the clip-kind registry (and, for the transitions and animations a
 * plugin adds as data, those three registries) and nothing else, so it runs
 * anywhere.
 * It names no kind: a kind is drawable when `getClipKind` has it
 * (packages/actioneditor-core/src/plugins/registry.ts), whoever registered it.
 */
import {
	getCaptionAnimation,
	getClipKind,
	getTextAnimation,
	getTransition,
	onCaptionAnimationsChanged,
	onClipKindsChanged,
	onTextAnimationsChanged,
	onTransitionsChanged,
} from "@actioneditor/core";

/** The kinds a project's plugin clips name, each once. */
export function pluginClipKindsIn(clips: unknown): string[] {
	if (!Array.isArray(clips)) return [];
	const kinds = new Set<string>();
	for (const clip of clips) {
		const kind = clip && typeof clip === "object" ? (clip as { kind?: unknown }).kind : null;
		if (typeof kind === "string" && kind) kinds.add(kind);
	}
	return [...kinds];
}

/** Those of `kinds` nothing on this page draws yet. */
export function unregisteredClipKinds(kinds: readonly string[]): string[] {
	return kinds.filter((kind) => !getClipKind(kind));
}

/**
 * Resolves true as soon as every one of `kinds` is registered, or false after
 * `timeoutMs` when some still are not. Never rejects.
 */
export function waitForClipKinds(kinds: readonly string[], timeoutMs: number): Promise<boolean> {
	if (unregisteredClipKinds(kinds).length === 0) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		let stop: () => void = () => undefined;
		const done = (ok: boolean) => {
			if (timer) clearTimeout(timer);
			stop();
			resolve(ok);
		};
		stop = onClipKindsChanged(() => {
			if (unregisteredClipKinds(kinds).length === 0) done(true);
		});
		timer = setTimeout(() => done(unregisteredClipKinds(kinds).length === 0), Math.max(0, timeoutMs));
	});
}

/**
 * The transitions and animations a template names by a registered id
 * (`registeredIdsIn`, lib/template/requires.ts). A plugin adds them as data
 * (./contributions.ts); until it has, a transition is a plain cut and an
 * animation is none.
 */
export interface PlayerRegisteredIds {
	transitions?: readonly string[];
	textAnimations?: readonly string[];
	captionAnimations?: readonly string[];
}

/** Those of `ids` nothing on this page has registered yet, in one list. Asks each family's registry; names no id. */
export function unregisteredIds(ids: PlayerRegisteredIds): string[] {
	return [
		...(ids.transitions ?? []).filter((id) => !getTransition(id)),
		...(ids.textAnimations ?? []).filter((id) => !getTextAnimation(id)),
		...(ids.captionAnimations ?? []).filter((id) => !getCaptionAnimation(id)),
	];
}

/** As `waitForClipKinds`, for those ids: true as soon as all are registered, false after `timeoutMs`. Never rejects. */
export function waitForRegisteredIds(ids: PlayerRegisteredIds, timeoutMs: number): Promise<boolean> {
	if (unregisteredIds(ids).length === 0) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		let stops: Array<() => void> = [];
		const done = (ok: boolean) => {
			if (timer) clearTimeout(timer);
			for (const stop of stops) stop();
			stops = [];
			resolve(ok);
		};
		const check = () => {
			if (unregisteredIds(ids).length === 0) done(true);
		};
		stops = [onTransitionsChanged(check), onTextAnimationsChanged(check), onCaptionAnimationsChanged(check)];
		timer = setTimeout(() => done(unregisteredIds(ids).length === 0), Math.max(0, timeoutMs));
	});
}
