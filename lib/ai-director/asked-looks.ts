/**
 * Which looks a message speaks of: a colour, a place in the picture, a size, a font, a movement.
 *
 * A small model writes every field it is shown. A new title came in Arial on a black box, typed out letter by letter,
 * for "Add a title that says Grand opening"; for "Make the title bigger" its colour, weight and alignment were written
 * too. Asked to leave them out, to name the asked ones first, or to keep them apart, Qwen3 4B did no better
 * (2026-12-30). So it is shown the fields the words speak of, in the languages the app speaks. Where the words say
 * something that is not known here, it is shown them all, as before.
 *
 * Pure. agent-loop.ts asks it for a signed-in person's open video.
 */

import { said } from "./phrasing";
import { plain } from "./translate-request";

/** Read without accents and in lower case (`plain`). */
const LOOKS = {
	place: [
		"tops?|bottom|left|right|middle|cent(?:er|re)(?:ed)?|corners?|above|below|under(?:neath)?|beside|upper|lower|edges?|sides?",
		"arriba|abajo|izquierd\\w*|derech\\w*|centr\\w*|medio|esquinas?|encima|debajo|lados?|superior|inferior",
		"haut|bas|gauche|droite?|milieu|coins?|dessus|dessous|cotes?|bords?",
		"alto|basso|sinistra|destra|mezzo|angol[oi]|sopra|sotto|lat[oi]|bord[oi]",
		"cima|topo|baixo|esquerd\\w*|direit\\w*|meio|cantos?|acima|abaixo",
		"/ऊपर|नीचे|बाए|बाई|दाए|दाई|बीच|कोने|केंद्र|केन्द्र|上|下|左|右|中央|真ん中|中間|中间|居中|隅|端|角|顶|頂|底|边|邊",
	],
	size: [
		"big(?:ger|gest)?|large[rst]*|small(?:er|est)?|tiny|huge|giant|sizes?|larger|half|double|twice|full|wide[rn]?|tall(?:er)?|\\d+ ?(?:px|pt|%|pixels?|points?|percent)",
		"grandes?|pequen\\w*|enormes?|tamano|gigantes?|chic[oa]s?|doble|mitad|agrand\\w*|achic\\w*",
		"grand\\w*|gros\\w*|petit\\w*|taille|enorme|moitie|rapetiss\\w*|retreci\\w*",
		"piccol\\w*|gross\\w*|dimension\\w*|gigante|meta|doppio|ingrandi\\w*|rimpicciol\\w*",
		"tamanho|dobro|metade|maior|menor|mayor",
		"/बड|छोट|आकार|साइज|大き|小さ|サイズ|大字|大号|大號|大的|更大|很大|放大|最大|小字|小号|小號|小的|更小|很小|缩小|縮小|最小|大小|[改变變调調加](?:得更?)?[大小]|[大小]一?[点點些]|尺寸|字号|字號|倍",
	],
	colour: [
		"colou?r\\w*|red|blue|green|yellow|orange|purple|violet|pink|black|white|gr[ae]y|gold(?:en)?|silver|brown|beige|turquoise|teal|cyan|magenta|navy|maroon|neon|pastel|bright(?:er)?|dark(?:er)?|light(?:er)?|#[0-9a-f]{3,8}|rgba?",
		"color\\w*|roj[oa]s?|azul(?:es)?|verdes?|amarill\\w*|naranja|morad\\w*|violeta|rosas?|negr[oa]s?|blanc\\w*|gris\\w*|dorad\\w*|platead\\w*|marron|celeste|clar[oa]s?|oscur\\w*",
		"couleurs?|rouges?|bleu\\w*|vert\\w*|jaunes?|violet\\w*|roses?|noir\\w*|dore\\w*|argente\\w*|clair\\w*|fonce\\w*",
		"ross[oaie]|blu|azzurr\\w*|giall\\w*|arancion\\w*|viola|ner[oaie]|bianc\\w*|grigi\\w*|dorat\\w*|oro|marrone|chiar\\w*|scur\\w*",
		"cor(?:es)?|vermelh\\w*|amarel\\w*|laranja|rox[oa]s?|pret[oa]s?|cinzas?|dourad\\w*|pratead\\w*|marrom|escur\\w*",
		"/लाल|नील|हर[ाेी]|पील|नारंगी|बैंगनी|गुलाबी|काल[ाेी]|सफेद|सुनहर|रंग|赤|青|緑|黄|オレンジ|紫|ピンク|黒|白|灰|グレー|金|銀|茶|色|カラー|红|紅|蓝|藍|绿|綠|黃|橙|粉|黑|银|棕",
	],
	box: [
		"box(?:es)?|background|backdrop|behind|highlight\\w*|banner|recuadro|fondo|caja|detras|fond|encadre|boite|derriere|riquadro|sfondo|dietro|caixa|fundo|atras",
		"/बॉक्स|पृष्ठभूमि|बैकग्राउंड|पीछे|背景|ボックス|枠|後ろ|框|底色|后面|後面",
	],
	outline: [
		"outlin\\w*|border\\w*|strokes?|contorn\\w*|bordes?|contour\\w*|bordur\\w*|bord[oi]s?|bordas?",
		"/रूपरेखा|किनार|आउटलाइन|アウトライン|縁|輪郭|描边|描邊|轮廓|輪廓|边框|邊框",
	],
	shadow: ["shadow\\w*|glow\\w*|sombras?|brillo|ombres?|lueur|ombr[ae]|bagliore|brilho", "/छाया|चमक|影|光|グロー|阴影|陰影|发光|發光"],
	font: [
		"fonts?|typefaces?|typography|serif|sans|hand ?-?writ\\w*|cursive|script",
		"montserrat|roboto|inter|arial|poppins|oswald|lato|raleway|playfair|bebas|anton|pacifico|caveat|helvetica|times|georgia|impact|lobster|nunito|merriweather|futura|verdana|noto|open sans|comic sans",
		"fuentes?|letras?|tipografia|manuscrit\\w*|polices?|carattere|caratteri|fontes?",
		"/फॉन्ट|फोंट|フォント|書体|手書き|字体|字體|手写|手寫",
	],
	weight: [
		"bold(?:er)?|thin(?:ner)?|thick(?:er)?|weight|heavy|heavier|negritas?|gras|graisse|grassetto|negrito",
		"/बोल्ड|मोटा|मोटे|太字|太く|粗体|粗體|加粗",
	],
	slant: ["italics?|italicize|cursivas?|italiques?|corsivo|italico", "/इटैलिक|斜体|斜體"],
	underline: ["underlin\\w*|subraya\\w*|soulign\\w*|sottoline\\w*|sublinh\\w*|strike ?-?through|crossed out", "/रेखांकित|下線|下划线|下劃線"],
	movement: [
		"animat\\w*|fad(?:e|es|ing)|slid(?:e|es|ing)|fl(?:y|ies|ying)|bounc\\w*|pops?|zoom\\w*|spin\\w*|rotat\\w*|tilt\\w*|shak(?:e|es|ing|y)|wav(?:e|es|ing|y)|glitch\\w*|typewriter|typ(?:ed|ing)|blur\\w*|flip\\w*|word by word|appear\\w*|com(?:es?|ing) in|enters?|drops?|rainbow|mov(?:e|es|ing)|turn\\w*",
		"anima\\w*|aparec\\w*|desliz\\w*|rebot\\w*|desvan\\w*|fundido|gira\\w*|entr[ae]\\w*|maquina de escribir",
		"anime\\w*|appara\\w*|gliss\\w*|rebond\\w*|fondu|tourn\\w*|machine a ecrire",
		"appar\\w*|scorr\\w*|rimbalz\\w*|dissolv\\w*|ruot\\w*|macchina da scrivere",
		"quic\\w*|surg\\w*|esmaec\\w*|girand\\w*",
		"/एनिमे|फेड|उछल|घूम|घुम|टाइपराइटर|アニメ|フェード|スライド|バウンド|弾|飛|回転|タイプライター|动画|動畫|淡|滑|弹|彈|飞|飛|渐|漸|逐字|打字|旋转|旋轉",
	],
	opacity: ["opaci\\w*|transparen\\w*|see-?through|translucen\\w*|faint|trasparen\\w*", "/पारदर्शी|透明|薄く"],
	// One word that is to look different from the rest, not "Put the words Free shipping …".
	words: ["word|palabra|mot|parola|palavra", "/शब्द|単語|单词|單詞|这个词|這個詞"],
	track: ["tracks?|layers?|pistas?|capas?|pistes?|calques?|tracc\\w*|livell[oi]|faixas?|camadas?", "/ट्रैक|परत|लेयर|トラック|レイヤー|轨|軌|图层|圖層"],
	lines: ["lines?|wrap\\w*|width|spacing|lineas?|ancho|lignes?|largeur|righe|riga|larghezza|linhas?|largura|espac\\w*|spazi\\w*", "/पंक्ति|चौड़ाई|चौडाई|行|幅|間隔|宽|寬|间距|間距"],
} as const;
type Look = keyof typeof LOOKS;

/** A list that begins with "/" is of scripts without spaces, or whose endings vary: it is found inside words. */
const PATTERNS = Object.entries(LOOKS).map(([look, lists]): [Look, RegExp] => [
	look as Look,
	new RegExp(lists.map((list) => (list.startsWith("/") ? list.slice(1) : `(?<![\\p{L}\\p{N}])(?:${list})(?![\\p{L}\\p{N}])`)).join("|"), "u"),
]);

export function looksIn(request: string): ReadonlySet<Look> {
	const words = orderWords(request);
	return new Set(PATTERNS.flatMap(([look, pattern]) => (pattern.test(words) ? [look] : [])));
}

/** The fields of each look; the ones in none of them are always shown. */
const FIELDS: Readonly<Record<string, Partial<Record<Look, readonly string[]>>>> = {
	editor_add_text: {
		place: ["x", "y", "textAlign"], size: ["scale", "fontSize"], colour: ["color"], box: ["backgroundColor"], font: ["fontFamily"], weight: ["fontWeight"],
		movement: ["animation", "animationInDuration", "animationOut", "animationOutDuration"], opacity: ["opacity"], words: ["runs"], track: ["trackId"], lines: ["maxWidth"],
	},
	editor_set_text: {
		place: ["textAlign", "verticalAlign"], size: ["fontSize"], colour: ["color"], box: ["backgroundColor"], outline: ["strokeColor", "strokeWidth"],
		shadow: ["shadowColor", "shadowBlur", "shadowOffsetX", "shadowOffsetY"], font: ["fontFamily"], weight: ["fontWeight", "bold"], slant: ["fontStyle", "italic"], underline: ["textDecoration", "underline"],
		words: ["runs"], lines: ["lineHeight", "letterSpacing", "maxWidth"],
	},
	editor_add_shape: {
		place: ["x", "y"], size: ["size", "sizeX", "sizeY", "scale"], colour: ["fill"], outline: ["stroke", "strokeWidth"], movement: ["animation", "rotation"],
		opacity: ["opacity"], track: ["trackId"], lines: ["cornerRadius"],
	},
};
const QUOTES = /["“„«「『]/;
/** These words ask for no look: the rest of 'Add a title that says "Sale" at 5 seconds' and 'Change the title to "Sale"'. */
const PLAIN_WORDS = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${[
		"please|can|could|you|add|put|insert|write|place|show|create|make|change|set|rename|replace|edit|rewrite|update|new|another|an?|the|my|our|some|this|that|which|it|text|title|heading|headline|caption|says?|saying|reads?|reading|with|called|over|on|onto|to|in|into|at|for|from|until|of|video|clips?|first|second|third|fourth|fifth|last|start|beginning|end|seconds?|secs?|s|minutes?|\\d+(?:[.:]\\d+)?|all|both|every|each|one|and|also|then|now|just|its?|them|is|be|should|must|use|give|turn|have|has|bit|little|slightly|lots?|much|really|very|more|titles|texts",
		"anade|agrega|pon|pone[rs]?|escribe|cambia|reemplaza|un|una|el|la|los|las|nuev[oa]|texto|titulo|que|diga|dice|con|sobre|en|al|del?|segund[oa]s?|primer[oa]?|ultim[oa]|inicio|final|por favor|haz|hazlo|todos|ambos|mas|muy|poco|y|mi|este|titulos|textos",
		"ajoute[rz]?|mets|mettre|mettez|ecris|change[rz]?|remplace[rz]?|une?|le|les|l|nouveau|texte|titre|qui|dit|avec|sur|a|au|du|secondes?|premier|deuxieme|dernier|debut|fin|s il te plait|s il vous plait|rends|mets|tous|deux|plus|tres|peu|mon|ce|et|titres|textes",
		"aggiungi|metti|scrivi|sostituisci|uno|il|lo|nuov[oa]|testo|titolo|che|dice|dica|con|sul|sulla|all|nel|second[oi]|prim[oa]|inizio|fine|per favore|rendi|tutti|piu|molto|poco|e|i|mio|questo|titoli|testi",
		"adicione|coloque|escreva|ponha|mude|troque|um|por|para|uma|o|os|novo|titulo|diz|diga|com|no|na|ao|segundos|primeir[oa]|inicio|fim|deixe|todos|mais|muito|pouco|e|meu|este|titulos|textos",
	].join("|")})(?![\\p{L}\\p{N}])|${[
		"एक|नया|नई|शीर्षक|टाइटल|टेक्स्ट|पाठ|वीडियो|क्लिप|सेकंड|जोड\\p{M}*|लगा\\p{M}*ओ?|डाल\\p{M}*|लिख\\p{M}*|बदल\\p{M}*|कर\\p{M}*|जिसमे|लिखा|हो|है|जो|कहता|पहल\\p{M}|दूसर\\p{M}|आखिर\\p{M}|सभी|दोनों|और|बहुत|थोड\\p{M}*|ज्यादा|इस|शुरू|अंत|मे|पर|को|का|की|के|से|तक",
		"タイトル|見出し|テキスト|文字|動画|クリップ|最初|最後|番目|秒|という|と書いた|追加|入れて|つけて|付けて|書いて|変えて|変更|して|ください|下さい|から|まで|[をにのではがと]",
		"请|請|帮我|幫我|添加|加入|加上?|插入|写上?|寫上?|改成|改为|改為|换成|換成|一个|一個|一段|[个個段]|新的?|标题|標題|文字|文本|视频|視頻|影片|片段|内容|內容|写着|寫著|开头|開頭|结尾|結尾|秒|[第在从從到把说說是为為的]",
	].join("|")}`,
	"gu",
);

const LOOK_WORDS = new RegExp(PATTERNS.map(([, pattern]) => pattern.source).join("|"), "gu");
const saysAnything = (letters: string) => /[\p{L}\p{N}]/u.test(letters.replace(/['’]/g, " ").replace(PLAIN_WORDS, " "));
/** Something is said that is known neither as a look nor as a part of a plain order. */
const saysMore = (request: string) => saysAnything(plain(said(request)));

/** Words that a look, a time or a place begins with again, behind the words to write. */
const GOES_ON = "(?=\\s(?:and|y|et|e|in|at|on|with|under|over|above|below|behind|near|from|until|for|en|con|al|arriba|abajo|debajo|encima|avec|au|dans|sous|sur|em|com|no|na|sotto|sopra|nel|nella)\\s|[,.;!?](?:\\s|$)|$)";
/** "Make the title say Big Sale Today". Not "make the title that says Big Sale red", which one is there. */
const TO_SAY = new RegExp(`(?<!\\b(?:make|turn|paint|colou?r|set|delete|remove|move)\\b.{0,30}\\b(?:that|which) )\\b(says?|saying|reads?|reading|diga|dice|diciendo|dit|disant|dise|dica|diz|dizendo)\\b:?\\s.+?${GOES_ON}`, "gu");
/** "Change the title to Big Sale Today". */
const CHANGED_TO = new RegExp(
	`(\\b(?:change|rename|replace|update|set|edit|cambia|reemplaza|remplace|sostituisci|mude|troque)\\b.*?\\b(?:title|text|heading|headline|titulo|texto|titre|texte|titolo|testo)\\b.*?\\b(?:to|with|into|a|en|por|par|con|para)\\b)\\s(.+?)${GOES_ON}`,
	"u",
);

/** The words a title that is there is changed to, or none: "Change the title to a bigger font". */
function changedTo(letters: string): string | undefined {
	const words = CHANGED_TO.exec(letters)?.[2];
	return words && saysAnything(words.replace(LOOK_WORDS, " ")) ? words : undefined;
}

/** The letters of a message without the words it wants written: a title that is to say "Big Sale" is not to be big. */
export function orderWords(request: string): string {
	const order = plain(said(request));
	// In quotes they are out already.
	if (QUOTES.test(request)) return order;
	const letters = order.replace(TO_SAY, "$1 ");
	const words = changedTo(letters);
	return words ? letters.replace(words, " ") : letters;
}

const sourceOf = (...looks: Look[]) => PATTERNS.filter(([look]) => looks.includes(look)).map(([, pattern]) => pattern.source).join("|");
const BESIDE = sourceOf("box", "outline", "shadow");
const COLOUR = sourceOf("colour");
const LETTERS = "(?<![\\p{L}\\p{N}])(?:titles?|texts?|letter(?:s|e|a)|words?|headings?|headlines?|captions?|titulos?|textos?|letras?|palabras?|titres?|textes?|lettres?|mots?|titol[oi]|test[oi]|parol[ae]|palavras?)(?![\\p{L}\\p{N}])|शीर्षक|टाइटल|टेक्स्ट|अक्षर|タイトル|文字|テキスト|标题|標題|文本";
/** "The outline of the title is ugly, make it black", "make the outline of the title black": the title itself became black (Qwen3 4B, 2026-12-31). */
const TOLD_OF_ANOTHER = `(?:(?:colou?rs?|color(?:es)?|couleurs?|colore|cor) (?:\\p{L}+ ){1,2})?(?<!\\b(?:remove|delete|without|no|off|lose|quita|sin|enleve|sans|togli|senza|tire|sem) (?:\\p{L}+ ){0,2})(?:${BESIDE})(?!\\s*(?:[,、，]|and|y|et)\\s*(?:${COLOUR}))(?: (?:of|on|around|behind|under|from|del?|en|du|sur|autour|derriere|d[aeio]l{0,2}[aeo]?|su|sul|dietro|d[ao]s?|n[ao]s?|atras) (?:\\p{L}+ ){0,3}?(?:${LETTERS}))?(?:(?!${LETTERS}|\\b(?:and|but|y|pero|et|mais|ma|e (?:fall|rendil|mettil|deix|faz|faca|muda)\\p{L}*)\\b|और|消し|外し|なく|हटा)[^]){1,45}?(?:${COLOUR})(?![\\sい色の的]*(?:${LETTERS}))`;
/** "A black box", "un contorno negro": that colour is not the letters'. */
const COLOUR_OF_ANOTHER = new RegExp(`(?:(?:${COLOUR})(?:\\s\\p{L}+)?[\\sいのな色的]*(?:${BESIDE})|(?:${BESIDE})\\s*(?:${COLOUR})|${TOLD_OF_ANOTHER})(?:\\s*(?:${COLOUR}))*`, "gu");

/** A change to the words themselves, put without new ones. */
const WORDING = new RegExp(
	[
		`(?<![\\p{L}\\p{N}])(?:${[
			"typos?|(?:mis)?spell\\w*|upper ?case|lower ?case|capital\\w*|caps|grammar|punctuation|exclamation|re-?word\\w*|re-?writ\\w*|re-?phras\\w*|wording|correct|say|says",
			"erratas?|ortografia|mayuscul\\w*|minuscul\\w*|corrige|reescrib\\w*|diga",
			"fautes?|coquilles?|orthographe|majuscul\\w*|corrigez?|reformul\\w*|dise",
			"refus[oi]|error[ei]|maiuscol\\w*|minuscol\\w*|corregg\\w*|riscriv\\w*|dica",
			"erros?|maiuscul\\w*|corrija|reescrev\\w*",
		].join("|")})(?![\\p{L}\\p{N}])`,
		"वर्तनी|स्पेलिंग|टाइपो|गलती|सुधार|誤字|大文字|小文字|直して|修正|書き直|错字|錯字|拼写|拼寫|大写|大寫|小写|小寫|改写|改寫|纠正|糾正",
	].join("|"),
	"u",
);

const A_KIND_OF_FONT = /\b(?:serif|sans|hand ?-?writ\w*|cursive|script|manuscrit\w*|montserrat|roboto|inter|arial|poppins|oswald|lato|raleway|playfair|bebas|anton|pacifico|caveat|helvetica|times|georgia|impact|lobster|nunito|merriweather|futura|verdana|noto)\b|手書き|手写|手寫/;
const SIZE_OF_THE_FONT =
	/\bfont ?-?size\b|\b(?:size|tamano|taille|dimension\w*|grandezza|tamanho) (?:of|de|del|della|dei|da|do|das) (?:(?:the|la|las|el|le|il) )?(?:fonts?|letters|fuentes?|letras?|polices?|caratter[ei]|fontes?)\b|字[体體]大小|字[号號]|フォントサイズ|文字サイズ|फ[ॉो]न्ट (?:का )?(?:साइज|आकार)/;
const ANOTHER_FONT =
	/\b(?:different|another|other|new|otra|nueva|autre|nouvelle|altro|nuovo|outra|nova|cooler|nicer|better)\b|\b(?:change|switch|swap|cambia|change[rz]|mude|troque)\b.*\b(?:fonts?|typefaces?|fuentes?|letras?|polices?|carattere|fontes?)\b|[换換]|不同|另|別の|違う|अलग|दूसर|बदल/;
/** "Make the font bigger" is a size. Shown the field of the font too, the model wrote five of them in it. */
const fontIsItsSize = (words: string): boolean => !A_KIND_OF_FONT.test(words) && (SIZE_OF_THE_FONT.test(words) || !ANOTHER_FONT.test(words));

/** One font: the first of "Montserrat', sans-serif, 'Bebas Neue'". */
export function oneFont(args: Record<string, unknown>): Record<string, unknown> {
	const { fontFamily, ...rest } = args;
	if (typeof fontFamily !== "string" || !/[,'"]/.test(fontFamily)) return args;
	const font = fontFamily.split(/[,'"]/).find((part) => part.trim())?.trim();
	return font ? { ...rest, fontFamily: font } : rest;
}

const HOW_THICK = /\b(?:thick\w*|thin\w*|wid\w*|width|narrow\w*|heav\w*|bold\w*|big\w*|small\w*|fat\w*|chunk\w*|size|px|pixels?|grues\w*|gros\w*|fin[oaes]*|delgad\w*|anch\w*|epai\w*|larg\w*|minc\w*|spess\w*|sottil\w*|espess\w*|grand\w*|\d+)\b|मोट|पतल|太|細|厚|粗|细|宽|寬/;
/** An outline with a colour alone, or a width of 0, is not drawn: it takes the width it has, or a twelfth of the letters. "Make the outline blue" says nothing of its width. */
export function withAWidth(args: Record<string, unknown>, now: Record<string, unknown> = {}, request = ""): Record<string, unknown> {
	const { strokeWidth, ...rest } = args;
	if (typeof args.strokeColor !== "string") return args;
	const written = Number(strokeWidth) > 0;
	if (now.strokeColor && Number(now.strokeWidth) > 0 && !(written && HOW_THICK.test(plain(request)))) return rest;
	return written ? args : { ...rest, strokeWidth: Math.max(2, Math.round(Number(now.fontSize ?? 48) / 12)) };
}

/** The fields of `tool` that the message leaves out, by name. */
export function looksNotAskedFor(tool: string, request: string): ReadonlySet<string> {
	const fields = FIELDS[tool];
	if (!fields) return new Set();
	const asked = new Set(looksIn(request));
	const there = tool === "editor_set_text";
	const wording = there && (WORDING.test(plain(request)) || (!QUOTES.test(request) && changedTo(plain(request)) !== undefined));
	const look = (Object.keys(fields) as Look[]).some((one) => asked.has(one));
	if (there && !looksIn(orderWords(request).replace(COLOUR_OF_ANOTHER, " ")).has("colour")) asked.delete("colour");
	if (asked.has("size") && fontIsItsSize(orderWords(request))) asked.delete("font");
	// With its own words in quotes, what else is said of a new title is about the title. Without quotes it may be those words.
	if (!look && !wording && (there || QUOTES.test(request)) && saysMore(request)) return new Set();
	const out = (Object.entries(fields) as Array<[Look, readonly string[]]>).flatMap(([one, names]) => (asked.has(one) ? [] : names));
	// "Make the title red": shown the field, the model wrote the words of another title in it.
	const onlyLooks = there && look && !wording && !QUOTES.test(request) && !saysAnything(plain(request).replace(LOOK_WORDS, " "));
	return new Set(onlyLooks ? [...out, "text"] : out);
}
