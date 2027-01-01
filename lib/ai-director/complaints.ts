/**
 * "The title is too small", "the second clip is too loud", "the first clip is muted": what is wrong with a signed-in person's open
 * video, as the order it is: "Make the title bigger". Qwen3 4B took the second one for a question and answered which
 * clip is the second (2026-12-30). Beside the order that settles it, it is no order of its own: "Speed up the first
 * clip, it's too slow".
 *
 * Pure. director-runtime.ts reads the message so.
 */

import { endsAbruptly } from "./abrupt-ending";
import { captionsToLook } from "./captions-there";
import { lookAsAnOrder } from "./look-complaints";
import { heardAgain } from "./sound-words";
import { DELETES } from "./stretch-of-time";
import { plain } from "./translate-request";

/** What is too much of it, and what is wanted then. Written without accents. */
type Opposites = ReadonlyArray<readonly [string, string]>;
interface Language {
	/** `what`: the thing, `little`: "a bit", `how`: what there is too much of. */
	said: RegExp;
	opposites: Opposites;
	order: (what: string, wanted: string, little: boolean) => string;
}

const LETTERS = "[\\p{L}\\p{M}]";
const clause = (pattern: string) => new RegExp(`(?<=^|[.;,!]\\s+|\\s(?:and|but|y|pero|et|mais|e|ma|mas)\\s+)${pattern}(?!${LETTERS})`, "giu");

const LANGUAGES: readonly Language[] = [
	{
		said: clause(
			"(?:(?:i (?:think|feel|find)(?: that)?|now|but|and|so|ok(?:ay)?|hmm+|actually|it (?:seems|looks like)(?: that)?),?\\s+)*(?<what>(?:the|my|our|this|that|these|those|all|both|it|they)\\b(?:(?!\\btoo\\b)[^.;,!?])*?|(?:background )?(?:music|sound|audio|volume|voices?|captions?|subtitles?|titles?|text|clips?|transitions?|crossfades?)(?: (?:on|in|of|over|at) [^.;,!?]*?)?)(?:\\s+(?:is|are|looks?|sounds?|seems?|feels?|goes|go|plays?|runs?|moves?|lasts?)|['’](?:s|re))\\s+(?:(?:still|just|now|really)\\s+)*(?<little>a (?:little |tiny )?(?:bit|little|tad)\\s+|slightly\\s+)?(?:(?:way|much|far)\\s+)?too\\s+(?<how>[a-z]+)",
		),
		opposites: [
			["loud", "quieter"], ["quiet|soft|silent", "louder"], ["small|tiny|little", "bigger"], ["big|large|huge", "smaller"], ["long", "shorter"], ["short", "longer"],
			["fast|quick|quickly", "slower"], ["slow|slowly", "faster"], ["dark", "brighter"], ["bright", "darker"], ["pale", "more colourful"], ["thin", "bolder"],
		],
		// "Music is too loud", without its article.
		order: (what, wanted, little) => `make ${/^they$/i.test(what) ? "them" : /^(?:the|my|our|this|that|these|those|all|both|it)\b/i.test(what) ? what : `the ${what}`} ${little ? "a bit " : ""}${wanted}`,
	},
	{
		// "The first crossfade is over too fast": it is to take longer.
		said: clause("(?:(?:i (?:think|feel)(?: that)?|but|and|so),?\\s+)*(?<what>it|they|(?:the|my|our|this|that|these|those|both)\\b[^.;,!?]*?(?:clips?|shots?|scenes?|videos?|photos?|pictures?|images?|titles?|texts?|captions?|music|songs?|sounds?|voice(?:over)?|narration|transitions?|cross-?fades?|fades?|dissolves?|zoom|animations?|effects?)\\b[^.;,!?]*?)\\s+(?:(?:is|are)\\s+(?:over|done|gone|finished)|ends?|finish(?:es)?|stops?)\\s+(?<little>a (?:bit|little|tad)\\s+)?(?:(?:way|much|far)\\s+)?too\\s+(?<how>[a-z]+)"),
		opposites: [["fast|quick|quickly|soon|early|abruptly", "longer"], ["late", "shorter"]],
		order: (what, wanted, little) => `make ${/^they$/i.test(what) ? "them" : what} ${little ? "a bit " : ""}${wanted}`,
	},
	{
		// "The crossfades should not be so long", "I don't want the music that loud".
		said: clause(
			"(?:(?:i (?:think|feel)(?: that)?|please|but|and|so|ok(?:ay)?),?\\s+)*(?:(?<what>(?:the|my|our|this|that|these|those|all|both|it|they)\\b[^.;,!?]*?)\\s+(?:(?:should|must)(?:\\s+not|n['’]?t)|(?:does|do)(?:\\s+not|n['’]?t)\\s+(?:need|have)\\s+to)\\s+(?:be|look|sound|go|play|move|last|run)|(?:i\\s+)?(?:don['’]?t|do\\s+not)\\s+(?:want|make|let)\\s+(?<what2>(?:the|my|our|this|that|these|those)\\b[^.;,!?]*?)(?:\\s+(?:to\\s+)?be)?)\\s+(?:so|that|this|quite\\s+(?:so|that|as))\\s+(?<how>[a-z]+)",
		),
		opposites: [
			["loud", "quieter"], ["quiet|soft|silent", "louder"], ["small|tiny|little", "bigger"], ["big|large|huge", "smaller"], ["long", "shorter"], ["short", "longer"],
			["fast|quick|quickly", "slower"], ["slow|slowly", "faster"], ["dark", "brighter"], ["bright", "darker"], ["thin", "bolder"],
		],
		order: (what, wanted) => `make ${/^they$/i.test(what) ? "them" : what} ${wanted}`,
	},
	{
		// "The music is so loud", and nothing else: with more words it can be praise, "The title is really big now, thanks".
		said: /^(?:(?:i (?:think|feel|find)(?: that)?|hmm+|ugh|but|now),?\s+)*(?<what>(?:the|my|our|this|that|these|those|it|they)\b[^.;,!?]*?)(?:\s+(?:is|are|looks?|sounds?|seems?|goes|plays?|runs?)|['’](?:s|re))\s+(?:still\s+|just\s+)?(?:(?:so|really|very|super|extremely|incredibly|awfully|way)\s+(?<how>[a-z]+)|(?<how2>huge|tiny|enormous|gigantic))\s*[.!]*$/giu,
		opposites: [
			["loud", "quieter"], ["quiet|soft", "louder"], ["small|tiny|little", "bigger"], ["big|large|huge|enormous|gigantic", "smaller"], ["long", "shorter"], ["short", "longer"],
			["fast", "slower"], ["slow", "faster"], ["dark", "brighter"], ["bright", "darker"],
		],
		order: (what, wanted) => `make ${/^they$/i.test(what) ? "them" : what} ${wanted}`,
	},
	{
		said: clause("(?:(?:creo que|pero|y|ahora),?\\s+)*(?<what>(?:el|la|los|las|mi|mis|este|esta|estos|estas)\\b[^.;,!?]*?)\\s+(?:es|son|est[aá]n?|van?|suenan?|se (?:ven?|oyen?|escuchan?)|duran?)\\s+(?<little>un poco\\s+)?(?:demasiado|muy)\\s+(?<how>\\p{L}+)"),
		opposites: [
			["fuertes?|alt[oa]s?", "más bajo"], ["baj[oa]s?", "más alto"], ["peque[nñ][oa]s?|chic[oa]s?", "más grande"], ["grandes?", "más pequeño"], ["larg[oa]s?", "más corto"], ["cort[oa]s?", "más largo"],
			["r[aá]pid[oa]s?", "más lento"], ["lent[oa]s?", "más rápido"], ["oscur[oa]s?", "más brillante"], ["brillantes?|clar[oa]s?", "más oscuro"],
		],
		order: (what, wanted, little) => `haz ${what} ${little ? "un poco " : ""}${wanted}`,
	},
	{
		said: clause("(?:(?:je (?:trouve|pense) que|mais|et|maintenant),?\\s+)*(?<what>(?:(?:le|la|les|mon|ma|mes|ce|cette|ces)\\b|l['’])[^.;,!?]*?)\\s+(?:est|sont|va|vont|dure|durent|passe|passent)\\s+(?<little>un peu\\s+)?trop\\s+(?<how>\\p{L}+)"),
		opposites: [
			["forte?s?", "moins fort"], ["basse?s?|bas", "plus fort"], ["petite?s?", "plus grand"], ["grande?s?|grosse?s?|gros", "plus petit"], ["longue?s?|longtemps", "plus court"], ["courte?s?", "plus long"],
			["rapides?|vite", "plus lent"], ["lente?s?|lentement", "plus rapide"], ["sombres?|fonc[eé]e?s?", "plus lumineux"], ["claire?s?|lumineu(?:x|ses?)", "plus sombre"],
		],
		order: (what, wanted, little) => `rends ${what} ${little ? "un peu " : ""}${wanted}`,
	},
	{
		said: clause("(?:(?:penso che|ma|e|ora),?\\s+)*(?<what>(?:(?:il|lo|la|i|gli|le|questo|questa|mio|mia)\\b|l['’])[^.;,!?]*?)\\s+(?:è|sono|va|vanno|dura|durano|suona)\\s+(?<little>un po['’]?\\s+)?troppo\\s+(?<how>\\p{L}+)"),
		opposites: [
			["fort[ei]|alt[oaie]", "più basso"], ["bass[oaie]", "più alto"], ["piccol[oaie]", "più grande"], ["grand[ei]", "più piccolo"], ["lung[oa]|lunghi|lunghe", "più corto"], ["cort[oaie]|brev[ei]", "più lungo"],
			["veloc[ei]", "più lento"], ["lent[oaie]", "più veloce"], ["scur[oaie]", "più luminoso"], ["luminos[oaie]|chiar[oaie]", "più scuro"],
		],
		order: (what, wanted, little) => `rendi ${what} ${little ? "un po' " : ""}${wanted}`,
	},
	{
		said: clause("(?:(?:acho que|mas|e|agora),?\\s+)*(?<what>(?:o|a|os|as|meu|minha|este|esta)\\b[^.;,!?]*?)\\s+(?:é|são|est[aá]|estão|vai|vão|dura|duram|soa)\\s+(?<little>um pouco\\s+)?(?:(?:muito|demasiado)\\s+(?<how>\\p{L}+)|(?<how2>\\p{L}+)\\s+demais)"),
		opposites: [
			["alt[oa]s?", "mais baixo"], ["baix[oa]s?", "mais alto"], ["pequen[oa]s?", "maior"], ["grandes?", "menor"], ["long[oa]s?|comprid[oa]s?", "mais curto"], ["curt[oa]s?", "mais longo"],
			["r[aá]pid[oa]s?", "mais lento"], ["lent[oa]s?", "mais rápido"], ["escur[oa]s?", "mais brilhante"], ["clar[oa]s?|brilhantes?", "mais escuro"],
		],
		order: (what, wanted, little) => `deixe ${what} ${little ? "um pouco " : ""}${wanted}`,
	},
	{
		said: /(?:^|(?<=[।.!]\s*))(?<what>[^।.!?？]*?)\s+(?<little>थोड़[ाीे]\s+(?:ज़्यादा\s+|ज्यादा\s+)?)?(?:बहुत\s+(?:ज़्यादा\s+|ज्यादा\s+)?)(?<how>\S+)\s+(?:है|हैं)(?=\s*[।.!]?\s*$)/gu,
		opposites: [["छोट[ाीे]", "बड़ा"], ["बड़[ाीे]", "छोटा"], ["लंब[ाीे]|लम्ब[ाीे]", "छोटा"], ["तेज़?|तेज", "धीमा"], ["धीम[ाीे]", "तेज़"], ["गहर[ाीे]|अंधेर[ाीे]", "ज़्यादा चमकीला"]],
		order: (what, wanted, little) => `${what} को ${little ? "थोड़ा " : ""}${wanted} कर दो`,
	},
	{
		said: /(?:^|(?<=[。！]))(?<what>[^。！？?]*?)(?:は|が)(?<little>少し|ちょっと)?(?<how>大き|小さ|うるさ|長|短|速|早|遅|暗|明る)(?:すぎ|過ぎ)(?:る|ます|です)?(?=\s*[。！]?\s*$)/gu,
		opposites: [["大き|うるさ", "小さくして"], ["小さ", "大きくして"], ["長", "短くして"], ["短", "長くして"], ["速|早", "遅くして"], ["遅", "速くして"], ["暗", "明るくして"], ["明る", "暗くして"]],
		order: (what, wanted, little) => `${what}を${little ? "少し" : ""}${wanted}`,
	},
	{
		said: /(?:^|(?<=[。！]))(?<what>[^。！？?，,]*?)(?<little>有点|有點)?太(?<how>大声|大聲|吵|响|響|大|小声|小聲|小|长|長|短|快|慢|暗|亮)了?(?=\s*[。！]?\s*$)/gu,
		opposites: [["大声|大聲|吵|响|響", "小声一点"], ["小声|小聲", "大声一点"], ["大", "小一点"], ["小", "大一点"], ["长|長", "短一点"], ["短", "长一点"], ["快", "慢一点"], ["慢", "快一点"], ["暗", "亮一点"], ["亮", "暗一点"]],
		order: (what, wanted) => `把${what}调${wanted}`,
	},
];

/** "The app is too slow", "the export takes too long": nothing on the video. */
const NOT_ON_IT = /\b(?:ai|ia|director|assistant|bot|model|response|loading|connection|app|sites?|website|page|editor|exports?|uploads?|downloads?|render(?:s|ing)?|preview|chat|answers?|prices?|plans?|computer|browser|internet|aplicaci[oó]n|p[aá]gina|precio|application|prix|applicazione|prezzo|aplicativo|pre[cç]o)\b|ऐप|कीमत|アプリ|サイト|値段|应用|應用|网站|網站|价格|價格/i;

/** What there is too much of, and the orders that settle it, besides one that has the very word for what is wanted. */
const SETTLED_BY: ReadonlyArray<readonly [RegExp, RegExp]> = [
	[/loud|quiet|soft|silent/, /\b(?:mute|unmute|volume|sound|loud\w*|quiet\w*|turn\b.*\b(?:up|down))\b/],
	[/small|tiny|little|big|large|huge/, /\b(?:size|scale|shrink|enlarge|grow|big\w*|large\w*|small\w*)\b/],
	[/long|short/, /\b(?:trim|shorten|extend|lengthen|length|short\w*|long\w*|\d+ ?s\w*)\b/],
	[/fast|quick|slow/, /\b(?:speed|slow\w*|fast\w*|quick\w*|motion)\b/],
	[/dark|bright|pale/, /\b(?:brightness|bright\w*|dark\w*|lighten|light\w*|contrast|colou?r\w*)\b/],
	[/thin/, /\b(?:bold\w*|thick\w*|weight)\b/],
];
const THE_REASON = "\uE001";
/** With what joins it to its order. */
const REASON = new RegExp(`(?:\\s*[,;.!]|\\s+(?:and|but))?\\s*${THE_REASON}`, "g");
const AND_MORE = /^\s*(?:,|and|but|y|et|mais|e|ma|mas)?\s*(?:(?:is|also|a (?:bit|little)|way|much|far|un poco|un peu|un po|um pouco)\s+)*(?:too|demasiado|muy|trop|troppo|muito)\s+\p{L}/u;
const ONLY_IT = /^(?:it|they|this|that|these|those)$/i;
/** "Make it bigger", "hazlo más grande", "supprime-le". */
export const FOR_IT =
	/\b(?:it|them)\b|\b(?:haz|pon|borra|quita|elimina|corta|recorta|acelera|ralentiza|sube|baja|agranda|fa|rendi|togli|cancella|taglia|metti|alza|abbassa|accelera|rallenta)l[oaie]s?\b|\w-(?:le|la|les|l[oa]s?|os?|as?)\b|उसे|इसे|उसको|それ|它/;

const ENDS = "[\\s.!?。！？]*$";
/** "…, can you fix that?": asked behind a complaint it says nothing more, and with its question mark the whole was taken for a question (Qwen 3.5 4B, 2026-12-31). */
const FIX_IT = new RegExp(
	`(?:[\\s,;:.!—–-]+(?:(?:and|so|but|y|et|e|ed) )?|^)(?:${[
		"(?:please )?(?:(?:can|could|would|will) (?:you|we) )?(?:please )?(?:fix|correct|change|sort out|solve|repair|improve|adjust|do something about)(?: (?:it|that|this|them))?(?: (?:please|for me|up|somehow|now))*",
		"[¿]?(?:me )?(?:l[oa]s? )?(?:puedes|podr[ií]as|puede) (?:arreglar|corregir|cambiar|solucionar|ajustar|mejorar)(?:me)?(?:l[oa]s?)?(?: (?:eso|esto))?(?: por favor)?|arr[eé]gl[ae](?:me)?(?:l[oa]s?)?(?: (?:eso|esto))?(?: por favor)?|corr[ií]ge(?:me)?(?:l[oa]s?)?(?: (?:eso|esto))?(?: por favor)?",
		"(?:est[- ]ce que )?(?:tu peux|peux[- ]tu|pouvez[- ]vous|vous pouvez|pourrais[- ]tu|pourriez[- ]vous|on peut) (?:(?:le|la|les) |l['’])?(?:corriger|arranger|changer|r[eé]gler|am[eé]liorer)(?: (?:[cç]a|cela))?(?: s['’]il (?:te|vous) pla[iî]t)?|(?:corrige|arrange|change|r[eè]gle)[- ](?:[cç]a|cela|l[ea]s?)(?: s['’]il (?:te|vous) pla[iî]t)?",
		"(?:puoi|potresti|può|si può) (?:sistemar|corregger|cambiar|aggiustar|risolver|migliorar)(?:e|l[oaie])(?: (?:questo|ciò))?(?: per favore)?|(?:sistema|correggi|aggiusta)l[oaie](?: per favore)?",
		"(?:voc[eê] )?(?:pode|poderia|consegue) (?:corrigir|arrumar|consertar|ajustar|mudar|resolver|melhorar)(?:-?l[oa]s?)?(?: (?:isso|isto))?(?: por favor)?|(?:corrij[ae]|corrige|arrum[ae]|consert[ae]|ajust[ae]|resolv[ae]) (?:isso|isto)(?: por favor)?",
		"(?:क्या )?(?:आप )?(?:(?:इसे|इसको|उसे) )?(?:ठीक|सही) (?:कर(?:ो|ें|िए|िये|ना)?(?: (?:दो|दें|दीजिए|दीजिये|देना|सकते (?:हो|हैं)))?)",
	].join("|")})${ENDS}|[\\s,、，。;；:：.!！]*(?:${[
		"(?:ので|から|んで)?[、 ]*(?:これ|それ)?を?(?:直し|なおし|修正し|調整し|改善し|何とかし|なんとかし)て(?:ください|下さい|もらえ(?:る|ます)か?|くれ(?:る|ます)?か?|ほしい|欲しい)?",
		"(?:你)?(?:能不能|可不可以|能|可以|请|請|帮我|幫我|麻烦|麻煩)*(?:修[复復改]?|[改调調]|[调調]整|[处處]理)一?下?[吗嗎吧呢]?",
	].join("|")})${ENDS}`,
	"iu",
);
/** "Could you fix the title, it's too small?": of what, stands in front there. */
const FIX_THE = new RegExp(
	`^\\W*(?:${[
		"(?:(?:can|could|would|will) you )?(?:please )?(?:fix|correct|sort out|improve|adjust|do something about) (?<en>(?:the|my|our|this|that|these|those)(?: [^\\s,.;:!?]+){1,7}?)(?: please)?[\\s,.;:!?—–-]+(?:because |since |as )?(?:it|they)(?= (?:is|are|looks?|sounds?)|['’](?:s|re))",
		"(?:¿?(?:puedes|podr[ií]as) (?:arreglar|corregir|ajustar)|arr[eé]gla(?:me)?|corr[ií]ge(?:me)?) (?<es>(?:el|la|los|las|mis?|est[aeo]s?)(?: [^\\s,.;:!?]+){1,7}?)[\\s,.;:!?—–-]+(?:porque |que )?(?=(?:es|son|est[aá]n?|se) )",
		"(?:(?:tu peux|peux[- ]tu|pouvez[- ]vous|pourrais[- ]tu) (?:corriger|arranger|r[eé]gler)|corrige|arrange) (?<fr>(?:(?:le|la|les|mon|ma|mes|ce|cette|ces) |l['’])[^\\s,.;:!?]+(?: [^\\s,.;:!?]+){0,6}?)[\\s,.;:!?—–-]+(?:car |parce qu['’])?(?:ils?|elles?)(?= )",
		"(?:(?:puoi|potresti) (?:sistemare|correggere|aggiustare)|sistema|correggi|aggiusta) (?<it>(?:(?:il|lo|la|i|gli|le|questo|questa|mio|mia) |l['’])[^\\s,.;:!?]+(?: [^\\s,.;:!?]+){0,6}?)[\\s,.;:!?—–-]+(?:perché )?(?=(?:è|sono) )",
		"(?:(?:voc[eê] )?(?:pode|poderia) (?:corrigir|arrumar|consertar|ajustar)|corrij[ae]|arrum[ae]|consert[ae]) (?<pt>(?:o|a|os|as|meu|minha|est[ea])(?: [^\\s,.;:!?]+){1,7}?)[\\s,.;:!?—–-]+(?:porque |que )?(?=(?:é|são|est[aá]|estão) )",
	].join("|")})`,
	"iu",
);

/** The message with every "is too small" as "make it bigger", or null when it holds none. */
export function asAnOrder(request: string): string | null {
	const text = request.normalize("NFC");
	const fixed = text.replace(FIX_THE, (...all) => `${Object.values(all.at(-1) as Record<string, string | undefined>).find(Boolean) ?? ""} `).replace(/ (?=['’](?:s|re) )/u, "");
	for (const bare of [text.replace(FIX_IT, ""), fixed === text ? "" : fixed.replace(/[\s?？]+$/, "")]) {
		if (bare === text || !bare.trim()) continue;
		const order = complaintAsAnOrder(bare) ?? (captionsToLook(bare) ? bare : null);
		if (order) return order;
	}
	return complaintAsAnOrder(request);
}
function complaintAsAnOrder(request: string): string | null {
	// "Why is the title too small?" wants an answer.
	if (/[?？]\s*$/.test(request.trim()) || NOT_ON_IT.test(request)) return null;
	const again = endsAbruptly(request) ?? heardAgain(request) ?? lookAsAnOrder(request);
	if (again) return again[0].toUpperCase() + again.slice(1);
	for (const { said, opposites, order } of LANGUAGES) {
		let found = false;
		const text = request.normalize("NFC").replace(said, (all, ...rest) => {
			const { what: named, what2, little, how, how2 } = rest.at(-1) as Record<string, string | undefined>;
			const what = named ?? what2 ?? "";
			const wanted = opposites.find(([words]) => new RegExp(`^(?:${words})$`, "iu").test(how ?? how2 ?? ""))?.[1];
			// "El título no es muy grande", "标题不太大".
			if (!wanted || !what.trim() || /\b(?:not|never|no|non|n[aã]o|ne|pas)$|[不没沒]$|नहीं$/iu.test(what.trim())) return all;
			const [at, whole] = [Number(rest.at(-3)), String(rest.at(-2))];
			const settles = (order: string) => order.includes(plain(wanted)) || DELETES.test(order) || SETTLED_BY.some(([much, does]) => much.test(how ?? "") && does.test(order));
			const [before, after] = [whole.slice(0, at), whole.slice(at + all.length)].map(plain);
			// "Too long and too dark": half of it as an order would ask for more of the other half.
			if (AND_MORE.test(after) || (FOR_IT.test(after) && settles(after))) return all;
			found = true;
			if (ONLY_IT.test(what.trim()) && settles(before)) return THE_REASON;
			return order(what.trim().replace(/^\p{Lu}/u, (letter) => letter.toLowerCase()), wanted, Boolean(little));
		});
		if (found) {
			const orders = text.replace(REASON, "").trim();
			return orders[0].toUpperCase() + orders.slice(1);
		}
	}
	return null;
}
