/**
 * "The title needs a shadow", "el título debería ser rojo", "标题应该是红色": a wish about what is on the open video is an
 * order. A model in the browser took it for a question and told how it is done, in a design tool that does not exist
 * (Qwen3 4B, 2026-12-31).
 *
 * Pure. open-video.ts sorts the message by it.
 */

import { asksHow, asksSomething } from "./phrasing";
import { anyOf, saidWords } from "./translate-request";

const ON_THE_VIDEO = anyOf(
	"titles?|texts?|headings?|headlines?|captions?|subtitles?|letters|words|fonts?|logos?|clips?|shots?|scenes?|photos?|pictures?|images?|music|songs?|sounds?|voices?|voice ?-?overs?|narration|transitions?|cross ?-?fades?|fades?|cuts?|zoom|shadows?|outlines?|borders?|box|background|colou?rs?|filters?|effects?|animations?|this video|the video|my video",
	"titulos?|textos?|subtitulos?|letras?|tomas?|escenas?|fotos?|imagen(?:es)?|musica|cancion|sonido|voz|narracion|transicion(?:es)?|fundidos?|cortes?|sombras?|contornos?|bordes?|fondo|color(?:es)?|filtros?|efectos?|animacion(?:es)?|el video",
	"titres?|textes?|sous titres|legendes?|lettres?|plans?|scenes?|images?|musique|chanson|son|voix|fondus?|coupes?|ombres?|contours?|bordures?|fond|couleurs?|filtres?|effets?|la video",
	"titol[oi]|test[oi]|sottotitoli|lettere|inquadratur[ae]|scen[ae]|immagin[ei]|canzone|suono|audio|voce|transizion[ei]|dissolvenz[ae]|tagli|ombr[ae]|contorn[oi]|bord[oi]|sfondo|color[ei]|filtr[oi]|effett[oi]|animazion[ei]|il video",
	"titulos?|legendas?|clipes?|cenas?|imagens?|som|transic(?:ao|oes)|cor(?:es)?|efeitos?|animac(?:ao|oes)|o video",
	"शीर्षक|टाइटल|टेक्स्ट|कैप्शन|सबटाइटल|क्लिप|शॉट|सीन|फोटो|तस्वीर|संगीत|म्यूजिक|आवाज|ट्रांजिशन|फेड|जूम|छाया|शैडो|बैकग्राउंड|रंग|फिल्टर|इफेक्ट|एनिमेशन|タイトル|テキスト|文字|見出し|字幕|テロップ|クリップ|シーン|ショット|写真|画像|音楽|音声|音|ナレーション|トランジション|切り替え|フェード|ズーム|影|縁取り|背景|色|フィルター|エフェクト|アニメーション|标题|標題|文字|字幕|片段|镜头|鏡頭|场景|場景|照片|图片|圖片|音乐|音樂|声音|聲音|旁白|转场|轉場|缩放|縮放|阴影|陰影|描边|描邊|背景|颜色|顏色|滤镜|濾鏡|特效|动画|動畫",
);
/** To know, to see or to do it oneself asks for something else. */
const TO_KNOW =
	"(?! (?:to )?(?:(?:be able to |understand |learn )?(?:know|see|hear|understand|learn|ask|find out|check|export|download|share|post|publish|upload)|saber|ver|entender|exportar|compartir|publicar|savoir|voir|comprendre|exporter|publier|sapere|vedere|capire|esportare|pubblicare|compartilhar)\\b)";
const WISH = anyOf(
	`needs?${TO_KNOW}|should(?:n t)?|must(?:n t)?|ha(?:s|ve) to${TO_KNOW}|ought to|could (?:use|do with)|(?:is|are) missing|(?:i|we)(?: (?:really|just))? (?:want|d like|would like|d love|would love|d prefer|would prefer|prefer)${TO_KNOW}`,
	`necesitan?|deb(?:e|en|eria|erian)|tienen? que|(?:le |les )?faltan?|hace falta|(?:quiero|quisiera|me gustaria|prefiero)${TO_KNOW}`,
	`(?:a|ont) besoin|devrai(?:t|ent)|doi(?:t|vent)|(?:il )?manque(?:nt)?|il (?:faut|faudrait)|(?:je (?:veux|voudrais|prefere|prefererais)|j aimerais)${TO_KNOW}`,
	`ha(?:nno)? bisogno|dovrebber?o?|dev(?:e|ono)|mancano?|serv(?:e|ono)|ci vuole|(?:voglio|vorrei|preferisco|preferirei)${TO_KNOW}`,
	`precisam?|dev(?:e|em|eria|eriam)|tem que|faltam?|(?:quero|queria|gostaria|prefiro)${TO_KNOW}`,
	"चाहिए|चाहता|चाहती|की जरूरत|必要|ほし[いく]|欲し[いく]|べき|がいい|たい(?!へん|ら)|足りない|いらない|要らない|需要|应该|應該|应当|應當|想要|希望|缺少|少了",
);
/** "I need a logo for my company": that is made somewhere else first. */
const FOR_SOMETHING_ELSE = anyOf(
	"for (?:my|our|a|the) (?:\\w+ ){0,2}?(?:company|business|brand|shop|store|startup|agency|channel|page|website|client|restaurant)|para (?:mi|nuestra?|la|el|o|a|meu|minha|nossa?) (?:\\w+ )?(?:empresa|negocio|marca|tienda|canal|pagina|cliente|loja)|pour (?:mon|ma|notre|la|le) (?:\\w+ )?(?:entreprise|marque|boutique|chaine|page|site|client)|per (?:il mio|la mia|il nostro|la nostra|il|la) (?:\\w+ )?(?:azienda|attivita|marchio|negozio|canale|pagina|sito|cliente)",
	"(?:कंपनी|बिज़नेस|दुकान|चैनल|ब्रांड) के लिए|(?:会社|お店|ブランド|チャンネル|サイト)用?の(?:ため|ロゴ)|(?:公司|品牌|店铺|店鋪|频道|頻道|网站|網站)(?:的|用|做)",
);
const WANTS_TO_KNOW = /知りたい|見たい|聞きたい|教えて|知道|了解|जानना|देखना/u;

/** The message says how something on the video should be. A question is none, nor what the app or the account needs. */
export function wishes(request: string): boolean {
	const words = saidWords(request);
	return !/[?？]\s*$/.test(request.trim()) && ON_THE_VIDEO.test(words) && WISH.test(words) && !WANTS_TO_KNOW.test(words) && !FOR_SOMETHING_ELSE.test(words) && !asksSomething(request) && !asksHow(request);
}
