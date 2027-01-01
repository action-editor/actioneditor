/**
 * "Add a shake effect to the second clip", "make it pulse": a movement that goes on for as long as a clip plays, the
 * editor's `emphasis`. The clip got film grain for it, and a shake was told (Qwen 3.5 4B, 2026-12-31).
 *
 * Read only where every word is understood: "The clip is shaky" and "why does it shake" ask for none. Pure.
 */

import { BESIDE, captionsNamed, OFF } from "./captions-there";
import { asksHow, asksSomething } from "./phrasing";
import { saysOnly } from "./place-words";
import { A_TEXT } from "./text-or-clip";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

/** As the editor calls them, and what says so. */
const KINDS: ReadonlyArray<readonly [string, RegExp]> = [
	["shake", anyOf("shak(?:e|es|ing)|quak(?:e|es|ing)|jitter\\w*|tiembl\\w*|tembl\\w*|sacud\\w*|trembl\\w*|secou\\w*|trem(?:a|are|i|ore|olio|er|e|or|ido)|scuot\\w*|scoss\\w*", "हिल[\\p{L}\\p{M}]*|कंप[\\p{L}\\p{M}]*|शेक|揺れ[るて]?|揺ら[すし]|シェイク|震え[るて]?|抖动|抖動|晃动|晃動|摇晃|搖晃")],
	["vibrate", anyOf("vibr\\w*", "वाइब्रे[\\p{L}\\p{M}]*|振動|バイブ|震动|震動|振动")],
	["heartbeat", anyOf("heart ?beats?|latidos?|battements?|battito|batimentos?", "धड़क[\\p{L}\\p{M}]*|धडक[\\p{L}\\p{M}]*|ハートビート|鼓動|心跳")],
	["pulse", anyOf("puls\\w*|palpit\\w*", "पल्स|パルス|脈打[\\u3040-\\u309f]*|脉动|脈動")],
	["bounce", anyOf("bounc\\w*|rebot\\w*|rebond\\w*|rimbalz\\w*|quic(?:a|ar|ando|o)", "बाउंस|उछल[\\p{L}\\p{M}]*|バウンス|跳ね[\\u3040-\\u309f]?|弹跳|彈跳")],
	["flash", anyOf("flash(?:es|ing)?|strob\\w*|flicker\\w*|blink\\w*|destell\\w*|parpade\\w*|clignot\\w*|lampeggi\\w*|pisca\\w*", "फ्लैश|点滅|フラッシュ|闪烁|閃爍|闪光|閃光")],
	["wobble", anyOf("wobbl\\w*", "(?!)")],
	["swing", anyOf("swing(?:s|ing)?", "(?!)")],
	["spin", anyOf("spin(?:s|ning)?", "(?!)")],
];
const ALL_KINDS = KINDS.map(([, says]) => says.source).join("|");
/** "Shake the last clip": the word itself is the order. */
const IS_THE_ORDER = new RegExp(`^\\W*(?:(?:please|now|then|and|also) )*(?:shake|pulse|bounce|flash|vibrate|wobble|swing|spin|sacude|scuoti|secoue|sacuda|揺ら|シェイク|抖|晃|摇|搖)|हिला(?:ओ|एं|इए| ?दो)`, "u");
const WANTS_IT = anyOf(
	"add|give|put|make|apply|let|want|need|insert|use|get|try|anad\\w*|agreg\\w*|pon\\w*|haz\\w*|dale|aplic\\w*|que|quiero|ajout\\w*|mets|mettre|fai[st]?|faire|appliqu\\w*|donne\\w*|veux|aggiung\\w*|mett[ia]\\w*|fa|fare|dai|voglio|adicion\\w*|coloq\\w*|coloc\\w*|faca|faz\\w*|apliq\\w*|quero|ponha",
	"जोड[\\p{L}\\p{M}]*|डाल[\\p{L}\\p{M}]*|लगा[\\p{L}\\p{M}]*|दो|दे|करो|करें|बनाओ|追加|加えて|つけて|付けて|入れて|させて|して|かけて|添加|加上?|加入|给|給|让|讓|使|做|来|來|弄",
);
const EFFECT = anyOf(
	"effects?|animations?|movement|motion|camera|cam|screen|kind of|like|some|au|aux|al|all[ao]?|ao|efectos?|animacion|movimiento|camara|effets?|mouvement|effett[oi]|animazione|movimento|efeitos?|animacao|to|with|of|con|de|d|avec|di|com",
	"इफेक्ट|इफ़ेक्ट|एनिमेशन|कैमरा|エフェクト|効果|アニメーション|カメラ|手ブレ|手ぶれ|効かせ|特效|效果|动画|動畫|镜头|鏡頭|感",
);
const HOW_MUCH = anyOf("slight(?:ly)?|subtle|soft|gentle|gently|light(?:ly)?|strong(?:ly)?|hard|heavy|big|huge|leve|ligero|suave|fuerte|leger|legere|fort|forte|leggero|leggera|lieve", "हल्का|हल्की|तेज|तेज़|軽く|軽い|強く|強い|激しく|轻微|輕微|轻轻|强烈|強烈|剧烈");
const SOFTLY = anyOf("less|menos|moins|meno|slight(?:ly)?|subtle|soft|gentle|gently|light(?:ly)?|(?:a )?(?:little|bit)|leve|ligero|suave|un poco|leger|legere|un peu|leggero|leggera|lieve|un po|um pouco", "हल्का|हल्की|थोड़ा|थोडा|कम|弱く|弱め|減ら|减弱|減弱|軽く|軽い|少し|ちょっと|轻微|輕微|轻轻|一点|一點|稍微");
const HARD = anyOf("strong(?:ly)?|hard|heavy|big|huge|a lot|fuerte|fort|forte|mucho|beaucoup|molto|muito", "तेज|तेज़|बहुत|強く|強い|激しく|强烈|強烈|剧烈|很");
/** Between two clips it is a transition, and a sound has none of these. */
const NOT_THIS = anyOf("transitions?|between|cuts?|sounds?|music|audio|transicion|entre|sonido|musica|transizione|tra|suono|son|musique|transicao|som", "ट्रांज़िशन|ट्रांजिशन|के बीच|आवाज|संगीत|トランジション|切り替え|音|曲|转场|轉場|之间|之間|声音|聲音|音乐|音樂");
const STOPS = anyOf("stop|arrete[rz]?|ferma|para|deja|smetti", "止め[てる]?|停止|बंद");
const KNOWN = new RegExp(["(?:clips?|clipes?) \\d{1,2}(?!\\p{N})", STOPS.source, ALL_KINDS, WANTS_IT.source, EFFECT.source, HOW_MUCH.source, SOFTLY.source, HARD.source, OFF.source, BESIDE.source].join("|"), "gu");

export interface Emphasis {
	/** "none": the one that is there goes. */
	kind: string;
	/** 1 as the editor has it. */
	intensity: number;
}

/** The movement that is asked for, or asked to go. Null: the message says something else, or more. */
export function emphasisAsked(request: string): Emphasis | null {
	const words = saidWords(request);
	const kinds = KINDS.filter(([, says]) => says.test(words));
	if (kinds.length !== 1 || A_TEXT.test(words) || captionsNamed(request) || NOT_THIS.test(words) || asksHow(request) || asksSomething(request) || !saysOnly(request, KNOWN)) return null;
	if (OFF.test(words) || STOPS.test(words)) return { kind: "none", intensity: 1 };
	if (turnedRound(request) || !(WANTS_IT.test(words) || IS_THE_ORDER.test(words))) return null;
	return { kind: kinds[0][0], intensity: SOFTLY.test(words) ? 0.5 : HARD.test(words) ? 1.6 : 1 };
}
