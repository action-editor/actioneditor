/**
 * How a message is put: an order, an order in the asking form, or a question
 * about how something is done. English word rules without imports, shared by the
 * sorting (intent.ts), the slideshow shortcut (slide-deck.ts) and the look at
 * the canvas (canvas-look.ts). They only settle what the words make plain; the
 * rest goes to the model.
 *
 * The two readings that went wrong before: "Can you make the title red?" was
 * answered with an explanation, and "How do I delete a clip?" could start an
 * edit because it holds the words of one.
 */

/** Before the real start: "Hey, …", "ok so …", "and now …". */
const LEAD_IN = "(?:(?:hey|hi|hello|ok|okay|so|and|but|then|now|also)\\b[,!]?\\s+)*";

/** "Can you …", "Could you please …", "Can we …", at the start or after a remark. */
const POLITE = new RegExp(
	`(^|[,.;!?]\\s*)${LEAD_IN}(?:please\\s+)?(?:(?:can|could|will|would)\\s+you|(?:can|could)\\s+we)\\s+(?:(?:please|kindly|just|also|now|then|maybe)\\s+)*`,
	"i",
);
/** About something in particular: "the title", "some music", "a logo". */
const IN_PARTICULAR =
	/\b(please|the|this|that|these|those|it|its|them|my|our|her|his|their|some|all|every|each|both|another|an?)\b|\b(add|put) (captions|subtitles|text|music|sound)\b/i;
/** About such things in general: "captions to a video", "translate videos". */
const IN_GENERAL =
	/\b(to|on|from|in|into|for|of|with) (an?|any|other) (\w+ )?(video|clip|file|photo|picture|image|project)s?\b|(?<!\b(the|my|our|her|his|their|these|those|all|both|two|three) (\w+ )?)\b(videos|files|photos|pictures|images|projects)\b/i;

/**
 * "Can you make the title red?" as the order it is: "make the title red". Null
 * when the message asks what can be done at all ("Can you translate videos?"),
 * or is not put that way.
 */
export function politeOrder(text: string): string | null {
	const asked = POLITE.exec(text);
	if (!asked) return null;
	const order = text.slice(asked.index + asked[0].length);
	if (!IN_PARTICULAR.test(order) || (IN_GENERAL.test(order) && !/\bplease\b/i.test(text))) return null;
	return `${text.slice(0, asked.index)}${asked[1]}${order}`.replace(/\s*\?\s*$/, "").trim() || null;
}

const ORDER_VERBS =
	"change|set|make|create|add|remove|delete|move|swap|replace|rename|trim|split|cut|crop|put|write|translate|turn|mute|fade|hide|blur";
/** An order from its first word, whatever follows: "Add a text that says how to bake bread". */
const ORDER_FIRST = new RegExp(`^${LEAD_IN}(?:(?:please|just)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");
/** One in the next sentence: "Is the title too small? Make it bigger". */
const ORDER_NEXT = new RegExp(`[.;!?]\\s+(?:(?:and|then|so|please|just|if so,?)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");
/** The same, or behind a condition: "When the music starts, add a title". */
const ORDER_AFTER = new RegExp(ORDER_NEXT.source.replace("[.;!?]", "[,.;!?]"), "i");
/** Put like a question, and none: "How about a red title?", "Why don't you add music", "Do a crossfade". */
const SUGGESTS = /^(?:(?:how|what) about|why (?:not|don'?t (?:you|we)))\b|^do\b(?!.*\?\s*$)/i;
/** How something is done: "How do I …", "Where do I …", "Is there a way to …", "Can I …", "Tell me how to …". */
const ASKS_HOW = new RegExp(
	`^${LEAD_IN}(?:please\\s+)?(?:${[
		// Not "How does the title look?". Not a title for a video either: "How to tie a tie, as a slideshow".
		"how (?:do|does|can|could|should|would)\\b(?!.*\\blooks?\\b)",
		"where (?:do|can|could|should|would) (?:i|we)\\b",
		"how to\\b(?!.*[,:;–—-]\\s*.*\\b(?:slide ?shows?|slides?|deck|video|reel|short)s?\\b)",
		"is there an?y? (?:\\w+ )?way\\b",
		"what(?:'s| is) the (?:\\w+ )?way\\b",
		"(?:may|should) i\\b",
		// "Can I get a slideshow about our prices?" orders one.
		"(?:can|could) i\\b(?! (?:please )?(?:get|have)\\b)",
		"(?:tell|show|teach) me how\\b(?! (?:long|many|much|big|large|small|loud|fast|slow|old|often|it looks)\\b)",
		"explain how\\b",
		"i(?:'m| am|'ve been| was)? (?:wondering|(?:don'?t|do not) (?:know|understand|see)|(?:want|need) to (?:know|learn|understand)|(?:would|'d) like to (?:know|learn|understand)) how\\b",
	].join("|")})`,
	"i",
);
/**
 * "How do I …" in the app's other languages. "Como" and "come" also mean "as" ("Como título pon Hola"): there the
 * question mark decides. Not "怎么样" or "怎么没有声音", which ask how something is, or why.
 */
const ASKS_HOW_ELSEWHERE =
	/^[¿\s]*(?:(?:hola|oye|bonjour|salut|ciao|ol[aá]|oi)[,!]?\s+)?[¿\s]*(?:cómo\b|comment\b(?! (?:on|out)\b)|com[oe]\b(?=.*\?\s*$))|कैसे(?!\s*दिख)|どうやって|どうすれば|どのように|(?:には|(?:方法|やり方)(?:は|を教えて(?:ください|下さい)?)?)\s*[?？]\s*$|怎[么麼](?![样樣看没沒不会會])|如何(?!\s*[？?。]?\s*$)/iu;
/** Words the person quotes say nothing about what they want: a title can read "How to bake bread". */
export const QUOTED = /["“„«「『][^"”“»」』]*["”“»」』]/g;

export function said(text: string): string {
	return text.replace(QUOTED, " ").trim();
}

/** Before and behind an order, of `saidWords` (translate-request.ts). */
export const PLEASE = "^\\W*(?:(?:please|now|then|and|also|just|ok(?:ay)?|can you|could you|por favor|per favore|s il (?:te|vous) plait) )*";
export const PLEASE_AFTER = "(?: (?:please|por favor|per favore|s il (?:te|vous) plait))?";

/** The message tells the app to do something, also behind a question or a condition. */
export function givesOrder(text: string): boolean {
	const words = said(text);
	return ORDER_FIRST.test(words) || ORDER_AFTER.test(words) || SUGGESTS.test(words);
}

const ORDER_WITHIN = new RegExp(`\\b(?:and|then|so|or)\\s+(?:(?:then|please|just|also)\\s+)*(?:${ORDER_VERBS})\\b(?! (?:off|out)\\b)`, "i");

/** The same, or in the middle of a sentence: "Check if the title covers her face and move it if so". */
export function givesOrderAnywhere(text: string): boolean {
	return givesOrder(text) || ORDER_WITHIN.test(said(text));
}

/**
 * An order to change something in the app's other languages, by its verb: the first word in Spanish, French, Italian
 * and Portuguese, the last in Hindi and Japanese, either end in Chinese. "Make" and "create" are not among them where
 * they also start a new video ("Crea un vídeo", "做一个视频").
 */
const ORDER_ELSEWHERE = new RegExp(
	[
		`^[¡\\s]*(?:(?:hola|oye|bonjour|salut|ciao|ol[aá]|oi|por favor|s'il (?:te|vous) pla[iî]t|per favore)[,!]?\\s+)*(?:${[
			"pon(?:me|le|lo|la)?|poner|haz(?:lo|la|me)?|añade|agrega|quita|borra|elimina|cambia|mueve|corta|recorta|acorta|alarga|divide|gira|sube|baja|silencia|duplica|acelera|ralentiza|escribe|oculta|desenfoca|refleja|voltea|invierte",
			"mets|mettez|rends|ajoute[zr]?|supprime[zr]?|enl[eè]ve[zr]?|change[zr]?|d[eé]place[zr]?|coupe[zr]?|raccourci[st]|rallonge|allonge|divise|tourne|monte(?! une? )|baisse|dupliqu(?:e|ez)|acc[eé]l[eè]re|ralentis|[eé]cris|masque|cache|floute|agrandis|r[eé]duis|retourne|inverse",
			"metti|rendi|aggiungi|elimina|cancella|togli|rimuovi|cambia|sposta|taglia|accorcia|allunga|dividi|ruota|alza|abbassa|silenzia|duplica|velocizza|accelera|rallenta|scrivi|nascondi|sfoca|ingrandisci|rimpicciolisci|specchia|capovolgi|ribalta|inverti",
			"coloque|coloca|ponha|deixe|adicione|remova|apague|exclua|tire|mude|mova|corte|encurte|alongue|divida|gire|aumente|diminua|abaixe|silencie|duplique|acelere|desacelere|escreva|esconda|desfoque|espelhe|espelha|vire|inverta",
		].join("|")})(?![\\p{L}\\p{M}])`,
		// नया वीडियो बनाओ starts a new one, so बनाओ is not here.
		"(?:जोड़|हटा|मिटा|बदल|काट|कर|कर दे|लगा|डाल|रख|घुमा|बढ़ा|घटा|छिपा|लिख)(?:ो|ओ|ें|एं|एँ|िए|इए|िये|इये| दो| दें| दीजिए)\\s*[।.!]*\\s*$",
		"(?:して|消して|変えて|入れて|付けて|つけて|加えて|切って|動かして|移して|伸ばして|縮めて|上げて|下げて|大きく|小さく|速く|遅く|外して|書いて|隠して)(?:ください|下さい|ほしい|欲しい|くれ)?\\s*[。！!]*\\s*$",
		"^(?:请|請|帮我|幫我|麻烦|麻煩)*(?:把|将|將|给|給|让|讓|添加|新增|加上?|删除|刪除|删掉|刪掉|去掉|移除|移动|移動|缩短|縮短|延长|延長|裁剪|剪切|剪掉|分割|旋转|旋轉|复制|複製|隐藏|隱藏|调整?|調整?|放大|缩小|縮小|改)",
	].join("|"),
	"iu",
);
/** Asked, explained, posted, or cut out of a recording: "这个标题改成红色好吗？", "字幕の付け方を説明して", "Corta clips de la entrevista". */
const NOT_AN_EDIT = new RegExp(
	[
		"[?？]|[吗嗎]\\s*[。.]?$|ますか|ですか|説明して|確認して|案内して|[给給让讓]我|解释|解釋",
		"\\b(?:instagram|tiktok|youtube|facebook|linkedin|threads|pinterest)\\b|承認|投稿|公開|予約|发布|發佈|批准|上传|上傳|分享|पोस्ट|पब्लिश|अप्रूव|मंज़ूर|शेड्यूल",
		"\\b(?:mejor(?:es)?|meilleure?s?|miglior[ie]|melhor(?:es)?)\\b|सबसे अच्छ|ベスト|見どころ|精彩|最好的",
		"\\b(?:corta|coupe[zr]?|taglia|corte)\\s+(?!(?:el|la|los|las|le|les|il|lo|i|gli|o|a|os|as|ce|cette|ces|este|esta|mi|mis|mon|ma|mes|meu|minha)\\b|l['’])",
	].join("|"),
	"iu",
);

/** "Quitar el título", "Supprimer le titre": an order in the infinitive, about something in particular. */
const ORDER_INFINITIVE = new RegExp(
	`^(?:${[
		"(?:quitar|borrar|eliminar|poner|hacer|dejar|añadir|agregar|cambiar|mover|cortar|recortar|acortar|alargar|dividir|girar|subir|bajar|silenciar|duplicar|copiar|acelerar|ralentizar|escribir|ocultar|desenfocar|reflejar|voltear|invertir|aumentar|reducir|agrandar|centrar|aclarar|oscurecer|congelar|reemplazar|sustituir|intercambiar)(?:me)?",
		"(?:mettre|rendre|laisser|ajouter|supprimer|enlever|retirer|changer|d[eé]placer|couper|raccourcir|rallonger|allonger|diviser|tourner|monter|baisser|augmenter|dupliquer|copier|acc[eé]l[eé]rer|ralentir|[eé]crire|masquer|cacher|flouter|agrandir|r[eé]duire|retourner|inverser|centrer|[eé]claircir|assombrir|remplacer|[eé]changer)",
		"(?:mettere|rendere|fare|lasciare|aggiungere|eliminare|cancellare|togliere|rimuovere|cambiare|spostare|tagliare|accorciare|allungare|dividere|ruotare|alzare|abbassare|aumentare|ridurre|silenziare|duplicare|copiare|velocizzare|accelerare|rallentare|scrivere|nascondere|sfocare|ingrandire|rimpicciolire|specchiare|capovolgere|ribaltare|invertire|centrare|schiarire|scurire|sostituire|scambiare)",
		"(?:colocar|p[oô]r|deixar|fazer|adicionar|remover|apagar|excluir|tirar|mudar|trocar|mover|cortar|encurtar|alongar|dividir|girar|aumentar|diminuir|abaixar|baixar|silenciar|duplicar|copiar|acelerar|desacelerar|escrever|esconder|ocultar|desfocar|espelhar|virar|inverter|centralizar|clarear|escurecer|substituir)",
	].join("|")})\\s+(?:(?:el|la|los|las|le|les|il|lo|i|gli|o|a|os|as|este|esta|estos|estas|ce|cet|cette|ces|quest[oaie]|ess[ea]s?|mi|mis|mon|ma|mes|mio|mia|meu|minha|tod[oa]s?|tous|toutes|tutt[oaie]|ambos|más|plus|più|mais)\\b|(?:l|quest|tutt)['’]|subt[ií]tulos|sous-titres|sottotitoli|legendas|m[uú]sica|musique|musica)`,
	"iu",
);

/** "Siléncialo", "fallo nero": with the word for it on the verb. "Muda a cor": as it is said in Brazil. */
const ORDER_WITH_IT = new RegExp(
	`^[¡\\s]*(?:(?:por favor|per favore)[,!]?\\s+)?(?:${[
		"(?:pon|haz|añade|agrega|qu[ií]ta|b[oó]rra|el[ií]mina|c[aá]mbia|mu[eé]ve|c[oó]rta|rec[oó]rta|ac[oó]rta|al[aá]rga|g[ií]ra|s[uú]be|b[aá]ja|sil[eé]ncia|dupl[ií]ca|acel[eé]ra|ralent[ií]za|oc[uú]lta|volt[eé]a|invi[eé]rte)(?:me)?l[oa]s?",
		"(?:metti|rendi|elimina|cancella|togli|rimuovi|cambia|sposta|taglia|accorcia|allunga|ruota|alza|abbassa|silenzia|duplica|velocizza|rallenta|nascondi|sfoca|ingrandisci|specchia|inverti|fal)l[oaie]",
		"(?:muda|tira|bota|remove|apaga|exclui|gira|aumenta|diminui|abaixa)(?=\\s+(?:o|a|os|as|el[ea]s?|isso|ess[ea]s?|est[ea]s?|meu|minha)(?![\\p{L}\\p{M}]))",
	].join("|")})(?![\\p{L}\\p{M}])`,
	"iu",
);

/** The same as `givesOrder` in the app's other languages, for a change to what is there. */
export function givesOrderElsewhere(text: string): boolean {
	const words = said(text.normalize("NFC"));
	return (ORDER_ELSEWHERE.test(words) || ORDER_WITH_IT.test(words) || ORDER_INFINITIVE.test(words)) && !NOT_AN_EDIT.test(words);
}

/** "¿Puedes …?", "Peux-tu …?", "Puoi …?", "Você pode …?", in front of an infinitive. */
const CAN_YOU =
	/^[¿¡\s]*(?:(?:hola|oye|bonjour|salut|ciao|ol[aá]|oi|por favor|s['’]il (?:te|vous) pla[iî]t|per favore)[,!]?\s+)*(?:(?:me |nos )?(?:puedes?|podr[ií]as?)|(?:est-ce que )?(?:tu (?:peux|pourrais)|vous (?:pouvez|pourriez))|(?:peux|pourrais)-tu|(?:pouvez|pourriez)-vous|(?:mi )?(?:puoi|potresti|può|potrebbe)|(?:voc[eê] |tu )?pode(?:s|ria|rias)?),?\s+(?:(?:por favor|s['’]il (?:te|vous) pla[iî]t|per favore),?\s+)?/iu;
/** "…してもらえますか？": a request behind the order. */
const WOULD_YOU = /(?<=[てで])(?:もらえ|くれ|いただけ|頂け)(?:ます|ません|る)?(?:でしょう)?か?[なね]?\s*[?？。]*$/u;
/** "能把标题删掉吗？", "你能不能…", "把…好吗？": asked in front, behind, or both. */
const COULD_YOU = /^(?=.*(?:[吗嗎]|好不好)\s*[?？。]*$|(?:请问|請問)?[你您]?(?:能不能|可不可以|能否|可否|麻烦|麻煩))(?:请问|請問)?[你您]?(?:能不能|可不可以|能否|可否|可以|能|麻烦你?|麻煩你?)?[请請]?(?:[帮幫][我忙])?(?=[把将將给給让讓]|添加|加上?|[删刪]除|去掉|移除|移[动動]|[缩縮]短|延[长長]|分割|旋[转轉]|[复複][制製]|放大|[缩縮]小)(.+?)(?:(?:好|可以|行)?[吗嗎]|好不好)?\s*[?？。]*$/u;
/** "क्या आप शीर्षक हटा सकते हैं?" */
const CAN_YOU_BEHIND = /^(?:क्या\s+)?(?:(?:आप|तुम)\s+)?(.+?\s(?:जोड़|हटा|मिटा|बदल|काट|कर|लगा|डाल|रख|घुमा|बढ़ा|घटा|छिपा|लिख))\s+सक(?:ते|ती|ता)(?:\s+(?:हैं|हो|है))?\s*[?।]*$/u;

/** Whether it can be done at all: "añadir subtítulos a un video", "traducir videos". */
const IN_GENERAL_ELSEWHERE =
	/(?<![\p{L}])(?:una?|une|uno|uma?) (?:v[ií]deo|vid[eé]o|clipe?)(?![\p{L}])|(?<![\p{L}])(?<!(?:los|mis|estos|esos|les|mes|ces|i|miei|questi|os|meus|esses|estes) )(?:v[ií]deos|vid[eé]os)(?![\p{L}])/iu;

/** `politeOrder` in the app's other languages: "¿Puedes quitar el título?" is "quitar el título". Qwen3 4B answered that yes, it can (2026-12-30). */
export function politeOrderElsewhere(text: string): string | null {
	const asked = text.normalize("NFC").trim();
	if (IN_GENERAL_ELSEWHERE.test(asked)) return null;
	const order = CAN_YOU.test(asked)
		? asked.replace(CAN_YOU, "").replace(/\s*\?\s*$/, "")
		: WOULD_YOU.test(asked)
			? asked.replace(WOULD_YOU, "")
			: COULD_YOU.test(asked)
				? (COULD_YOU.exec(asked)?.[1] ?? "")
				: CAN_YOU_BEHIND.test(asked)
					? `${CAN_YOU_BEHIND.exec(asked)?.[1]} दो`
					: "";
	return order.trim() || null;
}

/** Orders beside those that `givesOrder` knows; about a video that is open they can only mean that one. */
const ORDERS_HERE =
	/^\W*(?:(?:please|now|then|ok(?:ay)?|and|also)\W+)*(?:undo|redo|duplicate|copy|cut|fix|correct|draw|lower|raise|use|bring|get rid of|take (?:the|its?|my|away|out|off)|let|give|play|export|save|resize|rotate|tilt|flip|mirror|shrink|enlarge|shorten|lengthen|extend|slow|speed|zoom|animate|cent(?:er|re)|align|brighten|darken|sharpen|stretch|reverse|freeze|insert|place|unmute|show|highlight|underline|colou?r|paint|turn|switch|fade)\b(?!.*\?\s*$)/i;

/** "Oscurece los clips", "Assombris la vidéo": the looks, by their own verbs. */
const LOOKS_ELSEWHERE =
	/^[^\p{L}]*(?:(?:oscurec(?:e|er|elo|ela)|aclar(?:a|ar|alo|ala)|ilumin(?:a|ar|alo|ala|e)|enfoc(?:a|ar)|satura|desatura|difumin(?:a|ar))|(?:assombri[st]|assombrissez|[eé]clairci[st]|[eé]claircissez|[eé]claire[zr]?|sature|d[eé]sature)|(?:scurisci(?:lo|la)?|scurire|schiarisci(?:lo|la)?|schiarire|illumina)|(?:escure[cç]a|escurece[r]?|clarei[ae]|clarear|desature))(?![\p{L}\p{M}])(?!.*\?\s*$)/iu;

/** An order to change the video that is open, in any of the app's languages. */
export const ordersAnEdit = (text: string): boolean => givesOrder(text) || givesOrderElsewhere(text) || ORDERS_HERE.test(text) || LOOKS_ELSEWHERE.test(text);

/** A question by its word for what, how many, where, when or why, in the app's other languages. */
const ASKS_ELSEWHERE = new RegExp(
	[
		`^[¿\\s]*(?:(?:y|et|e)\\s+)?(?:${[
			"cu[aá]nt[oa]s?|cu[aá]l(?:es)?|qu[eé] (?:color|tamaño|letra|fuente|duraci[oó]n|hay|dice)|(?:de|por) qu[eé]|d[oó]nde|cu[aá]ndo|qui[eé]n",
			"combien|quel(?:le)?s?|o[uù] (?:est|sont)|quand|pourquoi|qui (?:est|parle)|qu['’]est-ce",
			"quant[oiae]|quanti|qual[ei]?|qual['’]|dov['’]?[eè]|quando|perch[eé]|chi (?:è|parla)|che (?:colore|carattere|dimensione)",
			"quant[oa]s?|quais|onde|por qu[eê]|quem|que (?:cor|fonte|tamanho)",
		].join("|")})(?![\\p{L}\\p{M}])`,
		"कितन|कौन[ -]?स|कहाँ|कहां|क्यों|क्या है",
		"(?:何|いくつ|いくら|どこ|どの|どれ|いつ|なぜ|誰|長さ|色|数).*(?:か|[？?])\\s*[。]?$",
		"多长|多長|多少|几个|幾個|什么|什麼|哪个|哪個|哪里|哪裡|为什么|為什麼|多大|多久|谁|誰",
	].join("|"),
	"iu",
);
/** "¿Puedes …?", "Peux-tu …", "できますか": an order in the asking form, or a question. The model decides. */
const MAY_ORDER =
	/\b(?:pued[eo]s?|podr[ií]as?|peu[xt]|pouvez|pourr(?:ais|iez)|puoi|pu[oò]|potresti|pod(?:e|es|eria|ia))\b|सकत|できますか|くれ|もらえ|能不能|[能可][以]?把|可以(?:请|請|帮|幫)/iu;

/** The message asks about what is there, in another language than English, and nothing else. */
export function asksElsewhere(text: string): boolean {
	const words = said(text.normalize("NFC"));
	return ASKS_ELSEWHERE.test(words) && !MAY_ORDER.test(words) && !/[.!?。！？]\s*[\p{L}]/u.test(words);
}

const ASKS_FIRST =
	/^\W*(?:(?:please|so|and|ok(?:ay)?|hey|hi|hello)\W+)*(?:what|which|who|whose|how|when|where|why|is|are|was|were|does|do|did|has|have(?! (?:the|my|our|this|that|these|those|it|them) (?!.*\b(?:been|gone|got|changed|moved)\b))|had|can|could(?! (?:use|do with)\b)|will|would|should|any|tell|describe|summari[sz]e|list|explain|count|check|name|read)\b|^[¿¡\s]*(?:d[ií]me|dis-moi|dites-moi|dimmi|(?:me )?(?:diga|fal[ae])|describe|d[eé]cris|descrivi|descreva|resume|r[eé]sume|riassumi|resuma)(?![\p{L}])|बता(?:ओ|इए|एं|एँ|ना)|教えて|告[诉訴]我|描述|列出/iu;
/**
 * Put as a question, or as the wish to be told something. An order that a model took for a question is neither: for
 * "Make it better" it listed what is on the timeline (Qwen3 4B, 2026-12-30).
 */
export function asksSomething(text: string): boolean {
	const words = said(text.normalize("NFC"));
	return /[?？]|[吗嗎呢]\s*[。.]?$/.test(words) || ASKS_FIRST.test(words) || asksElsewhere(text);
}

/** The message asks how something is done and orders nothing: it is answered in words. */
export function asksHow(text: string): boolean {
	const words = said(text);
	return (ASKS_HOW.test(words) || ASKS_HOW_ELSEWHERE.test(words)) && !ORDER_NEXT.test(words);
}

const OF_THE_APP =
	/\b(?:buttons?|menus?|panels?|tabs?|sections?|settings?|shortcuts?|walkthroughs?|inspector|toolbar|pipelines?|the app|action editor)\b|\bwhat(?:'s| is| are) (?:an? |the difference\b)|\bwhat does\b.*\b(?:do|mean)\b/i;

/** A question about the app and not about a video: "Where is the export button?", "What is a merge field?" */
export function asksAboutTheApp(text: string): boolean {
	return OF_THE_APP.test(said(text));
}
