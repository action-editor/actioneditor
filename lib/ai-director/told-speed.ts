/**
 * "The first 3 seconds are now playing at half speed", of a clip that plays at 0.67: so said the model of four in 25
 * steps that had set a speed (Qwen 3.5 4B, 2026-12-31). A sentence of a reply that names another speed than was set.
 *
 * Pure. agent-loop.ts leaves such a sentence out.
 */

import { anyOf, plain } from "./translate-request";

const HALF = anyOf(
	"half[ -](?:(?:the|its|their|of|a) )*(?:(?:original|normal|usual|regular) )?(?:speed|pace|rate|tempo)|half as (?:fast|quick)\\w*|twice as slow\\w*|two times slower",
	"mitad de (?:(?:la|su) )?(?:velocidad|rapid\\w*)|media velocidad|dos veces mas lent\\w*",
	"moitie de (?:(?:la|sa|leur) )?vitesse|(?:mi|demi)[ -]vitesse|deux fois (?:plus lent\\w*|moins (?:vite|rapide\\w*))",
	"meta (?:(?:della|di) )?(?:(?:sua|loro) )?velocita|due volte piu lent\\w*",
	"metade da (?:sua )?velocidade|meia velocidade|duas vezes mais (?:lent\\w*|devagar)",
	"आधी (?:गति|रफ्तार|स्पीड)|半分の(?:速度|速さ|スピード)|(?:速度|速さ|スピード)[がをは]?半分|半速|一半的?速度|速度的一半|慢了?一倍|[减減]半",
);
const TWICE = anyOf(
	"(?:double|twice)[ -](?:(?:the|its|their) )*(?:(?:original|normal|usual|regular) )?(?:speed|pace|rate|tempo)|twice as (?:fast|quick)\\w*|two times (?:faster|as fast)",
	"doble de (?:(?:la|su) )?(?:velocidad|rapid\\w*)|doble velocidad|velocidad doble|dos veces mas rapid\\w*",
	"deux fois plus (?:vite|rapide\\w*)|double (?:de )?(?:(?:la|sa) )?vitesse|vitesse doublee?",
	"doppio della (?:(?:sua|loro) )?velocita|velocita doppia|doppia velocita|due volte piu (?:veloc\\w*|rapid\\w*)",
	"dobro da (?:sua )?velocidade|velocidade dobrada|duas vezes mais (?:rapid\\w*|veloz)",
	"दोगुन|दुगुन|दुगन|(?<![\\d.])倍(?:速|の速)|二倍|[两兩双雙]倍",
);
/** "1.5x", "0,67 fois", "2倍". */
const TIMES = /(\d+(?:[.,]\d+)?) ?(?:[x×](?![\p{L}\p{N}])|倍|गुन|(?:times|veces|fois|volte|vezes)(?![\p{L}]))/gu;
const SHARE = /(\d+(?:[.,]\d+)?) ?[%％]/gu;
const OF_ITS_SPEED = /speed|pace|slow|fast|velocid|vitess|velocit|lent|rapid|veloc|गति|स्पीड|रफ्तार|धीम|तेज|速|慢|快/u;

/** `speeds`: the ones that were set, 1 is as it was recorded. */
export function namesAnotherSpeed(sentence: string, speeds: readonly number[]): boolean {
	if (!speeds.length) return false;
	const words = plain(sentence);
	const numbers = (pattern: RegExp) => [...words.matchAll(pattern)].map(([, n]) => Number(n.replace(",", ".")));
	const near = (said: number, meant: (speed: number) => number[], by: number) => speeds.some((speed) => meant(speed).some((one) => Math.abs(one - said) < by));
	const is = (said: number) => near(said, (speed) => [speed], 0.02);
	// "67% of its speed", "33% slower".
	const asAShare = (said: number) => near(said, (speed) => [speed * 100, Math.abs(1 - speed) * 100], 1.5);
	return (HALF.test(words) && !is(0.5)) || (TWICE.test(words) && !is(2)) || numbers(TIMES).some((n) => !is(n)) || (OF_ITS_SPEED.test(words) && numbers(SHARE).some((n) => !asAShare(n)));
}
