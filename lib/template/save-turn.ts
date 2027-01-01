/**
 * One save of a template at a time in this page.
 *
 * Two at once (auto-save, and the person's Save or an export's in the same
 * moment) name the same version of the row. The second is refused, and when
 * the first one's answer is not in yet it looks as if somebody else had saved:
 * the editor then asked the person which version to keep, their own or their own.
 */

/** A save that hangs (a connection that died) does not hold up the others for longer. */
const LONGEST_WAIT_MS = 60_000;
/** Nor the opening of a template, which somebody is looking at. */
const LONGEST_OPENING_WAIT_MS = 15_000;

let last: Promise<void> = Promise.resolve();
/** The saves that have begun and not ended (`countSave`). */
const underWay = new Set<Promise<unknown>>();

async function atMost(ms: number, what: Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		what,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, ms);
		}),
	]);
	clearTimeout(timer);
}

/** Resolves when it is this save's turn, with what ends the turn. Ending it twice does nothing. */
export async function takeSaveTurn(): Promise<() => void> {
	const before = last;
	let end!: () => void;
	last = new Promise<void>((resolve) => {
		end = resolve;
	});
	await atMost(LONGEST_WAIT_MS, before);
	return end;
}

/**
 * Counts a save as under way until it ends, saved or not. It takes its turn
 * late: files on their way up go first. And it goes on after its row is written:
 * the template is filed in its pipeline, which another page would cut off.
 */
export function countSave<T>(save: Promise<T>): Promise<T> {
	underWay.add(save);
	const ended = () => void underWay.delete(save);
	save.then(ended, ended);
	return save;
}

/**
 * Resolves when the saves this page has begun have ended. Somebody who leaves
 * the editor and comes straight back opens the template while its last save is
 * still on the way: read before that ends, it is the one from before it.
 */
export async function savesEnded(): Promise<void> {
	if (underWay.size > 0) await atMost(LONGEST_OPENING_WAIT_MS, Promise.allSettled(underWay));
}
