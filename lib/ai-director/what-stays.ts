/**
 * "Remove the zoom but keep the fade", "don't touch the zoom, just mute the last clip", "mute the last clip without
 * touching the title": what stays is told beside the order, and changes nothing in it. A model in the browser took off
 * what was to stay, and told it as the order done (Qwen3 4B, 2026-12-31).
 *
 * Pure. director-runtime.ts goes on without it, and answers a message that says nothing else.
 */

import { ALL_OF_IT } from "./all-that-is-on-it";
import { byAClip, byThisClip } from "./clips-on";
import { closesGapsAlone } from "./closing-up";
import { FOR_IT } from "./complaints";
import { type KeptSound, keptSounds, LEFT_OUT, LEFT_OUT_ELSEWHERE, SOUNDS_THERE, voicesAsSound } from "./kept-sound";
import { saysATime } from "./part-of-time";
import { ordersAnEdit, QUOTED } from "./phrasing";
import { kindOf, readPlaces, saysEvery } from "./place-words";
import { louderOrQuieter } from "./present-values";
import { heardOnlyThen, onlyThatSound, soundTracksNamed, soundWanted } from "./sound-words";
import { DELETES, mayWantItGone } from "./stretch-of-time";
import { plain, saidWords } from "./translate-request";

/** What can be on a clip or a title without being a clip: things (taken-off.ts) and looks (edit-words.ts). */
const LATIN = [
	"transitions?|cross ?-?fades?|cross ?-?dissolves?|wipes?|fades?(?: ?-?(?:in|out))?|zooms?|pan|movement|motion|crop|tilt|rotation|mirror\\w*|animations?|shadows?|outlines?|borders?|box|background|underline|italics?|bold|blur|grain|vignette|brightness|contrast|saturation|colou?rs?|filters?|effects?|looks?|sharpness|speed|volume|music|sounds?|audio|songs?|soundtrack|voice ?-?overs?|narrations?",
	"transicion(?:es)?|fundidos?|movimientos?|recorte|rotacion|espejo|animacion(?:es)?|sombras?|contornos?|bordes?|fondo|subrayado|cursivas?|negritas?|desenfoque|grano|vineta|brillo|contraste|saturacion|color(?:es)?|filtros?|efectos?|velocidad|musica|sonido|cancion(?:es)?|banda sonora|narracion|voz en off",
	"fondus?|mouvements?|recadrage|inclinaison|miroir|ombres?|contours?|bordures?|fond|soulignement|italiques?|gras|flou|vignettage|luminosite|couleurs?|filtres?|effets?|vitesse|musique|son|chansons?|bande son|voix off",
	"transizion[ei]|dissolvenz[ae]|moviment[oi]|ritaglio|rotazione|specchio|animazion[ei]|ombr[ae]|contorn[oi]|bord[oi]|sfondo|sottolineatura|corsivo|grassetto|sfocatura|grana|vignettatura|luminosita|contrasto|saturazione|color[ei]|filtr[oi]|effett[oi]|velocita|suono|canzon[ei]|colonna sonora|narrazione|voce fuori campo",
	"transic(?:ao|oes)|movimentos?|rotacao|espelh\\w+|animac(?:ao|oes)|fundo|sublinhado|italico|negrito|desfoque|granulado|vinheta|saturacao|cor(?:es)?|efeitos?|velocidade|som|canc(?:ao|oes)|trilha(?: sonora)?|narracao|voz em off",
].join("|");
const HINDI = "ट्रांजिशन|ट्रांसिशन|फेड|जूम|मूवमेंट|क्रॉप|एनिमेशन|छाया|शैडो|आउटलाइन|बॉर्डर|बॉक्स|बैकग्राउंड|ब्लर|फिल्टर|इफेक्ट|रंग|स्पीड|संगीत|म्यूजिक|गान[ाे]|वॉ[इय]स ?ओवर|ऑडियो|साउंड|आवाज";
const KANA = "トランジション|切り替え(?:効果)?|フェード(?:イン|アウト)?|ズーム|動き|クロップ|回転|ミラー|反転|アニメーション|影|縁取り|枠|背景|下線|斜体|太字|ぼかし|フィルター?|エフェクト|効果|色|明るさ|コントラスト|速度|音楽|音声|音量?|BGM|bgm|曲|ナレーション";
const HAN = "转场|轉場|过渡|過渡|淡入淡出|缩放|縮放|裁剪|旋转|旋轉|镜像|鏡像|动画|動畫|阴影|陰影|描边|描邊|边框|邊框|背景|底色|下划线|下劃線|斜体|斜體|粗体|粗體|模糊|滤镜|濾鏡|特效|效果|颜色|顏色|亮度|对比度|對比度|速度|背景音[乐樂]|音[乐樂频頻]|配[乐樂]|歌曲?|旁白|配音|声音|聲音|原[声聲]";

const LETTER = "[\\p{L}\\p{M}\\p{N}]";
const W = `${LETTER}+`;
const ARTICLE = "(?:(?:the|its|their|my|any|all|both|those|these|that|this|el|la|los|las|su|sus|mi|mis|le|les|son|sa|ses|il|lo|i|gli|suo|sua|o|a|os|as|seu) |l )";
/** The clip or the title: "the last clip", "clip 2", "the title". */
const NOUN = `(?:${W} ){0,2}?(?:clips?|clipes?|shots?|scenes?|photos?|pictures?|videos?|titles?|texts?|headings?|headlines?|captions?|subtitles?|tomas?|escenas?|fotos?|titulos?|textos?|subtitulos?|plans?|images?|titres?|textes?|sous titres|scen[ae]|immagin[ei]|titol[oi]|test[oi]|sottotitoli|cenas?|legendas?)(?: \\d+| (?:primer[oa]?|segund[oa]|ultim[oa]|premiere?|deuxieme|derniere?|prim[oa]|second[oa]|primeir[oa]))?`;
const ONE = `${ARTICLE}*${NOUN}`;
/** "The first one", "el último": of what, says the order. */
const BARE = `(?:the )?(?:first|second|third|fourth|fifth|last|middle)(?: (?:two|three|four|\\d+))? ones?|the (?:first|second|third|fourth|fifth|last|middle)(?: (?:two|three|four|\\d+))?|${ARTICLE}*(?:primer[oa]s?|segund[oa]s?|tercer[oa]|ultim[oaie]s?|premiere?s?|derniere?s?|deuxieme|troisieme|second[oa]|prim[oaie]|terz[oa]|primeir[oa]s?|terceir[oa])`;
const BARE_ELSEWHERE = ["(?:पहल[ाीे]|दूसर[ाीे]|तीसर[ाीे]|आखिरी|अंतिम)(?: वाल[ाीे])?", "(?:最初|最後|[一二三四五\\d]+(?:つ目|番目))の", "(?:第[一二三四五\\d]+|最[后後]一)[个個段]"];
const ON = "(?:on|of|from|in|for|between|behind|around|de|del|en|al|du|des|sur|derriere|di|dell|dello|della|dei|delle|su|sul|sull|sulla|nel|nell|nella|dietro|do|da|dos|das|no|na|nos|nas|atras d[oa])";

/** A pattern for one place in the text. One of all that is below, put together, took a browser four seconds to build, and the page stood still (2026-12-31). */
const here = (pattern: string) => new RegExp(pattern, "uy");
/** Where it ends if it begins `at` this place: one end, or none. */
function endAt(pattern: RegExp, words: string, at: number): number[] {
	pattern.lastIndex = at;
	const found = pattern.exec(words);
	return found ? [at + found[0].length] : [];
}
const ARTICLES = here(`${ARTICLE}*`);
const A_WORD = here(`(?!(?:not|no|only|less|more|other) )${W} `);
const NAME = here(`(?:${LATIN})(?!${LETTER})`);
const ITS_ONE = here(` ${ON} (?:${ONE}|it|them|there)(?!${LETTER})| there(?!${LETTER})`);
const AND_THE = here(" (?:and|or|nor|y|o|ni|et|ou|e|ed|ne|nem) ");
const A_CLIP = here(`${ONE}(?!${LETTER})`);
const THE_CLIP = here(`${ARTICLE}+${NOUN}(?!${LETTER})`);
const A_BARE_ONE = here(`(?:${BARE})(?!${LETTER})`);

/** Where "the zoom", "the original sound" or "the fade in the last clip" may end, the longest first. `led`: with an article. */
function endsOfOne(words: string, at: number, led = false): number[] {
	const [from] = endAt(ARTICLES, words, at);
	if (led && from === at) return [];
	const [end] = [...endAt(A_WORD, words, from), from].flatMap((start) => endAt(NAME, words, start));
	if (end === undefined) return [];
	// "The fade IN the last clip".
	const ends = [end, ...(/[ -]in$/.test(words.slice(at, end)) ? [end - 3] : [])];
	return [...ends.flatMap((one) => endAt(ITS_ONE, words, one)), end];
}
/** The same with "and the voiceover" behind it: the second has its own article, or stands bare. */
function endsOfThing(words: string, at: number, led = false): number[] {
	const ends = endsOfOne(words, at, led);
	const both = ends.flatMap((end) => endAt(AND_THE, words, end)).flatMap((next) => [...endsOfOne(words, next, true), ...endAt(NAME, words, next)]);
	return [...both, ...ends].sort((a, b) => b - a);
}

/** "Deja la música más baja", "deixe a música mais alta" is "more" there, and no "but": it was read as "leave the music" (2026-12-31). */
const MORE = `(?! (?:${W}(?: (?:por favor|please))? *(?:$|[,.;:!])|(?:alt|baj|baix|fuert|fort|debil|frac|suav|rapid|lent|despac|devagar|clar|oscur|escur|grand|pequen|cort|curt|larg|long|viv|tard|temprano|cedo|tiempo|tempo|volum|arriba|abajo|acima|abaixo|cerca|perto|a (?:la )?(?:izquierda|derecha|esquerda|direita))\\p{L}*(?!${LETTER})))`;
const JOINS = `and|but|so|then|instead|y|pero|et|(?:mais|mas)${MORE}|puis|e|ed|ma|poi|और|लेकिन|मगर|पर|でも|ただ|けど|但是?|不过|不過|只是`;
const BEHIND = `(?= *(?:$|[,.;:!。、，；！।—–]|(?:${JOINS}|just|only|solo|solamente|juste|seulement|soltanto|apenas|so)(?!${LETTER})))`;
type Kind = "thing" | "clip" | "either" | "sound";
/** What says that it stays: in front of it, what it is, and what stands behind it. */
const said = (before: string, kind: Kind, behind = "") => ({ before: here(before), kind, behind: here(`${behind}${BEHIND}`) });
const AS_IT_IS = "as (?:it|they) (?:is|are)|as is|the way (?:it|they) (?:is|are)";
/** "Leave its audio PLAYING", "let the music PLAY ON". */
const GOES_ON = "(?:keep )?(?:play|go|run)(?:ing)?(?: (?:on|along))?|continu(?:e|ing)(?: (?:to play|playing))?";
const STAYS = [
	// "Don't touch the zoom", "don't take the zoom off", "keep the zoom", "never mind the zoom", "the zoom can stay".
	said("(?:don t|do not|dont|never) (?:you )?(?:touch|change|remove|delete|lose|drop|alter|edit|modify|move|affect|mess (?:with|up)|get rid of|turn off|take (?:off|away|out)) ", "either", "(?: (?:though|either|at all|yet))?"),
	said("(?:don t|do not|dont) (?:take|turn|switch) ", "thing", " (?:off|away|out)"),
	said("(?:just )?(?:keep|leave) ", "thing", `(?: (?:alone|be|stay|${AS_IT_IS}|there|on|in|like (?:that|this)|unchanged|untouched|intact|${GOES_ON}))?`),
	// Not "Let the title fade in".
	said("(?:just )?let ", "thing", ` (?:alone|be|stay|${AS_IT_IS}|there|on|in|like (?:that|this)|${GOES_ON})`),
	said("(?:(?:just )?(?:make|be) sure|ensure)(?: that)? ", "thing", " (?:stays|remains|keeps (?:playing|going)|(?:plays|goes|runs) on|continues)(?: (?:playing|as (?:it|they) (?:is|are)|there))?"),
	said("", "thing", " (?:should|must|can|has to|needs? to) (?:keep (?:playing|going)|(?:play|go|run) on|continue)(?: playing)?"),
	said("(?:just )?(?:leave|keep) ", "clip", ` (?:alone|be|${AS_IT_IS}|unchanged|untouched|the same|in (?:full )?colou?r)`),
	said("(?:never ?mind|forget|ignore)(?: about)? ", "thing"),
	said("", "thing", ` (?:(?:(?:can|should|must|may|has to|have to|needs? to) )?(?:stay|remain)s?|(?:is|are|looks?) (?:ok|okay|fine|good|great|perfect|right|nice))(?: (?:${AS_IT_IS}|there|on|like that|now))?`),
	said("no (?:me |nos )?(?:toques|cambies|quites|borres|elimines|muevas|alteres|modifiques|pierdas|saques|edites|toque|cambie|quite|borre|elimine) ", "either"),
	said("(?:deja|deje|dejen|mante\\w+|conserv[ae]|guarda) ", "thing", "(?: (?:como est(?:a|an)|asi|en paz|igual))?"),
	said("(?:deja|deje|mante\\w+) ", "clip", " (?:como est(?:a|an)|asi|en paz|igual|(?:en|a) color(?:es)?)"),
	said("(?:(?:deja|deje|dejen|haz)(?: que)?|que) ", "thing", " (?:sig(?:a|ue)|continue|suene|sonando|corriendo)(?: (?:sonando|igual))?"),
	said("olvida(?:te)?(?: (?:de|del))? ", "thing"),
	said("", "thing", " (?:esta|estan) bien(?: (?:asi|como est(?:a|an)))?"),
	said("ne (?:touche|change|modifie|supprime|enleve|retire|bouge|perds|efface)[rz]? (?:pas|rien)(?: (?:a|au|aux))? ", "either"),
	said("(?:laisse|garde|conserve)z? ", "thing", "(?: (?:tel(?:le)?s? quel(?:le)?s?|comme (?:ca|il est|elle est|ils sont|elles sont)|tranquilles?))?"),
	said("(?:laisse|garde)z? ", "clip", " (?:tel(?:le)?s? quel(?:le)?s?|comme (?:ca|il est|elle est|ils sont|elles sont)|tranquilles?|en couleurs?)"),
	said("(?:laissez?(?: (?:jouer|tourner|continuer))?|que) ", "thing", "(?: (?:continuer?|jouer?|tourner?)(?: a jouer)?)?"),
	said("oubliez? ", "thing"),
	said("", "thing", " (?:est|sont) (?:bien|parfaite?s?)(?: comme (?:ca|il est|elle est))?"),
	said("non (?:toccare|cambiare|togliere|rimuovere|eliminare|modificare|spostare|cancellare|perdere|alterare) ", "either"),
	said("(?:lascia(?:re|te)?|tieni|mantieni|conserva)(?: stare)? ", "thing", "(?: (?:com e|come sono|cosi|stare|in pace))?"),
	said("(?:(?:lascia|fai)(?:re)? (?:suonare|andare|continuare|che)|che) ", "thing", "(?: (?:continu[ai]|suon[ai]|vada avanti)(?: a suonare)?)?"),
	said("lascia(?:re)? stare ", "clip"),
	said("(?:lascia(?:re)?|tieni|mantieni) ", "clip", " (?:com e|come sono|cosi|stare|in pace|a colori)"),
	said("dimentica ", "thing"),
	said("", "thing", " (?:va|vanno) bene(?: cosi)?"),
	said("nao (?:toque|mexa|mude|tire|remova|apague|altere|modifique|mova|perca|exclua|retire)(?: (?:em|n[oa]s?))? ", "either"),
	said("(?:deix(?:e|a)|mantenha|mantem|conserve) ", "thing", "(?: (?:como est(?:a|ao)|assim|em paz|igual))?"),
	said("(?:deix(?:e|a)|mantenha|mantem) ", "clip", " (?:como est(?:a|ao)|assim|em paz|igual|(?:em|a) cor(?:es)?|colorido)"),
	said("(?:deix(?:e|a)(?: que)?|que) ", "thing", " (?:toc(?:ar|ando|ue)|continu(?:ar|e|ando)|rol(?:ar|ando|e))(?: tocando)?"),
	said("esque(?:ca|ce)(?: d?[oa]s?)? ", "thing"),
	said("", "thing", " esta(?:o)? (?:bom|boa|bons|boas|otim[oa]s?|bem)(?: assim)?"),
];
const PLEASE = here("(?:please |por favor |per favore |s il te plait )?");
/** Behind an order: "mute it WITHOUT TOUCHING THE ZOOM", "mute everything EXCEPT THE MUSIC". */
const LEAVES_OUT = [
	{
		before: [
			"(?<=\\S )(?:without (?:touching|changing|removing|deleting|losing|altering|affecting|moving|modifying|messing (?:with|up)|getting rid of)",
			"sin (?:tocar|cambiar|quitar|perder|borrar|alterar|modificar|mover|eliminar)",
			"sans (?:toucher|changer|modifier|supprimer|enlever|perdre|retirer|effacer|bouger)(?: (?:a|au|aux))?",
			"senza (?:toccare|cambiare|togliere|rimuovere|modificare|perdere|eliminare|spostare)",
			"sem (?:tocar|mexer|mudar|tirar|remover|alterar|perder|apagar)(?: (?:em|n[oa]s?))?) ",
		].join("|"),
		kind: "either",
	},
	{ before: `(?<=^|[\\s,;，、])(?:${LEFT_OUT}) `, kind: "sound" },
	// "Make the video black and white but not the last clip": a model gave it to the first clip alone (Qwen 3.5 4B, 2026-12-31).
	{ before: "(?<=[\\s,;])(?:but not|pero no|mais pas|ma non|mas nao)(?: (?:in|on|for|to|of|en|a|al|del?|dans|sur|au|du|pour|su|nel(?:la|l)?|sull?a?|em|n[oa]))? ", kind: "clip" },
].map(({ before, kind }) => ({ before: new RegExp(before, "gu"), kind: kind as Kind }));
const ANY_SOUND = here(`${SOUNDS_THERE}(?!${LETTER})`);
const IS_BEHIND = here(BEHIND);

const [CLIP_HINDI, CLIP_KANA, CLIP_HAN] = ["(?:\\S+ ){1,3}(?:क्लिप|शॉट|सीन|शीर्षक|टाइटल|टेक्स्ट)(?: \\d+)?", "[^、。,.]{0,10}?(?:クリップ|シーン|ショット|タイトル|テキスト|文字)\\d*", "[^，。,.]{0,10}?(?:片段|镜头|鏡頭|场景|場景|标题|標題|文字)\\d*"];
const [ONE_HINDI, ONE_KANA, ONE_HAN] = [CLIP_HINDI, CLIP_KANA, CLIP_HAN].map((clip, i) => `(?:${clip}|${BARE_ELSEWHERE[i]})`);
const WHERE = `(?:${CLIP_HINDI} (?:का|की|के|पर|से|में) )?`;
const WHERE_KANA = `(?:${CLIP_KANA}の)?`;
const WHERE_HAN = `(?:${CLIP_HAN}的)?`;
const BEGINS = `(?<=^|[,.;!。、，；！।—–] ?|(?<!${LETTER})(?:${JOINS}) )`;
const STARTS = new RegExp(`${BEGINS}(?=\\S)`, "gu");
const OTHER_SCRIPTS = /[\u0900-\u097f\u3040-\u30ff\u3400-\u9fff]/u;
const STAYS_ELSEWHERE = [
	`${WHERE}(?:${HINDI})(?: (?:को|का|की|के))? (?:(?:मत|न|ना) (?:हटा|बदल|छु|छेड|मिटा|निकाल)\\S*|(?:वैसा ही |वैसे ही |वैसी ही )?(?:रहने (?:दो|दें|दीजिए|देना)|रखो|रखें|रखना|(?:चल|बज)(?:ने|त[ाे] रहने) (?:दो|दें|दीजिए)|(?:चल|बज)त[ाे] रहे)|ठीक (?:है|हैं))`,
	`(?:でも|ただし?|けど|だけど|しかし)?、?${WHERE_KANA}(?:${KANA})(?:[はをに]|には|も)?(?:(?:消さ|外さ|はずさ|変え|触ら|さわら|いじら|削除し|取ら|なくさ|動かさ)ない(?:で(?:ください|下さい|ね|くれ)?|ように)?|そのまま(?:に(?:して(?:おいて)?(?:ください)?|しといて)?|で(?:いい(?:です)?|お願いします?|OK)?)?|残し(?:て(?:おいて)?(?:ください)?|といて)|(?:維持|キープ)(?:して)?|(?:その|この)?まま流して|(?:流し|鳴らし|再生し)(?:続けて|つづけて|たまま(?:に(?:して)?|で)?|ておいて)(?:ください)?|続けて(?:ください)?)`,
	`(?:但是?|不过|不過|可是|只是|然后|然後|[并並]且?)?(?:(?:请|請)?(?:不要|别|別|勿|不用|不必|请勿|請勿|请不要|請不要)(?:去)?(?:动|動|碰|改变|改變|改|去掉|去除|删除|刪除|删掉|刪掉|删|移除|取消|关掉|關掉)${WHERE_HAN}(?:${HAN})|(?:保留|保持|留着|留著|留住)(?:住)?${WHERE_HAN}(?:${HAN})(?:不变|不變|原样|原樣)?|(?:让|讓)?${WHERE_HAN}(?:${HAN})(?:先)?(?:(?:不要|别|別)(?:动|動|改|碰)|(?:保持)?(?:不变|不變|原样|原樣)|保留|就这样|就這樣|不用[动動改]|(?:继续|繼續|接着|接著)(?:播放|放|响|響)?(?:下去)?))`,
	// The clip itself: "最後のクリップはそのままで".
	`(?<=(?:लेकिन|मगर|पर) )${ONE_HINDI}(?: (?:को|में|पर|के लिए))? (?:नहीं|मत)|${ONE_HINDI}(?: को)? (?:(?:मत|न|ना) (?:छु|छेड|बदल)\\S*|(?:वैस[ाेी] ही|जैस[ाेी] (?:है|हैं)(?: वैस[ाेी] ही)?) (?:रहने|छोड) (?:दो|दें|दीजिए|देना))`,
	`(?:でも|ただし?|けど|だけど|しかし)?、?${ONE_KANA}は(?:しないで|やめて|なしで?|除いて|別(?:で|に)?)(?:ください)?|(?:でも|ただし?|けど|だけど|しかし)?、?${ONE_KANA}(?:には|[はをに]|も)?(?:(?:変え|触ら|さわら|いじら)ない(?:で(?:ください|下さい|ね|くれ)?|ように)?|そのまま(?:に(?:して(?:おいて)?(?:ください)?|しといて)?|で(?:いい(?:です)?|お願いします?|OK)?)?|カラーのまま(?:で|に(?:して)?)?)`,
	`(?:但是?|不过|不過|可是|只是)${ONE_HAN}(?:不要|别|別|除外|不用|不算)|(?:但是?|不过|不過|可是|只是|然后|然後|[并並]且?)?(?:(?:请|請)?(?:不要|别|別|勿|不用|不必|请勿|請勿|请不要|請不要)(?:去)?(?:动|動|碰|改变|改變|改)${ONE_HAN}|(?:让|讓|把)?${ONE_HAN}(?:先)?(?:(?:不要|别|別)(?:动|動|改|碰)|(?:保持)?(?:不变|不變|原样|原樣|彩色)|就这样|就這樣|不用[动動改]))`,
].map((one, i) => new RegExp(`${BEGINS}(?:${one})${BEHIND}${LEFT_OUT_ELSEWHERE[i] ? `|${LEFT_OUT_ELSEWHERE[i]}` : ""}`, "gu"));

/** "Delete all the clips but KEEP THE FIRST ONE": of a clip that is not to be deleted "keep" says enough. */
const KEEPS = here("(?:just )?(?:keep|leave|save|spare|dej[ae]|mante\\w+|conserv[ae]|guarda|salva|(?:laisse|garde|conserve)z?|lascia(?:re)?|tieni|mantieni|deix[ea]|mantenha|mantem|guarde|salve) ");
const KEEPS_ELSEWHERE = [
	`${ONE_HINDI}(?: को)? (?:रख(?:ो|ें|ना|िए)|रहने (?:दो|दें|देना)|छोड (?:दो|दें|देना)|बचा(?:ओ|एं| लो| लेना))`,
	`(?:でも|ただし?|けど|だけど|しかし)?、?${ONE_KANA}(?:だけ)?[はをも]?残し(?:て(?:おいて)?(?:ください)?|といて)`,
	`(?:但是?|不过|不過|可是|只是|然后|然後|[并並]且?)?(?:(?:请|請)?(?:保留|留下|留着|留著|留住|留)${ONE_HAN}|${ONE_HAN}(?:要)?(?:保留|留下|留着|留著|留住))`,
].map((one) => new RegExp(`${BEGINS}(?:${one})${BEHIND}`, "gu"));
/** "Cut the last clip in half and keep the first one": the first half. */
const IN_PARTS = /(?<![\p{L}\p{N}])(?:hal(?:f|ves)|two|parts?|pieces?|portions?|bits?|sections?|mitad(?:es)?|dos|partes?|trozos?|pedazos?|deux|moities?|parties?|morceaux?|bouts?|meta|due|parti|pezz[oi]|meio|dois|duas|metades?|pedacos?)(?![\p{L}\p{N}])|आध|हिस्स|भाग|टुकड|半|部分|パート|[2二]つ|[两兩]/u;
/** What is deleted there is a clip, a title or everything: no thing on it, and no stretch of time. */
const deletesClips = (words: string): boolean => DELETES.test(words) && !NAMED_THING.test(words) && !saysATime(words);

const endsOf: Readonly<Record<Kind, (words: string, at: number) => number[]>> = {
	thing: (words, at) => endsOfThing(words, at),
	clip: (words, at) => [...endAt(A_CLIP, words, at), ...endAt(A_BARE_ONE, words, at)],
	either: (words, at) => [...endsOfThing(words, at), ...endAt(A_CLIP, words, at), ...endAt(A_BARE_ONE, words, at)],
	sound: (words, at) => endAt(ANY_SOUND, words, at),
};

/** The parts of `words` that say that something stays, from the first to the last. */
function saidToStay(words: string): Array<{ start: number; end: number }> {
	const all: Array<{ start: number; end: number }> = [];
	const add = (start: number, ends: readonly number[], behind: RegExp) => {
		const [end] = ends.flatMap((one) => endAt(behind, words, one));
		if (end !== undefined) all.push({ start, end });
	};
	for (const { index: start } of words.matchAll(STARTS)) {
		const [first] = endAt(PLEASE, words, start);
		for (const { before, kind, behind } of STAYS) for (const from of endAt(before, words, first)) add(start, endsOf[kind](words, from), behind);
	}
	for (const { before, kind } of LEAVES_OUT) for (const { index, 0: found } of words.matchAll(before)) add(index, endsOf[kind](words, index + found.length), IS_BEHIND);
	if (OTHER_SCRIPTS.test(words)) for (const pattern of STAYS_ELSEWHERE) for (const { index, 0: found } of words.matchAll(pattern)) if (found) all.push({ start: index, end: index + found.length });
	if (!all.length && DELETES.test(words)) {
		for (const { index: start } of words.matchAll(STARTS)) for (const from of endAt(KEEPS, words, endAt(PLEASE, words, start)[0])) add(start, endsOf.clip(words, from), IS_BEHIND);
		if (OTHER_SCRIPTS.test(words)) for (const pattern of KEEPS_ELSEWHERE) for (const { index, 0: found } of words.matchAll(pattern)) if (found) all.push({ start: index, end: index + found.length });
		return all.filter(({ start, end }) => {
			const others = `${words.slice(0, start)} ${words.slice(end)}`;
			return deletesClips(others) && (A_CLIP_OR_TITLE.test(words.slice(start, end)) || !IN_PARTS.test(others));
		}).slice(0, 1);
	}
	let last = 0;
	return all.sort((a, b) => a.start - b.start).filter(({ start, end }) => {
		const isNew = start >= last;
		if (isNew) last = end;
		return isNew;
	});
}

const EDGE = "[\\s,.;:!。、，；！।—–-]";
/** Then the clause says which ones the order is for: "Don't touch the last clip, mute the others". */
const FOR_THE_OTHERS = /(?<![\p{L}\p{M}\p{N}])(?:others?|rest|remaining|else|only|otr[oa]s?|demas|resto|autres?|reste|altr[eoia]|outr[oa]s?|restantes?|बाकी|दूसर\S*)(?![\p{L}\p{M}\p{N}])|他|ほか|残り|以外|其他|其它|其余|其餘|别的|別的/u;

/** `plain`, letter by letter, with the place of each in the text: a Hindi dot is no letter of its own there. */
function withPlaces(text: string): { words: string; at: number[] } {
	let words = "";
	const at: number[] = [];
	for (let i = 0; i < text.length; ) {
		const letter = /^(?:[\s\S](?:\p{M}*))/u.exec(text.slice(i))?.[0] ?? text[i];
		const plainly = /['’]/.test(letter) ? " " : plain(letter);
		for (const one of plainly) {
			words += one;
			for (let n = 0; n < one.length; n += 1) at.push(i);
		}
		i += letter.length;
	}
	at.push(text.length);
	return { words, at };
}

/** "Mute the first clip and delete the last one". */
const ORDERS = /[,.;!?。、，；！？]|(?<![\p{L}\p{M}\p{N}])(?:and|then|but|y|luego|pero|et|puis|mais|e|poi|ma|depois|mas|और|फिर|लेकिन)(?![\p{L}\p{M}\p{N}])|(?<=[てで])、?/iu;

/** 'Add a title that says Wait, keep the music on', "write: leave the title alone": the words of a title. */
const WRITES = /:|(?<![\p{L}\p{N}])(?:says?|saying|reads?|reading|called|titled|write|that diga|que (?:diga|dice|diz)|qui dit|che dic[ae]|escribe|ecris|scrivi|escreva)(?![\p{L}\p{N}])|लिख|書いて|という|写|寫/u;

/**
 * The parts of a message that say only that something stays, and what is left of it. `beside`: the order that the first
 * of them stands behind, or all of what is left. `behind`: whether one stands in front of it. Null: it says no such thing.
 */
export function whatStays(request: string): { rest: string; stays: string[]; beside: string; behind: boolean } | null {
	const text = request.normalize("NFC");
	// "Keep the music only on the last clip": it goes quiet in the rest.
	const there = byAClip(text) ?? byThisClip(text);
	if (there && heardOnlyThen(there.rest)) return null;
	const { words: all, at } = withPlaces(text);
	const words = all.replace(QUOTED, (quoted) => "\uE000".repeat(quoted.length));
	const found = saidToStay(words).filter(({ start }) => !WRITES.test(words.slice(0, start)));
	if (!found.length) return null;
	const joined = `(?:(?<![\\p{L}\\p{M}\\p{N}])(?:${JOINS})(?![\\p{L}\\p{M}\\p{N}]))`;
	const [joins, ends] = [new RegExp(`^${EDGE}*(?:[,.;!。、，；！]|${joined})`, "iu"), new RegExp(`(?:${EDGE}|${joined})+$`, "iu")];
	let rest = "";
	let from = 0;
	// "Mute the video BUT keep the music AND delete the last clip".
	const add = (part: string) => {
		rest = (joins.test(part) ? rest.replace(ends, "") : rest) + part;
	};
	for (const { start, end } of found) {
		add(text.slice(from, at[start]));
		from = at[end];
	}
	add(text.slice(from));
	rest = rest
		.replace(new RegExp(`(?:${EDGE}+${joined}?|${EDGE}*${joined})(?=${EDGE}*$)`, "iu"), "")
		.replace(new RegExp(`^(?:${EDGE}|${joined})+`, "iu"), "")
		.trim();
	// "Delete the second clip and close the gap but keep its sound".
	const before = text.slice(0, at[found[0].start]).split(ORDERS).filter((part) => /[\p{L}\p{N}]/u.test(part) && !closesGapsAlone(part));
	return { rest: /[\p{L}\p{N}]/u.test(rest) ? rest : "", stays: found.map(({ start, end }) => words.slice(start, end).trim()), beside: before.at(-1) ?? rest, behind: before.length > 0 };
}

const A_CLIP_OR_TITLE = new RegExp(`(?<![\\p{L}\\p{N}])${ONE}(?![\\p{L}\\p{N}])|क्लिप|शॉट|सीन|शीर्षक|टाइटल|टेक्स्ट|クリップ|シーン|ショット|タイトル|テキスト|片段|镜头|鏡頭|场景|場景|标题|標題`, "u");
/** "Of the title", or "the title" behind a verb: "do título" holds its article. */
const ITS_PLACE = [new RegExp(`(?<![\\p{L}\\p{N}])(${ON} )(${ONE})$`, "u"), new RegExp(`(?<![\\p{L}\\p{N}])()(${ARTICLE}+${NOUN})$`, "u")];
const A_TITLE = /(?:titles?|texts?|headings?|headlines?|titulos?|textos?|titres?|textes?|titol[oi]|test[oi])$/;
/** Never on letters: "Remove the zoom and leave the shadow on the title". */
const ON_FOOTAGE = /(?<![\p{L}\p{N}])(?:transitions?|cross ?-?fades?|dissolves?|wipes?|zoom|pan|crop|filters?|blur|grain|vignette|transicion(?:es)?|recorte|filtros?|desenfoque|recadrage|filtres?|flou|transizion[ei]|dissolvenz[ae]|ritaglio|filtr[oi]|sfocatura|transic(?:ao|oes)|desfoque)(?![\p{L}\p{N}])/u;
/** "The shadow of the title", "the music". */
function namedIn(clause: string): string | undefined {
	for (const { index } of clause.matchAll(/(?<![\p{L}\p{N}])(?=[\p{L}\p{N}])/gu)) {
		const [end] = [...endsOfThing(clause, index, true), ...endAt(THE_CLIP, clause, index)];
		if (end !== undefined) return clause.slice(index, end);
	}
}
const NAMED_THING = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LATIN})(?![\\p{L}\\p{N}])|${HINDI}|${KANA}|${HAN}`, "u");
const IT = /(?<![\p{L}\p{N}])(?:it|them)(?![\p{L}\p{N}])/iu;
const JUST = /^(?:(?:just|only|simply|solo|solamente|simplemente|juste|seulement|simplement|soltanto|semplicemente|so|apenas|somente|बस|सिर्फ|केवल|ただ|只要|只|就)(?![\p{L}\p{M}\p{N}])\s*)+/u;

/** What an order for all that is on a clip, or for how all of the video looks, would take with it. */
const ALL_LOOKS = /(?<![\p{L}\p{N}])(?:effects?|looks?|filters?|efectos?|filtros?|effets?|filtres?|effett[oi]|filtr[oi]|efeitos?)(?![\p{L}\p{N}])|इफेक्ट|फिल्टर|エフェクト|効果|フィルタ|特效|效果|[滤濾][镜鏡]/u;
const A_LOOK = /(?<![\p{L}\p{N}])(?:blur|grain|vignette|brightness|contrast|saturation|colou?rs?|sharpness|desenfoque|grano|vineta|brillo|contraste|saturacion|color(?:es)?|flou|vignettage|luminosite|couleurs?|sfocatura|grana|vignettatura|luminosita|contrasto|saturazione|colori?|desfoque|granulado|vinheta|cor(?:es)?)(?![\p{L}\p{N}])|ब्लर|रंग|ぼかし|色|明るさ|コントラスト|模糊|[颜顏]色|亮度|[对對]比度/u;
const SOUNDS = /(?<![\p{L}\p{N}])(?:sounds?|audio|sonido|son|suono|som)(?![\p{L}\p{N}])|आवाज|音|[声聲]/u;
const PLAYS = /(?<![\p{L}\p{N}])(?:speed|slow|fast(?:er)?|velocidad|aceler\w*|ralentiz\w*|vitesse|acceler\w*|ralenti\w*|velocita|rallent\w*|velocidade|desaceler\w*)(?![\p{L}\p{N}])|स्पीड|तेज|धीम|速|遅|慢|快/u;
const COLOURS = /(?<![\p{L}\p{N}])(?:colou?rs?|color(?:es)?|couleurs?|colori?|cor(?:es)?)(?![\p{L}\p{N}])|रंग|色/u;

/** "The music is fine", which may be no more than politeness before what is wrong with it. */
const IS = here(" (?:is|are|looks?|esta|estan|est|sont|va|vanno|estao?)(?!\\p{L})");
const isFine = (clause: string): boolean => /ठीक/.test(clause) || endsOfThing(clause, 0).some((end) => endAt(IS, clause, end).length > 0);

/** The order without what is only to stay, and the sounds that no step of it may touch. */
export interface TheOrder {
	order: string;
	keeps: KeptSound[];
	/** The halves that say a clip or a title stays as it is, for `leftAlone` (clip-places.ts). */
	spares: string[];
}
const A_BARE_ONE_OF = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${BARE})(?![\\p{L}\\p{M}\\p{N}])|${BARE_ELSEWHERE[0]}(?![\\p{L}\\p{M}])|${BARE_ELSEWHERE[1]}(?=[はをにも])|${BARE_ELSEWHERE[2]}`, "u");
/** "Blur the clips but leave the first one alone": the first clip. */
function withItsNoun(clause: string, order: string): string {
	const kinds = (order.match(/[\p{L}\p{M}]+/gu) ?? []).flatMap((word) => kindOf(word) ?? []);
	const noun = kinds.length && kinds.every((kind) => kind === "title") ? "title" : "clip";
	return A_CLIP_OR_TITLE.test(clause) ? clause : clause.replace(A_BARE_ONE_OF, (one) => (/[ぁ-ん]$/.test(one) ? `${one}${noun === "title" ? "タイトル" : "クリップ"}` : /[个個段]$/.test(one) ? `${one}${noun === "title" ? "标题" : "片段"}` : `${one.replace(/ ones?$/, "")} ${noun}${/s$/.test(one) ? "s" : ""}`));
}
/** "Add a fade but not on the first clip". */
const NOT_ON = /^(?:but not|pero no|mais pas|ma non|mas nao) |(?:नहीं|しないで|やめて|なしで?|除いて|不要|别|別|除外|不用|不算)$/u;
const THE_VIDEO_ELSEWHERE = /वीडियो|動画|ビデオ|映像|[视視][频頻]|影片/u;
/**
 * "Make the video black and white but leave the last clip as it is": the last one was black and white too (2026-12-31).
 * The same where only that stays which the order changes: "mute all the clips but keep the sound of the last one". Not
 * "don't delete the last clip, just mute it".
 */
function sparedIn(stays: readonly string[], words: string, named: boolean): string[] {
	if (!named) return stays.filter((clause) => NOT_ON.test(clause) && A_CLIP_OR_TITLE.test(clause));
	const takesOff = DELETES.test(words) || ALL_LOOKS.test(words) || ALL_OF_IT.test(saidWords(words));
	return stays.filter((clause) => {
		if (!A_CLIP_OR_TITLE.test(clause)) return false;
		if (!NAMED_THING.test(clause)) return true;
		if (!readPlaces(clause).named.length) return false;
		return (SOUNDS.test(clause) && soundWanted(words) !== undefined) || (PLAYS.test(clause) && PLAYS.test(words)) || (COLOURS.test(clause) && !takesOff && soundWanted(words) === undefined && !PLAYS.test(words));
	});
}
/** "Make the zoom slower, but don't stop it": what is changed is not to go, and an order that takes nothing away says so already. */
const NOT_TO_GO = new RegExp(
	`^[\\s,;.、，。]*(?:(?:but|and|just|only|please|pero|y|mais|et|ma|e|mas) )*(?:${[
		"(?:don t|do not|dont|never) (?:stop|remove|delete|lose|kill|drop|cut|end) (?:it|them)(?: (?:off|out|completely|entirely|altogether))?",
		"(?:don t|do not|dont|never) (?:take|turn|switch|cut) (?:it|them) (?:off|out|away)|(?:don t|do not|dont) get rid of (?:it|them)",
		"without (?:stopp|remov|delet|los|kill|dropp|cutt)ing (?:it|them)(?: (?:off|out|completely|entirely))?|without (?:taking|turning) (?:it|them) (?:off|out|away)",
		"no (?:lo|la|los|las) (?:quites|elimines|borres|pares|saques|quite|elimine|borre)|sin (?:quitar|eliminar|borrar|parar)l[oa]s?",
		"n(?:e)? ?(?:l |le |la |les )(?:enleve|supprime|retire|arrete|coupe)[sz]? pas|sans (?:l |le |la |les )(?:enlever|supprimer|retirer|arreter)",
		"non (?:toglier|eliminar|rimuover|cancellar|fermar)l[oaie]|senza (?:toglier|eliminar|rimuover|cancellar|fermar)l[oaie]",
		"nao (?:(?:o|a|os|as) )?(?:tir[ea]|remov[ae]|apag(?:ue|a)|par[ea])(?: (?:isso|el[ea]s?))?|sem (?:tirar|remover|apagar|parar)(?: (?:isso|el[ea]s?)|-[lo][oa]?s?)?",
		"(?:(?:लेकिन|पर|मगर) )?(?:इसे |उसे |इसको )?(?:मत (?:हटा\\S*|निकाल\\S*|रोक\\S*)|(?:हटा|निकाल|रोक)\\S* मत|(?:हटाना|निकालना|रोकना) नही(?:ं)?)",
		"(?:でも|ただし|けど|ただ)?[、,]?(?:消さ|外さ|止め|なくさ|取ら|削除し)ないで(?:ください|ね)?",
		"(?:但是?|不过|不過)?[，,]?(?:不要|别|別)(?:去掉|删掉|刪掉|删除|刪除|停掉?|取消|关掉|關掉)(?:它|了)?",
	].join("|")})[\\s.!。！]*$`,
	"u",
);
/** The message without that, in its own letters. Not of "cut it out, but don't delete it". */
function saidTwice(request: string): string | null {
	for (const { index } of request.matchAll(/[\s,;.、，。]+|(?<=[\u3040-\u30ff\u4e00-\u9fff])(?=[\u3040-\u30ff\u4e00-\u9fff])/gu)) {
		// It is a few words at the end.
		if (!index || request.length - index > 60 || !NOT_TO_GO.test(plain(request.slice(index)).replace(/['’]/g, " "))) continue;
		const rest = request.slice(0, index);
		return !mayWantItGone(rest) && ordersAnEdit(plain(rest).replace(JUST, "")) ? rest : null;
	}
	return null;
}
/**
 * The message without what is only to stay, in its own letters. As it is where that is all it says, where it says which
 * clips the order is for, where what stays is a part of what the order is for, or where what is left is no order: "The
 * music is good but too loud".
 */
export function theOrder(message: string): TheOrder {
	const request = saidTwice(message) ?? message;
	const heard = onlyThatSound(request);
	if (heard) return { order: "Mute the video", keeps: [heard], spares: [] };
	// "Get rid of the music and keep the voices": a model added music and a title for that half (Qwen3 4B, 2026-12-31).
	const voiced = voicesAsSound(request);
	const musicGoes = voiced === request ? null : whatStays(voiced);
	if (musicGoes && soundTracksNamed(musicGoes.rest).length && !/audio|音声|声音/iu.test(musicGoes.rest) && keptSounds(musicGoes.stays).join() === "its") return theOrder(voiced);
	const { rest, stays: halves, beside, behind } = whatStays(request) ?? { rest: "", stays: [], beside: "", behind: false };
	const words = plain(rest);
	const stays = halves.map((clause) => withItsNoun(clause, words));
	const [its, one] = [IT, A_CLIP_OR_TITLE].map((pattern) => pattern.exec(words)?.index ?? Number.POSITIVE_INFINITY);
	// "Mute it but keep the music" muted the music: "it" is nothing that is named behind it (2026-12-31).
	const shown = behind && its < plain(beside).length;
	const it = shown ? Number.POSITIVE_INFINITY : its;
	const sounds = rest ? keptSounds(stays) : [];
	const orders = ordersAnEdit(words.replace(JUST, ""));
	// "The first clip is muted but not the second one".
	if (!orders && stays.some((clause) => A_CLIP_OR_TITLE.test(clause) && NOT_ON.test(clause))) return { order: request, keeps: [], spares: [] };
	const asked = orders || soundWanted(rest) !== undefined;
	// "Cut the first 3 seconds but leave the title alone".
	const named = shown || one < Number.POSITIVE_INFINITY || (behind && saysATime(rest)) || saysEvery(words) || readPlaces(words).named.length > 0 || THE_VIDEO_ELSEWHERE.test(words);
	const spares = asked && it >= one ? sparedIn(stays, words, named) : [];
	const [tracks, somewhere] = [sounds.filter((one) => one !== "its"), stays.some((clause) => !spares.includes(clause) && readPlaces(clause).named.length > 0)];
	// "Mute the music but keep the sound of the clips".
	if (asked && sounds.length && !tracks.length && soundTracksNamed(rest).length) return { order: rest, keeps: [], spares };
	// "Mute the video but keep the music". Not "keep the music but lower it", nor "the music is good but too loud".
	if (tracks.length && !somewhere && it >= one && !soundTracksNamed(rest).some((track) => tracks.includes(track)) && (asked || !stays.some(isFine))) {
		return { order: asked || louderOrQuieter(rest) ? rest : request, keeps: tracks, spares };
	}
	// "Don't touch the last clip, mute the others" says which ones by itself.
	if (spares.length) return { order: !named || FOR_THE_OTHERS.test(words) ? request : rest, keeps: [], spares };
	if (asked && sounds.length > tracks.length) {
		const quiet = soundWanted(beside) !== undefined;
		if (DELETES.test(plain(beside)) && !quiet) return { order: rest, keeps: sounds, spares };
		if (quiet || SOUNDS.test(plain(beside)) || PLAYS.test(plain(beside))) return { order: request, keeps: [], spares };
		// "Add music but keep the sound of the clips".
		if (it >= one && (one < Number.POSITIVE_INFINITY || !stays.some((clause) => A_CLIP_OR_TITLE.test(clause)) || /^(?:add|put|insert|agrega|anade|pon|ajoute|mets|aggiungi|metti|adicione|coloque)/.test(words))) return { order: rest, keeps: [], spares };
	}
	return { order: shown ? request : withoutTheRest(request, rest, stays, words, it, one), keeps: [], spares };
}
export const withoutWhatStays = (request: string): string => theOrder(request).order;

function withoutTheRest(request: string, rest: string, stays: readonly string[], words: string, it: number, one: number): string {
	if (!rest || FOR_THE_OTHERS.test(words) || !ordersAnEdit(words.replace(JUST, ""))) return request;
	// "Remove all the effects but keep the blur", "make the video black and white but keep the colour of the last clip".
	const looks = stays.some((clause) => A_LOOK.test(clause));
	if ((looks && (ALL_LOOKS.test(words) || (!readPlaces(rest).named.length && stays.some((clause) => readPlaces(clause).named.length > 0)))) || (saysEvery(rest) && DELETES.test(words) && !NAMED_THING.test(words))) return request;
	// "Reset the last clip but keep the zoom".
	if (ALL_OF_IT.test(saidWords(rest)) && !NAMED_THING.test(words)) return request;
	// "Keep the music but lower it in the last clip". Not "…, delete the last clip and duplicate it".
	if (it < one) {
		const named = stays.map(namedIn).find(Boolean);
		return named ? rest.replace(IT, named) : request;
	}
	if (FOR_IT.test(words) && it === Number.POSITIVE_INFINITY) return request;
	if (one < Number.POSITIVE_INFINITY || readPlaces(rest).named.length) return rest;
	// "Remove the zoom but keep the fade on the last clip", "Don't delete the last clip, just mute it".
	const [, on, which] = stays.flatMap((clause) => ITS_PLACE.map((pattern) => pattern.exec(clause))).find((match) => match !== null) ?? [];
	if (!which) return stays.some((clause) => A_CLIP_OR_TITLE.test(clause)) ? request : rest;
	if (A_TITLE.test(which) && ON_FOOTAGE.test(words)) return rest;
	return on ? `${rest.replace(/[\s.!]+$/, "")} ${on}${which}` : request;
}

/** "Don't touch the zoom", and nothing else. `before`: what the Director said last; about the same thing, it is to come back. */
export function onlyStays(request: string, before = ""): boolean {
	const found = whatStays(request);
	return found !== null && !found.rest && !/\?\s*$/.test(before.trim()) && !NAMED_THING.test(plain(before));
}
