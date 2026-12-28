/**
 * The simulated editor checks that a drawing parses, which takes a browser. Under Node every
 * drawing passes: whether it parses was settled in the page, when it was drawn.
 */
export function stubDomParser(): void {
	(globalThis as { DOMParser?: unknown }).DOMParser ??= class {
		parseFromString() {
			return { querySelector: () => null, documentElement: { querySelector: () => ({}) } };
		}
	};
}
