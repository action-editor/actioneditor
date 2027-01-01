/**
 * What a message asks of the sound of a signed-in person's open video: that it is muted, or heard again, or neither.
 *
 * "Take the mute off" and "the second clip is muted" muted, "remove the silences" muted all of the video, and for "mute
 * the birds in the first clip" that clip lost its whole sound (2026-12-31).
 *
 * Pure. plain-steps.ts works the calls out, complaints.ts makes "is muted" an order, agent-loop.ts asks back.
 */

import { said } from "./phrasing";
import { plain } from "./translate-request";
import { whatToDo, withoutBut } from "./turned-round";

const wordsOf = (request: string) => plain(said(request)).replace(/['’]/g, " ").replace(/\s+/g, " ").trim();
/** The last list is of scripts without spaces, or whose endings vary: it is found inside words. */
const anyOf = (...lists: string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${lists.slice(0, -1).join("|")})(?![\\p{L}\\p{N}])|${lists.at(-1)}`, "u");

const FEW = "(?: [\\p{L}\\p{M}\\p{N}]+){0,6}?";
const ITS = "(?: (?:the|its|my|our|that|this|their|any))?";
const SOUND = "(?:sound|audio|volume)";
const POLITELY = "^(?:(?:please|por favor|per favore|s il (?:te|vous) plait|no|and|but|y|pero|et|mais|e|ma|mas)[ ,]+)*";

/** "Remove the silences", "cut out the silent parts", "delete the pauses": time that goes, and no sound. */
const CUTS_SILENCES = new RegExp(
	[
		"\\b(?:remov|cut|delet|trim|tak|strip|get(?:ting)? rid|eliminat|drop|skip|tighten|shorten|clean|edit)\\w*\\b[^.!?]{0,30}?\\b(?:silences|the silence|(?:silent|quiet) (?:parts?|bits?|sections?|gaps?|moments?|spots?|stretch(?:es)?|pieces?|portions?|areas?|seconds)|(?:parts?|bits?|seconds|moments?) (?:of silence|(?:where|when|with) (?:nobody|no ?one|i|we) (?:talks?|speaks?|says? anything|(?:is|am|are) (?:not )?(?:talking|speaking)))|pauses|dead (?:air|space)|awkward (?:pauses?|silences?))\\b|\\b(?:auto ?cut|jump ?cut) (?:the )?silen",
		"\\b(?:quita|quite|elimin|cort|borr|recort|suprim|sac|omit)\\w*\\b[^.!?]{0,30}?\\b(?:silencios|pausas|(?:partes?|trozos?|espacios?|segundos) (?:silencios[oa]s?|en silencio|de silencio|sin (?:sonido|audio|voz|hablar))|tiempos? muertos?)\\b|\\bcort\\w* (?:el |los )?silencio\\b",
		"\\b(?:enleve|supprime|coupe|retire|elimine|saute)\\w*\\b[^.!?]{0,30}?\\b(?:les? silences?|des silences|blancs|(?:les |des )?pauses|(?:passages?|parties?|moments?|secondes) (?:silencieu(?:x|ses?)|muet(?:te)?s?|de silence|sans (?:son|parole))|temps morts?)\\b",
		"\\b(?:togli|tagli|rimuov|elimin|salt)\\w*\\b[^.!?]{0,30}?\\b(?:silenzi[o]?|pause|(?:part[ei]|secondi) (?:silenzios[aei]|mut[aei]|in silenzio|di silenzio|senza (?:audio|suono|voce))|tempi morti)\\b",
		"\\b(?:tir|remov|cort|elimin|apag|retir)\\w*\\b[^.!?]{0,30}?\\b(?:silencios?|pausas|(?:partes?|trechos?|segundos) (?:silencios[oa]s?|em silencio|de silencio|mud[oa]s?|sem (?:som|audio|fala))|tempos? mortos?)\\b",
		"(?:चुप्पी|साइलेंस|खामोशी|सन्नाट\\S*|(?:साइलेंट|शांत|चुप|बिना आवाज (?:वाले|के)|म्यूट वाले) (?:हिस्स|भाग|जगह)\\S*)(?: \\S+){0,3} (?:हटा|काट|निकाल|डिलीट)",
		"(?:無音|沈黙|間延び|[音声]のない|静かな)(?:の?(?:部分|区間|ところ|箇所|時間|シーン|間))?(?:だけ|全部|すべて|全て)?[をはも]?(?:全部|すべて|全て|自動で)?(?:カット|削除|消し|消す|切り?取|切っ|取り除|除去|詰め|なくし|無くし|省)",
		"(?:去掉|去除|删除|刪除|删掉|刪掉|删去|剪掉|剪去|切掉|切除|移除|清除|裁掉|跳过|跳過)[^，。,、]{0,12}?(?:(?:静音|靜音|安静|安靜)的?(?:片段|部分|段落|段|处|處|地方)|沉默|停顿|停頓|空白|冷场|冷場|[无無][声聲]|没有?[声聲]音的|沒有?[声聲]音的)|(?:剪掉|剪去|切掉|裁掉|删掉|刪掉|删除|刪除)[^，。,、]{0,8}?(?:静音|靜音)|把[^，。]{0,10}?(?:静音|靜音|[无無][声聲]|停顿|停頓|空白|沉默)[^，。]{0,6}?(?:剪掉|剪去|切掉|裁掉|删掉|刪掉|删除|刪除)",
	].join("|"),
	"u",
);
export const cutsSilences = (request: string): boolean => CUTS_SILENCES.test(wordsOf(request)) && whatToDo(request) !== null;

/** "Add 2 seconds of silence". */
const ADDS_SILENCE = anyOf(
	"(?:add|insert|put (?:in )?an?|leave|anad\\w*|agreg\\w*|insert\\w*|ajout\\w*|inser\\w*|aggiung\\w*|inserisc\\w*|adicion\\w*)(?: [\\p{L}\\p{N}]+){0,6}? (?:silences?|silencio|silenzio|silent)",
	"(?:चुप्पी|साइलेंस)(?: \\S+){0,3} (?:जोड|डाल)|無音を?(?:入れ|追加|挿入|足)|(?:添加|加入|插入|加上?)[^，。]{0,8}(?:静音|靜音|[无無][声聲])",
);

/** The mute is what goes: "take the mute off", "unmute". */
const MUTE_GOES = new RegExp(
	[
		`(?<![\\p{L}])(?:${[
			`un ?-? ?(?:mut(?:e[ds]?|ing)|silenc(?:e[ds]?|ing))`,
			`(?:take|turn|switch|put|get|toggle)${ITS} mut(?:e|es|ing)${FEW} off`,
			`(?:take|turn|switch|toggle) off${ITS} mut(?:e|es|ing)`,
			`(?:remove|undo|cancel|lift|clear|disable|deactivate|drop|delete|kill|stop|end|get rid of|take (?:away|out))${ITS} mut(?:e|es|ing)`,
			"(?:mute|mudo|muto|sourdine) off",
			"(?:off|out of|from) (?:of )?mute|no mute|(?:should|must|may|need|do|does)(?: not|n? ?t) (?:be|stay|get) (?:mut|silen)\\w*|(?:clips?|one|video|seconds?|it|them) not (?:muted?|silent)",
			"(?:quit|sac|retir)\\w* (?:[\\p{L}\\p{N}]+ ){1,6}?del (?:modo )?(?:silencio|mudo|mute)|sin (?:silenciar|mutear)|no (?:debe|deberia|puede|tiene que|ha de)\\w* (?:estar|quedar|quedarse|ser|ir) (?:silenciad|mud|muteado|en silencio)\\w*",
			"(?:enlev|sor|ot|retir)\\w* (?:[\\p{L}\\p{N}]+ ){1,6}?(?:du (?:mode )?(?:muet|silencieux|mute)|de la sourdine)|sans sourdine|ne (?:doi|devrai)\\w* pas (?:etre|rester) (?:muet|coupe|silencieu|en sourdine)\\w*",
			"(?:togl|lev|rimuov|tir)\\w* (?:[\\p{L}\\p{N}]+ ){1,6}?dal(?:la modalita)? (?:muto|mute|silenzios\\w*)|non (?:silenziat|mut)[oaie]|non (?:deve|dovrebbe|devono) (?:essere|restare) (?:mut|silenzi)\\w*",
			"(?:tir|retir|remov)\\w* (?:[\\p{L}\\p{N}]+ ){1,6}?do (?:modo )?(?:mudo|mute|silencioso)|sem mudo|nao (?:deve|deveria|pode)\\w* (?:ficar|estar|ser) (?:mud|silenci)\\w*",
			"(?:quit|sac|elimin|cancel|desactiv|deshabilit|anul|retir)\\w* (?:(?:el|del?|lo|la|al) )*(?:modo )?(?:silencio|silenciado|silenciador|mute|mudo)",
			"des? ?-?silenci\\w*",
			"(?:enlev|retir|supprim|coup|desactiv|annul|ot|lev|arret|sort)\\w* (?:(?:la|le|l|de|du) )*(?:mise en )?(?:sourdine|mute|muet|mode (?:muet|silencieux))",
			"(?:togl|lev|rimuov|elimin|disattiv|annull|spegn)\\w* (?:(?:il|l|la|dal) )?(?:muto|mute|silenziamento|silenziatore|modalita (?:muta|silenziosa))",
			"des? ?-?silenzi\\w*",
			"(?:tir|retir|remov|desativ|deslig|cancel|elimin)\\w* (?:(?:o|a|do|da) )?(?:modo )?(?:mudo|mute|silenciamento|silencioso)",
			"des ?-?mut\\w*|dessilenci\\w*",
		].join("|")})(?![\\p{L}])`,
		`${POLITELY}(?:(?:don t|dont|do not|never|stop) (?:mut|silenc)\\w*|no (?:(?:lo|la|los|las|me|le) )?silenci\\w*|ne (?:(?:le|la|les) )?(?:coupe\\w* pas (?:le |son )?son|mets pas (?:\\S+ ){0,4}?en sourdine)|non silenzi\\w*|nao (?:silenci|mut)\\w*)(?![\\p{L}])`,
		"अन ?-?म्यूट|म्यूट (?:को )?(?:हटा|बंद|ऑफ|निकाल|खत्म|खोल|कैंसल|रद्द)|म्यूट (?:मत|नही|नहीं|न) (?:कर|हो|रख)|मत म्यूट|म्यूट से (?:हटा|निकाल|बाहर)",
		"(?:ミュート|消音)(?:モード|設定|状態)?[をはも]?(?:解除|オフ|外|はず|取|なく|無く|やめ|切|止め|し?ない|キャンセル)",
		"(?:ミュート|消音)(?:モード|状態)?(?:から|なし|無し)|[从從](?:静音|靜音|消音)|[不别別](?:要|用|再|能)?(?:静音|靜音|消音)(?!的?(?:部分|片段))",
		"(?:取消|解除|关闭|關閉|关掉|關掉|去掉|去除|移除|停止|撤[销銷]|拿掉)(?:[^，。,、]{0,12}?的|了)? ?(?:静音|靜音|消音)|(?:静音|靜音|消音)(?:模式|状态|狀態|功能)?(?:取消|解除|关掉|關掉|关闭|關閉|去掉)|^(?:请|請)?(?:不要|不用|别|別)[^，。,、]{0,10}?(?:静音|靜音|消音)",
	].join("|"),
	"u",
);
/** "Turn the sound back on", "give it its sound back". */
const SOUND_COMES = new RegExp(
	[
		`(?<![\\p{L}])(?:${[
			`(?:turn|switch|bring|put|get|give|have|want)(?: (?:it|them))?${ITS}(?: (?:original|full))? ${SOUND}${FEW} (?:back on|on again|back)`,
			`give(?: [\\p{L}\\p{N}]+){1,5}? (?:its|the|their) ${SOUND} back`,
			`(?:turn|switch|put)${ITS} ${SOUND} on(?! (?:the|my|our|this|that|these|those|all|both|every|each|a|clips?|video)(?![\\p{L}]))`,
			`(?:turn|switch|put)${ITS} ${SOUND}${FEW} on(?=[ .!]*$)`,
			`(?:turn|switch|bring|put) (?:back on|on|back)${ITS}(?: (?:original|full))? ${SOUND}`,
			`(?:restore|recover|reactivate|re ?-?enable|enable|activate|return)${ITS}(?: (?:original|full))? ${SOUND}`,
			`${SOUND} (?:back )?on(?=[ .!]*$)`,
			"(?:re)?(?:activ|enciend|encend|prend|habilit|devuelv|devolv|recuper|restaur|restablec)\\w* (?:(?:el|su|la) )?(?:sonido|audio|volumen)|vuelve a (?:poner|activar|encender) (?:el )?(?:sonido|audio)",
			"(?:re)?(?:activ|allum|retabli|restaur|rend)\\w* (?:(?:le|son|lui|l) )*(?:son|audio|volume)|remet\\w* (?:(?:le|son|l) )?(?:son|audio|volume)",
			"(?:ri)?(?:attiv|accend|ripristin|rimett|ridai|ridare|abilit)\\w* (?:(?:l|il|lo) )?(?:audio|suono|volume)",
			"(?:re)?(?:ativ|lig|devolv|restaur|recoloqu|recuper|volt)\\w* (?:com )?(?:o )?(?:som|audio|volume)",
		].join("|")})(?![\\p{L}])`,
		"(?:आवाज|ऑडियो|साउंड|ध्वनि)(?: को)? (?:वापस|फिर|चालू|ऑन|खोल|शुरू|दोबारा)",
		"音(?:声|量)?[をがは]?(?:戻|出る|出す|出し|オン|鳴ら|復活|復元|聞こえるよう)",
		"(?:打开|打開|[开開]启|開啟|恢复|恢復|还原|還原|找回)[^，。,、]{0,12}?(?:[声聲]音|音[频頻]|原[声聲])|(?:[声聲]音|音[频頻]|原[声聲])(?:重新)?(?:打开|打開|开启|開啟|恢复|恢復)",
	].join("|"),
	"u",
);

const MUTES = anyOf("mute[ds]?|muting|silence[ds]?|silent|silenci\\w*|mud[oa]s?|muet\\w*|sourdine|silenzi\\w*|mut[oaie]", "म्यूट|साइलेंट|चुप|ミュート|消音|無音|静音|靜音");
const SOUND_GOES = new RegExp(
	[
		"\\b(?:sound|audio|volume)\\b.*\\boff\\b|\\b(?:off|remove|without|kill|delete|strip|disable|lose)\\b.*\\b(?:sound|audio)\\b",
		"\\b(?:quit[ae]\\w*|sin|elimin\\w*|desactiv\\w*|apag\\w*|coup\\w*|sans|enleve\\w*|supprime\\w*|retire\\w*|eteins|togli\\w*|senza|disattiv\\w*|spegni|rimuovi|tir[ae]\\w*|sem|remov[ae]\\w*|desativ\\w*|deslig\\w*)\\b.*\\b(?:sonido|audio|son|suono|som)\\b",
		"(?:आवाज|ऑडियो|साउंड)(?: को)? (?:बंद|हटा|ऑफ|निकाल)",
		"音(?:声|量)?[をは]?(?:消|切|なく|無く|なし|オフ|ゼロ|取り除)",
		"[去关關消移清]掉?除?[^，。]{0,12}?(?:[声聲]音)|(?:[声聲]音)[去关關]",
	].join("|"),
	"u",
);

/** "No sound after the first 5 seconds", "je ne veux pas de son". */
const NO_SOUND = new RegExp(
	[
		"(?:^|[.,;:] ?|\\band )(?:no|zero)(?: more)? (?:sound|audio)\\b|\\b(?:don t|do not|dont) (?:want|need|like) (?:any |the |its )?(?:sound|audio)\\b",
		"\\bno (?:quiero|necesito)(?: (?:que tenga|ningun|el))? (?:sonido|audio)\\b|\\b(?:ne (?:veux|voudrais) )?pas de (?:son|audio)\\b|\\b(?:non voglio(?: (?:il|l))?|niente|nessun) (?:audio|suono)\\b|\\bnao quero(?: (?:o|nenhum))? (?:som|audio)\\b",
		"(?:clips?|video|one|seconds?|part|(?:should|must|to) have|(?:should|must) (?:be|play) with) no (?:sound|audio)(?![\\p{L}])",
		"बिना (?:आवाज|ऑडियो|साउंड)|(?:आवाज|ऑडियो|साउंड) (?:नही|नहीं) चाहिए|音(?:声|量)?[はが]?(?:いらない|要らない|不要)|(?:不要|不需要|不想要)有?(?:[声聲]音|音[频頻])",
	].join("|"),
	"u",
);

/** 0: its sound goes. 1: it is heard again. Undefined: the message asks for neither. */
export function soundWanted(request: string): 0 | 1 | undefined {
	const words = withoutBut(request).replace(/\s+/g, " ").trim();
	if (CUTS_SILENCES.test(words) || ADDS_SILENCE.test(words)) return undefined;
	if (MUTE_GOES.test(words) || SOUND_COMES.test(words)) return 1;
	if (NO_SOUND.test(words)) return 0;
	const order = whatToDo(request) ?? "";
	return MUTES.test(order) || SOUND_GOES.test(order) ? 0 : undefined;
}
export const wantsNoSound = (request: string): boolean => NO_SOUND.test(wordsOf(request));
/** "Remove the audio" may mean a sound on a track of its own. "Mute it" does not. */
export const mutesByName = (request: string): boolean => MUTES.test(whatToDo(request) ?? "");
/** The message without the words that take a mute away. */
export const withoutTheMute = (request: string): string => wordsOf(request).replace(MUTE_GOES, " ").replace(SOUND_COMES, " ");

export const FADES = anyOf("fad(?:e|es|ed|ing)(?:-?(?:in|out))?|desvan\\w*|fundido|fondu|dissolv\\w*|sfum\\w*", "फेड|フェード|淡");
export const LOUDNESS = anyOf("volume\\w*|loud\\w*|quiet\\w*|percent", "%|वॉल्यूम|音量|ボリューム");
/** What the tool's own fields are for: an effect, or a part of the clip. "Remove the noise from the sound" is not "mute it". */
export const MORE_OF_THE_SOUND = anyOf(
	"duck\\w*|echo|reverb|eq|equali\\w*|compress\\w*|noise|hum|hiss|stereo|bass|treble|while|when|during|between|until|ruido|ronzio|rumore|bruit|cuando|mientras|entre|pendant|quand|mentre|durante|quando",
	"एको|エコー|リバーブ|ノイズ|शोर|जब|の間|回声|混响|噪音|降噪|的时候|的時候|期间|期間",
);
/** Under a voice, or in one ear. Of a clip that is to be muted it says where it is. */
export const BESIDE_ANOTHER = anyOf("under|beneath|pan(?:ned)?|left|right|bajo la voz|sous la voix|sotto la voce|sob a voz", "の下で|声の下");

/** Beside the names of clips, all that "Turn the sound of the last clip off" says. */
export const SOUND_WORDS = new RegExp(
	`\\b(?:${[
		"everything|(?:un-?)?mut(?:e[ds]?|ing)|silenced?|silent|turn(?:ed)?|switch(?:ed)?|off|on|back|again|sounds?|audio|volume|make|set|put|be|should|completely|entirely|fully|without|have|with|no|original|take|remove",
		"silenci\\w*|(?:des|re)?activ\\w*|mudo|quit[ae]\\w*|apag\\w*|sonido|audio|volumen|sin|pon\\w*|deja|haz|completamente|otra vez|de nuevo",
		"muet\\w*|sourdine|coup\\w*|enleve\\w*|supprime\\w*|retire\\w*|(?:re)?activ\\w*|desactiv\\w*|remet\\w*|son|volume|sans|mets|rends|completement",
		"silenzi\\w*|muto|togli\\w*|(?:dis|ri)?attiv\\w*|spegni|suono|senza|metti|rendi|dall?a?|completamente",
		"silenci\\w*|mudo|tir[ae]\\w*|(?:des|re)?ativ\\w*|(?:des)?lig\\w*|som|sem|deixe|coloque|completamente",
	].join("|")})\\b|म्यूट|अनम्यूट|चुप|(?:की |का )?आवाज|साउंड|(?:बंद|हटा|कर)\\S*|(?:दो|दें|दीजिए)(?![\\p{L}\\p{M}])|ミュート|消音|無音|音声?|オフ|切っ|消し|消す|なく|解除|静音|靜音|声音|聲音|关掉?|關掉?|去掉|[去消移清]除|取消|设为|設為|变成?`,
	"gu",
);
/** "Make a video without sound". */
export const A_NEW_VIDEO = /\b(?:an?|un|une|una|uma|another|otro|outro) (?:\w+ )?(?:videos?|reels?|movies?)\b/;

/** Sounds that lie on a track of their own, and those that are a part of a clip's sound. The first of each pair is for "mute the music". */
const TRACKS = [
	"(?:background |the )?(?:music|songs?|soundtrack|tunes?|jingle|bgm)", "voice ?-?overs?|narrat(?:ion|or)",
	"(?:musica|cancion(?:es)?)(?: de fondo)?|banda sonora", "narracion|locucion|voz en off",
	"(?:musique|chansons?)(?: de fond)?|bande (?:son|originale)", "narration|voix off",
	"(?:musica|canzon[ei])(?: di sottofondo)?|colonna sonora", "narrazione|voce fuori campo",
	"(?:musicas?|canc(?:ao|oes))(?: de fundo)?|trilha(?: sonora)?", "narracao|locucao|voz em off",
];
const A_SOUND = [
	"voices?|speech|speaking|speakers?|talking|words?|singing|singers?|vocals?|background|ambien(?:t|ce)|noises?|birds?|birdsong|wind|coughs?|coughing|sneez(?:es?|ing)|swear(?:ing|s| words?)?|curs(?:es?|ing|e words?)|profanity|breath(?:s|ing)?|ums?|uhs?|laugh(?:s|ter|ing)?|applause|clapping|dogs?|barking|traffic|cars?|sirens?|buzz(?:ing)?|clicks?|clicking|beeps?|crowd|engines?|footsteps|rain|thunder|bab(?:y|ies)|ringing|keyboard|typing|m[ae]n|wom[ae]n|guys?|girls?|boys?|kids?|child(?:ren)?|people|interviewers?|hosts?|guests?",
	"voz|voces|palabras?|palabrotas?|groserias?|fondo|pajaros?|viento|tos|risas?|aplausos|perros?|trafico|lluvia|bebes?|gente|publico|hombres?|mujer(?:es)?",
	"voix|paroles?|(?:gros )?mots?|fond|oiseaux?|vent|toux|rires?|applaudissements|chiens?|circulation|pluie|bebes?|gens|public|hommes?|femmes?",
	"voc[ei]|parol[ae]|parolacc(?:ia|e)|sottofondo|uccell[oi]|uccellini|vento|tosse|risat[ae]|applausi|can[ei]|traffico|pioggia|bambin[oi]|gente|pubblico|uom(?:o|ini)|donn[ae]",
	"vozes|falas?|palavras?|palavr(?:ao|oes)|fundo|passaros?|tosse|risadas?|aplausos|cachorros?|transito|barulhos?|chuva|homens?|mulher(?:es)?",
].join("|");
export const [MUSIC, NARRATION] = [0, 1].map((from) => TRACKS.filter((_, i) => i % 2 === from).join("|"));
const A_PLACE_FOR_IT = "clips?|clipes?|videos?|footage|shots?|scenes?|parts?|bits?|sections?|halves|half|seconds?|escenas?|cenas?|scen[ae]|plans?|partes?|parties?|parti|segundos?|secondes?|secondi|in|of|on|at|from|with|where|when|that|which|and|for|en|de|del|con|donde|dans|du|des|avec|di|con|nel|nella|em|no|na|com|y|et|e";
const MUTING = "(?:mut(?:e|ing)|silenc(?:e|ing)|quiet(?:en)?|hush|shut up|bleep(?: out)?|turn(?: the (?:sound|volume))? off|switch off|kill|cut|silenci\\w*|mute\\w*|quita\\w*|apaga\\w*|corta|coupe\\w*|enleve\\w*|supprime\\w*|silenzi\\w*|togli\\w*|spegni|tir[ae]\\w*|deslig\\w*|cort[ae])";
/** What the mute is for, where it stands: right behind it, or before it in Hindi, Japanese and Chinese. */
const muted = (what: string, unspaced: string) =>
	new RegExp(
		[
			`(?<![\\p{L}])${MUTING}(?: (?:out|off|down|just|only|all|solo|solamente|seulement|solamente|soltanto|apenas|somente))*(?: (?:the|this|that|these|those|his|her|their|its|my|our|every|any|el|la|los|las|su|sus|le|les|l|son|sa|ses|il|lo|i|gli|un|o|a|os|as|seu|sua))?(?: (?!(?:${A_PLACE_FOR_IT})(?![\\p{L}]))[\\p{L}\\p{N}]+){0,2}? (?:${what})(?: (?:sounds?|noises?))?(?![\\p{L}])(?! (?:clips?|clipes?|videos?|shots?|scenes?|footage|parts?|photos?)(?![\\p{L}]))`,
			`(?:clips?|videos?|clipe) s (?:${what})(?![\\p{L}])`,
			`(?:${unspaced})(?:だけ|सिर्फ|के? ?आवाज)?(?: ?को| ?की आवाज)?[をは]? ?(?:म्यूट|बंद|चुप|ミュート|消音|無音|消|オフ|静音|靜音)|(?:静音|靜音|消音|[关關]掉?|去掉|去除|消除|移除)[^，。]{0,10}?(?:${unspaced})(?!的?(?:片段|[视視][频頻]|部分))`,
		].join("|"),
		"u",
	);
const MUTES_MUSIC = muted(MUSIC, "संगीत|म्यूजिक|गाने?|音楽|BGM|bgm|曲|サウンドトラック|歌|背景音[乐樂]|音[乐樂]|歌曲|配[乐樂]");
const MUTES_NARRATION = muted(NARRATION, "वॉ[इय]स ?ओवर|नैरेशन|ナレーション|旁白|配音");
const MUTES_A_SOUND = muted(
	A_SOUND,
	"बैकग्राउंड|चिडिया\\S*|पक्षी|हवा|खा[ंँ]?सी|गाली|शब्द|ह[ंँ]?सी|तालिया\\S*|कुत्ते?|ट्रैफिक|बारिश|लोगो|आदमी|औरत|(?:話し)?声(?!音)|言葉|悪口|暴言|鳥|風|咳|せき|笑い声|拍手|犬|車|雑音|騒音|背景音|環境音|雨|人[声聲]|[说說][话話][声聲]?|[脏髒][话話]|[鸟鳥]叫?|[风風][声聲]|咳嗽|笑[声聲]|掌[声聲]|狗叫?|[车車][声聲]?|[杂雜]音",
);
/** "视频静音只要音乐": the music is what stays. */
const WANTS_ONLY_IT = /[只仅僅](?:要|留|保留|剩|想要|需要|听|聽|有)[^，。]{0,6}?(?:音[乐樂]|歌|配[乐樂]|旁白|人[声聲])|(?:音楽|BGM|bgm|曲|ナレーション|声)だけ(?:残|に|が|流|聞)|(?:सिर्फ|केवल|बस) (?:संगीत|म्यूजिक|गाना) (?:रख|चाहिए|रहने|बज)/u;
/**
 * One of the sounds in a clip is to go, and the editor mutes whole clips. "music" and "narration" can be clips of
 * their own, on a track for sound.
 */
export function oneSound(request: string): "music" | "narration" | "sound" | null {
	const order = wordsOf(request);
	if (soundWanted(request) === 1 || WANTS_ONLY_IT.test(order)) return null;
	return MUTES_NARRATION.test(order) ? "narration" : MUTES_MUSIC.test(order) ? "music" : MUTES_A_SOUND.test(order) ? "sound" : null;
}

/** "Lower the music", "make the voiceover louder": the sound on a track of its own that a message is about. */
const NAMES_IT = (what: string, unspaced: string) => new RegExp(`(?<![\\p{L}])(?:${what})(?! (?:video|clip)s?(?![\\p{L}]))(?![\\p{L}])|${unspaced}`, "u");
const OF_MUSIC = NAMES_IT(MUSIC, "संगीत|म्यूजिक|गाना|गाने|音楽|BGM|bgm|曲|サウンドトラック|音[乐樂]|歌曲|配[乐樂]");
const OF_NARRATION = NAMES_IT(NARRATION, "वॉ[इय]स ?ओवर|नैरेशन|ナレーション|旁白|配音");
interface Heard {
	id: string;
	kind?: string;
	/** Its track, and its file. */
	on?: string;
	name?: string;
}
const A_VOICE = /voice|narrat|speech|tts|\bvo\b|eleven ?labs|locuci|voz|voix|voce|spoken|presenter|kokoro|recording|memo/i;
const SOME_MUSIC = /music|musi[ck]|song|soundtrack|\bbgm\b|\bbeats?\b|piano|guitar|lo-?fi|ambient|instrumental|theme|score|track|melod|jazz|techno|rock|pop\b/i;
/** The effects of the built-in library, by the names of their files (sound-library-engine.ts): "Pop" is no music. */
const AN_EFFECT_FILE =
	/^(?:(?:fast|slow) whoosh|medium swoosh|heavy impact|light hit|punch|click|tap|notification|alert ding|success chime|complete|pop|bubble|boing|spring|glitch|digital error|riser|build up|laser blast|zap|power up|charge|logo stinger|intro sting|epic hit|trailer impact|key press|keyboard click|error beep|warning tone|countdown beeps|timer beeps|interior room tone)(?:\.\w+)?$/i;
/** What a file on a track for sound is by its name. Null: the name does not say it. */
export const soundOf = (name = ""): "voice" | "music" | null => (AN_EFFECT_FILE.test(name) || (SOME_MUSIC.test(name) && !A_VOICE.test(name)) ? "music" : A_VOICE.test(name) && !SOME_MUSIC.test(name) ? "voice" : null);
/** The clips on tracks for sound that "the music" or "the voiceover" is, by the names of their files. None: it can only be a part of a clip's sound. */
export function clipsOfSound(what: "music" | "narration", clips: readonly Heard[]): string[] {
	const sounds = clips.filter(({ kind, on }) => kind === "media" && on === "audio");
	const heard = sounds.filter(({ name = "" }) => !AN_EFFECT_FILE.test(name));
	const [its, others] = what === "music" ? [SOME_MUSIC, A_VOICE] : [A_VOICE, SOME_MUSIC];
	const named = heard.filter(({ name = "" }) => its.test(name) && !others.test(name));
	return (named.length ? named : heard.filter(({ name = "" }) => !others.test(name))).map(({ id }) => id);
}
/** "Unmute the music": the words that are left. */
export const isASoundTrack = (words: string): boolean => new RegExp(`^\\s*(?:(?:the|my|our|la|el|le|l|il|a|o|mi|ma|mia|minha)\\s+)?(?:${MUSIC}|${NARRATION}|संगीत|म्यूजिक|वॉ[इय]स ?ओवर|音楽|BGM|bgm|曲|ナレーション|音[乐樂]|背景音[乐樂]|配[乐樂]|旁白|配音)(?:\\s*(?:को|का|की|の|的|を))?\\s*$`, "u").test(words);
export type SoundTrack = "music" | "narration";
const ITS_NAME = new RegExp(`(?<![\\p{L}\\p{N}])(?:${MUSIC}|${NARRATION})(?![\\p{L}\\p{N}])`, "gu");
/** "The music" and "the voiceover", as any sound. */
const nameless = (words: string, [latin, hindi, japanese, chinese] = [" ", " ", " ", " "]): string =>
	words
		.replace(ITS_NAME, latin)
		.replace(/संगीत|म्यूजिक|गाना|गाने|वॉ[इय]स ?ओवर|नैरेशन/gu, hindi)
		.replace(/サウンドトラック|音楽|BGM|bgm|曲|ナレーション/gu, japanese)
		.replace(/背景音[乐樂]|音[乐樂]|歌曲|配[乐樂]|旁白|配音/gu, chinese);
/** "No music", "I don't want the voiceover", "remove the music": it is not to be heard. */
export const trackGoes = (request: string): boolean => {
	const words = wordsOf(request);
	const asSound = nameless(words, ["audio", "ऑडियो", "音声", "声音"]);
	return asSound !== words && (soundWanted(asSound) === 0 || STOPS.test(asSound));
};
const ONLY_THEN = /(?<![\p{L}\p{N}])(?:only|just|solo|solamente|unicamente|seulement|uniquement|soltanto|somente|apenas)(?![\p{L}\p{N}])|(?<= )so(?= |$)|सिर्फ|केवल|だけ|のみ|[只仅僅](?:有|在)?/gu;
const IS_HEARD =
	/(?<![\p{L}\p{N}])(?:play|hear|have|has|had|let|want|keep|use|put|leave|need|be|stay|run|pon|pone|poner|reproduce|reproducir|deja|dejar|quiero|manten|mantener|usa|suene|suena|haya|tenga|tener|joue[rz]?|mets|mettre|gard(?:e[rz]?)|laisse[rz]?|veux|utilise[rz]?|metti|mettere|riproduci|lascia|tieni|voglio|suona|abbia|toque|toca|tocar|coloque|coloca|deixe|deixa|mantenha|quero|use|tenha|ter|avoir|avere)(?![\p{L}\p{N}])|चलाओ|चलाना|बजाओ|रखो|रखना|चाहिए|लगाओ|रहने दो|हो(?= |$)|流して|かけて|残して|入れて|欲しい|ほしい|使って|鳴らして|播放|保留|使用|留下?|放|[想]?要|有|用/gu;
const BESIDE_THEM = /(?<![\p{L}\p{N}])(?:i|we|you|us|s|can|could|would|like|to|the|my|our|a|some|any|there|should|must|it|please|que|debe|deberia|tiene|doit|devrait|deve|dovrebbe|devia|deveria|la|el|le|los|las|il|lo|l|o|os|as|um|uma|je|ne|de|du|d|mi|ma|por favor|per favore|s il (?:te|vous) plait)(?![\p{L}\p{N}])|मैं|मुझे|हम|को|दो|का|की|ください|下さい|ね|よ|が|を|は|の|で|に|请|請|把|让|讓|我|[\s,，、.。!！?？]/gu;
/** "Play the music only on the last clip": it is heard there, and nowhere else. Nothing but that is said. */
export const heardOnlyThen = (request: string): boolean => {
	const words = wordsOf(request);
	const heard = words.replace(ONLY_THEN, " ");
	if (heard === words) return false;
	const left = nameless(heard);
	return left !== heard && left.replace(IS_HEARD, "") !== left && left.replace(IS_HEARD, "").replace(BESIDE_THEM, "") === "";
};
/** "Stop the music", "take it out", "it should not play". */
const STOPS = new RegExp(
	[
		"\\b(?:stop|end|halt|pause|take|get|cut|drop|lose|leave)\\b.*\\baudio\\b(?:.*\\b(?:out|off|away|rid)\\b|(?: (?:at|until|before|after|when|once|from|between|during|in|on|for|while) .*))?$|\\bget rid of (?:the )?audio\\b|\\baudio (?:should|must|has to|needs to) (?:stop|end|go|be (?:off|gone|silent|mute))\\b|(?:\\b(?:no|without|not (?:play|have|want|need))|n t (?:play|have|want|need)(?: to (?:hear|have))?)(?: (?:any|the|a))? audio\\b",
		"\\b(?:par[ae]|deten|cort[ae]|quita|sin|no quiero|no (?:pongas|suene))\\b.*\\baudio\\b|\\b(?:arrete|coupe|enleve|sans|pas d(?:e|u)|veux (?:pas|plus))\\b.*\\baudio\\b|\\b(?:ferma|togli|senza|non voglio|niente|nessuna)\\b.*\\baudio\\b|\\b(?:pare|corte|tire|sem|nao quero|nenhuma)\\b.*\\baudio\\b",
		"ऑडियो(?: को)? (?:बंद|हटा|रोक|नही|नहीं|न |मत|निकाल)|बिना ऑडियो|音声[をはが]?(?:止|消|なし|無し|いらない|要らない|不要|流さない|カット|切|外)|(?:停止|停掉|关掉|關掉|关闭|關閉|去掉|去除|移除|删掉|刪掉|删除|刪除|不要|不想要|没有|沒有|别放|不放)[^，。]{0,4}声音|声音(?:停|关|關|去掉|不要|没|删)",
	].join("|"),
	"u",
);
export function soundTracksNamed(request: string): SoundTrack[] {
	const words = wordsOf(request);
	return [...(OF_MUSIC.test(words) ? (["music"] as const) : []), ...(OF_NARRATION.test(words) ? (["narration"] as const) : [])];
}
const ONE_TRACK = `(?:(?:the|my|our|la|el|le|l|il|a|o|as|mi|ma|mia|minha) )*(?:background )?(?:${MUSIC}|${NARRATION})`;
/** "Only keep the music" and nothing more, in plain words. */
const ONLY_THAT = [
	`(?:only (?:keep|leave|play|hear)|(?:keep|leave|play) (?:only|just|nothing but)|(?:i|we) (?:(?:only|just) want|want (?:only|just|nothing but))(?: to (?:hear|keep))?|(?:i|we) want to (?:hear|keep) (?:only|just|nothing but)) ${ONE_TRACK}`,
	`(?:(?:solo|solamente|unicamente) (?:quiero|queremos|deja|dejar|manten|conserva)(?: (?:oir|escuchar|que (?:se oiga|suene|quede)))?|(?:deja|dejar|manten|mantener|conserva|quiero|queremos)(?: (?:oir|escuchar))?(?: que)? (?:solo|solamente|unicamente)(?: (?:oir|escuchar|se oiga|suene|quede))?) ${ONE_TRACK}`,
	`(?:(?:ne |n )?(?:garde|laisse|conserve)[rz]? (?:seulement|juste|uniquement|rien que|que)|(?:je|on) (?:ne )?(?:veux|veut|voudrais) (?:(?:seulement|juste|uniquement)(?: (?:entendre|garder))?|(?:entendre|garder) (?:seulement|juste|uniquement|que))) ${ONE_TRACK}`,
	`(?:tieni|lascia|mantieni|voglio|vorrei)(?: (?:sentire|tenere))? (?:solo|soltanto|solamente)(?: sentire)? ${ONE_TRACK}`,
	`(?:(?:so|apenas|somente) quero(?: (?:ouvir|manter))?|(?:deixe|deixa|mantenha|quero)(?: (?:ouvir|manter))? (?:so|apenas|somente)(?: ouvir)?) ${ONE_TRACK}`,
	"(?:मुझे )?(?:सिर्फ|केवल|बस) (?:संगीत|म्यूजिक|गाना|वॉ[इय]स ?ओवर|नैरेशन)(?: ही)? (?:रखो|रखें|रखना|रहने (?:दो|दें)|चाहिए|सुनना है|बजने (?:दो|दें)|सुनाई दे)",
	"(?:音楽|BGM|bgm|曲|ナレーション)だけ(?:を)?(?:残して|流して|聞きたい(?:です)?|聞こえるように(?:して)?)(?:ください)?",
	"我?[只仅僅](?:要|留下?|保留|剩下?|想要|想[听聽]|需要|[听聽])(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|旁白|配音)(?:就(?:好|行|可以)了?)?",
].map((one) => new RegExp(`^(?:(?:please|now|ok(?:ay)?|and|but|actually|can you|could you|por favor|ahora|pero|maintenant|mais|adesso|ma|agora|mas) )*(?:${one})(?: (?:in|en|dans|nel|no) (?:the|this|my|el|este|mi|la|cette|ma|il|questo|o)? ?video)?(?: (?:please|por favor|s il (?:te|vous) plait|per favore))?$`, "u"));
/**
 * "I only want to hear the music", "keep only the voiceover": that sound, and quiet clips under it. Of three clips a
 * model muted the first and said that only the music was left; for "only keep the music" it deleted the whole video
 * (Qwen 3.5 4B, 2026-12-31). Null: more is said, or something else.
 */
export function onlyThatSound(request: string): SoundTrack | null {
	const words = wordsOf(request).replace(/[\s,.;:!?।、。，；！？-]+/gu, " ").trim();
	return ONLY_THAT.some((pattern) => pattern.test(words)) ? (soundTracksNamed(request)[0] ?? null) : null;
}

/** "I don't WANT TO hear the music" is about the music itself. */
const NOT_WANTED = "(?<!(?:want|wanna|like|love|us|me|quiero|quisiera|veux|veux pas|veux plus|voudrais|voglio|vorrei|quero|queria)(?: to)? )";
/** "The clips are too loud OVER THE MUSIC", "louder THAN THE VOICEOVER": what they are measured by. The music went down for it (Qwen 3.5 4B, 2026-12-31). */
const MEASURED_BY = new RegExp(
	`(?<![\\p{L}])(?:over|under|underneath|beneath|below|behind|than|against|above|compared (?:to|with)|relative to|as (?:loud|quiet|soft)(?:ly)? as|drown(?:s|ed|ing)?(?: out)?|cover(?:s|ed|ing)?(?: up)?|${NOT_WANTED}hear|(?<=(?:mas|menos|mayor|menor|fuertes?|altos?|bajos?) )que|sobre|bajo|debajo de|por encima de|comparad[oa]s? con|frente a|tapan?|${NOT_WANTED}oir|(?<=(?:plus|moins|fort(?:e?s)?|bas(?:ses?)?) )que|par rapport a|au dessus de|sous|couvrent?|${NOT_WANTED}entendre|rispetto (?:a|alla|al)|sopra|sotto|(?<=(?:piu|meno|alt[ei]|fort[ei]|bass[ei]) )(?:di|della|del|dei)|coprono?|${NOT_WANTED}sentire|(?<=(?:mais|menos|alt[oa]s?|baix[oa]s?) )(?:do )?que|em relacao (?:a|ao)|sob|cobrem?|${NOT_WANTED}ouvir) (?:(?:the|my|our|la|el|le|les|l|il|a|o|as|os) )*(?:background )?(?:${MUSIC}|${NARRATION})(?![\\p{L}])|(?:संगीत|म्यूजिक|गाने?|वॉ[इय]स ?ओवर) (?:से|के मुकाबले)|(?:音楽|BGM|bgm|曲|ナレーション)(?:より|に比べ)|比(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|旁白|配音)|(?:盖过|蓋過|压过|壓過|超过|超過)了?(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|旁白|配音)`,
	"gu",
);
/** The message without that, and what it is measured by. */
export function measuredBy(request: string): { rest: string; track: SoundTrack } | null {
	const words = wordsOf(request);
	const [track] = soundTracksNamed((words.match(MEASURED_BY) ?? []).join(" "));
	return track ? { rest: words.replace(MEASURED_BY, " ").replace(/\s+/g, " ").trim(), track } : null;
}
export function soundTrackNamed(request: string): SoundTrack | null {
	const [one, another] = soundTracksNamed(measuredBy(request)?.rest ?? request);
	return another ? null : (one ?? null);
}

const FIXES_IT = "(?:[ .,;!]*(?:please |can you |could you )?(?:fix|correct|repair|solve) (?:it|this|that)(?: please)?|[ .,;!]*(?:arreglalo|corrigelo|corrige[- ]le|repare[- ]le|correggilo|conserte(?: isso)?|corrija(?: isso)?))?[ .!।。！]*$";
/** "…in the last 5 seconds": where on it. */
const THERE = "(?: (?<where>(?:in|on|from|for|during|at|after|before|until|between|the|en|durante|por|desde|hasta|entre|los|las|el|al|pendant|dans|les|a|apres|avant|depuis|du|de|nei|negli|per|i|gli|dal|dai|dopo|fino|fra|tra|nos|os|no|do|depois|ate) [^.;,!?]*?(?:\\d|half|end|start|final|fin|fine|fim|inicio|debut|inizio)[^.;,!?]*?))?";
const SO = "(?:(?:still|now|just|completely|totally|all|suddenly|also|always|sigue|todavia|aun|ahora|toujours|encore|maintenant|completement|tout|ancora|adesso|ora|completamente|ainda|agora) )*";
/** "The second clip is muted", "there is no sound in the first 5 seconds". */
const NOT_HEARD: ReadonlyArray<readonly [RegExp, (what: string) => string]> = [
	[new RegExp(`^(?:(?:but|and|so|now|ok(?:ay)?|hey|oh|i think|it (?:seems|looks like)(?: that)?)[ ,]+)*(?<what>(?:the|my|our|this|that|these|those|all|both|it|they)(?![\\p{L}])[^.;,!?]*?) (?:(?:is|are|s|re|got|went|goes|stays?|seems?|sounds?|comes? out) ${SO}(?:muted?|silent|soundless|without (?:any )?(?:sound|audio))|(?:has|have|got|has got|have got|plays? with|comes? with) ${SO}no (?:sound|audio)|(?:doesn t|don t|does not|do not) (?:have|make|play) (?:any |a )?(?:sound|audio))${THERE}${FIXES_IT}`, "u"), (what) => `unmute ${what}`],
	[new RegExp(`^(?:(?:but|and|so|now|hey|oh)[ ,]+)*(?:there (?:is|s)|i (?:have|get|hear)|we (?:have|hear)) ${SO}(?:no|not any) (?:sound|audio)(?: (?:in|on|from|for|during|at|of) (?<what>[^.;,!?]+?))?${FIXES_IT}`, "u"), (what) => `unmute ${what || "the video"}`],
	[new RegExp(`^(?:(?:but|and|so|now|hey|oh)[ ,]+)*(?:i|we|you) (?:can t|cannot|can not|don t|couldn t) hear (?:(?:the )?(?:sound|audio) (?:of|in|on|from) )?(?<what>(?:the|my|this|that|it|them)(?![\\p{L}])[^.;,!?]*?)(?: (?:any ?more|now|at all))?${FIXES_IT}`, "u"), (what) => `unmute ${what}`],
	[new RegExp(`^(?:(?:but|and|so|now|hey|oh)[ ,]+)*(?:the )?(?:sound|audio)(?: (?:of|in|on|from) (?<what>[^.;,!?]+?))? (?:is|s|went) ${SO}(?:muted|gone|off|missing|lost|not (?:there|on|playing|working))(?: (?:in|on|from|for|during) (?<where>[^.;,!?]+?))?${FIXES_IT}`, "u"), (what) => `unmute ${what || "the video"}`],
	[new RegExp(`^(?:(?:pero|y|ahora|oye)[ ,]+)*(?<what>(?:el|la|los|las|mi|mis|este|esta|estos)(?![\\p{L}])[^.;,!?]*?) (?:${SO}(?:esta|estan|quedo|quedaron|se quedo|salio|sale|suena|sigue) ${SO}(?:en )?(?:mud[oa]s?|silencio|silenciad[oa]s?|sin (?:sonido|audio|voz))|no (?:tienen?|trae) (?:sonido|audio|voz)|no (?:suenan?|se (?:oyen?|escuchan?)))${THERE}${FIXES_IT}`, "u"), (what) => `reactiva el sonido de ${what}`],
	[new RegExp(`^(?:(?:pero|y|ahora|mais|et|ma|e|mas|agora)[ ,]+)*(?:no (?:se (?:oyen?|escuchan?)|oigo|escucho)|on n entend pas|je n entends pas|non si sent(?:e|ono)|non sento|nao (?:se ouve|ouco|escuto|da para ouvir)) (?:(?:el|le|il|o|l) (?:sonido|son|suono|som|audio) (?:de|del|du|di|della|do|da) )?(?<what>[^.;,!?]+?)${FIXES_IT}`, "u"), (what) => `unmute ${what}`],
	[new RegExp(`^(?:(?:mais|et|maintenant)[ ,]+)*(?<what>(?:le|la|les|mon|ma|mes|ce|cette|ces|l)(?![\\p{L}])[^.;,!?]*?) (?:(?:est|sont|reste|restent) ${SO}(?:muet(?:te)?s?|silencieu(?:x|se|ses)|en sourdine|sans (?:son|audio))|n (?:a|ont) (?:pas|plus|aucun) (?:de )?(?:son|audio)|ne s entend(?:ent)? (?:pas|plus))${THERE}${FIXES_IT}`, "u"), (what) => `reactive le son de ${what}`],
	[new RegExp(`^(?:(?:ma|e|ora|adesso)[ ,]+)*(?<what>(?:il|lo|la|i|gli|le|l|questo|questa|mio|mia)(?![\\p{L}])[^.;,!?]*?) (?:(?:e|sono|resta|restano) ${SO}(?:mut[oaie]|mute|silenzios[oaie]|silenziat[oaie]|in silenzio|senza (?:audio|suono))|non (?:ha|hanno) (?:audio|suono|l audio)|non si sent(?:e|ono))${THERE}${FIXES_IT}`, "u"), (what) => `riattiva l audio di ${what}`],
	[new RegExp(`^(?:(?:mas|e|agora)[ ,]+)*(?<what>(?:o|a|os|as|meu|minha|este|esta)(?![\\p{L}])[^.;,!?]*?) (?:${SO}(?:esta|estao|ficou|ficaram|e|sao|continua) ${SO}(?:mud[oa]s?|silencios[oa]s?|silenciad[oa]s?|em silencio|sem (?:som|audio))|nao (?:tem|sai) (?:som|audio))${THERE}${FIXES_IT}`, "u"), (what) => `reative o som de ${what}`],
	[/^(?<what>[^।.,!?]+?) (?:(?:अभी |अब |भी |पूरा |पूरी )*(?:म्यूट|साइलेंट|चुप) (?:है|हैं|हो गय\S*(?: है| हैं)?)|(?:में |की )(?:कोई |अब )?(?:आवाज|साउंड|ऑडियो) (?:नही|नहीं) (?:है|आ रही(?: है)?|आती)|से (?:कोई )?आवाज (?:नही|नहीं) आ\S*(?: \S+)?)[ ।.!]*$/u, (what) => `${what} को अनम्यूट करो`],
	[/^(?<what>[^。、.!?]+?)(?:は|が|も)?(?:まだ|今|ずっと)?(?:(?:無音|ミュート|消音)(?:のまま|に(?:なって|なった|なっちゃ)\S*|です|だ|されて\S*)|(?:(?:の|から|に|は|が)?(?:音|音声|声)[がはも]?(?:出ない|出ません|出ていない|出ていません|聞こえない|聞こえません|ない|ありません|しない|しません|消えて\S*|入っていない|入っていません)))(?:です|んです|のです)?[。.!]*$/u, (what) => `${what}のミュートを解除して`],
	[/^(?<what>[^。，、.!?]+?)が(?:無音|ミュート|消音)[。.!]*$/u, (what) => `${what}のミュートを解除して`],
	[/^(?<what>[^。，,.!?]+?)(?:(?:还|還|都|现在|現在|已经|已經|怎么|是|被)*(?:静音|靜音|消音)(?:了|着|著|的|状态|狀態)|(?:还|還|都|现在|現在|里|裡|的)*(?:没有?|沒有?|听不到|聽不到|听不见|聽不見)(?:[声聲]音?|音[频頻]))(?:了|啊|呢)?[。.!]*$/u, (what) => `取消${what}的静音`],
];
/** "The sound of the second clip" is that of the clip. */
const ITS_SOUND = /^(?:the (?:sound|audio) (?:of|in|on)|el (?:sonido|audio) del?|le son (?:de|du)|l audio (?:di|del|della)|il suono (?:di|del|della)|o (?:som|audio) d[eoa]) /;

/** What is wrong with the sound, as the order it is: "unmute the second clip". */
export function heardAgain(request: string): string | null {
	if (/[?？]\s*$/.test(request.trim()) || said(request) !== request) return null;
	const words = wordsOf(request);
	for (const [pattern, order] of NOT_HEARD) {
		const { what = "", where = "" } = pattern.exec(words)?.groups ?? {};
		if (!pattern.test(words) || /(?<![\p{L}])(?:should|must|shall|needs?|debe\w*|doit|deve\w*)(?![\p{L}])/u.test(what)) continue;
		return `${order((what || where).trim().replace(ITS_SOUND, ""))}${what && where ? ` ${where.trim()}` : ""}`;
	}
	return null;
}
