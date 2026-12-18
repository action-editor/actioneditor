/**
 * The step to show for `from`: that one, or the next one along `direction`
 * that does not ask to be skipped. May run past either end (-1 or the length).
 *
 * A step already shown in this run is never skipped. `skipIf` looks at the
 * page as it is now, and going back the panel a step lives in is often closed
 * again (its `onEnter` reopens it), so Back used to jump over steps the person
 * had just read.
 */
export function resolveStep(
	steps: ReadonlyArray<{ skipIf?: () => boolean }>,
	from: number,
	direction: 1 | -1,
	shown: ReadonlySet<number>,
): number {
	let idx = from;
	while (idx >= 0 && idx < steps.length && !shown.has(idx) && steps[idx].skipIf?.()) idx += direction;
	return idx;
}
