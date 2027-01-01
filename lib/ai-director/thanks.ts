/**
 * "The title is really big now, thanks", "Perfect!", "never mind": a message about a signed-in person's open video that
 * asks for nothing. A browser's model takes every message for an order: that one made the title twice as big (Qwen3 4B,
 * 2026-12-31). Every clause has to be thanks, praise, or, beside one of those, how something is now. "Thanks, the title
 * is upside down" and "… is red i want blue" ask for something.
 *
 * Pure. director-runtime.ts answers it.
 */

import { asAnOrder } from "./complaints";
import { ordersAnEdit, said } from "./phrasing";
import { plain } from "./translate-request";

const NOW = "now|ahora|asi|ya|maintenant|comme ca|ainsi|ora|adesso|cosi|agora|assim|ja";
const HOW_GOOD = [
	"perfect(?:ly)?|great|awesome|amazing|wonderful|excellent|fantastic|brilliant|beautiful|lovely|nice|cool|good|better|fine|gorgeous|superb",
	"perfect[oa]|genial|excelente|fantastic[oa]|estupendo|increible|buenisimo|precios[oa]|muy bien|bueno|mejor",
	"parfaite?|super|geniale?|excellente?|magnifique|impeccable|formidable|tres bien|c est bien|mieux",
	"perfett[oa]|ottim[oa]|fantastic[oa]|bellissim[oa]|eccellente|benissimo|magnific[oa]|splendid[oa]|molto bene|va bene|meglio",
	"perfeit[oa]|otim[oa]|incrivel|maravilhos[oa]|lind[oa]|legal|muito bom|muito bem|melhor",
].join("|");
const IT_IS = "(?:(?:it|that|this|they|these)(?: s| re| is| are| looks?| sounds?| works?)|looks?|sounds?|works|esta|queda|quedo|se ve|suena|es|c est|ca rend|ca sonne|est|e|sta|suona|ta|ficou|soa)";
const VERY = "(?:so|really|very|just|much|all|absolutely|pretty|muy|todo|tan|vraiment|tout|tres|davvero|molto|tutto|muito|tudo|bem)";
const OH = "(?:ok(?:ay)?|wow|oh|yes|yeah|and|so|si|oui|sim|vale|y|et|e)";

/** One clause after the other, without accents: thanks, or that it is good. */
const PLEASED = new RegExp(
	`^(?:${OH} )*(?:${[
		"(?:many |big )?(?:thanks?|thank you|thx|cheers)(?: (?:you|so much|very much|a lot|a million|a bunch|again|for (?:that|this|it|your help|the help|everything)|claude))*",
		"(?:muchas |muchisimas |mil )?gracias(?: por (?:todo|eso|la ayuda|tu ayuda))?",
		"(?:merci|mille mercis)(?: (?:beaucoup|bien|infiniment|a (?:toi|vous)|pour (?:tout|ca|ton aide|votre aide)))*",
		"(?:mille |tante )?grazie(?: (?:mille|tante|infinite|di tutto|per (?:tutto|l aiuto)))*",
		"(?:muito )?obrigad[oa](?: (?:por (?:tudo|isso)|pela ajuda))?|valeu",
		`(?:${IT_IS} (?:${VERY} )*)?(?:${HOW_GOOD})(?: (?:${NOW}|job|work|already|that way|like that|this way|trabajo|travail|lavoro|trabalho))*`,
		"(?:it|that|this) works(?: (?:now|well|great|fine|perfectly))*",
		"(?:i |we )?(?:(?:really|just|absolutely) )*(?:love|like) (?:it|this|that|them)(?: (?:now|so much|a lot))*",
		`me (?:gusta|encanta)(?: (?:mucho|${NOW}))*|j (?:adore|aime(?: (?:bien|beaucoup))?)(?: (?:ca|comme ca))?|mi piace(?: (?:molto|${NOW}))*|lo adoro|(?:eu )?(?:adorei|amei|gostei)(?: (?:muito|disso|${NOW}))*`,
		"(?:(?:बहुत|आपका) )*(?:धन्यवाद|शुक्रिया|थैंक्स|थैंक यू)",
		"(?:(?:यह|ये|अब|वाह|बहुत|एकदम|बिल्कुल) )*(?:बढिया|अच्छा|अच्छी|शानदार|परफेक्ट|कमाल|सही|सुंदर|मस्त)(?: (?:है|हैं|लग रहा है|लग रही है|हो गया|काम))*",
		"(?:どうも)?ありがとう(?:ございます|ございました)?|サンキュー|感謝(?:します)?",
		"(?:これで|とても|すごく|めっちゃ)*(?:完璧|最高|素晴らしい|すばらしい|いい(?:感じ|ね)|良い|素敵|バッチリ|ばっちり)(?:です|だ)?(?:ね|よ)*",
		"(?:非常|多)?(?:谢谢|謝謝|感谢|感謝|多谢|多謝)(?:你|您|啦|了)?",
		"(?:这样|這樣|现在|現在)?(?:很|太|非常|真)?(?:好|棒|完美|不错|不錯|漂亮|赞|讚)(?:了|啦|的|极了|極了)?|我?(?:很|太|非常)?(?:喜欢|喜歡)(?:了|这个|這個)?",
	].join("|")})$`,
	"u",
);
const NEVER_MIND = new RegExp(
	`^(?:${OH} |no |actually |oh |en realidad |en fait |na verdade )*(?:${[
		"never ?mind|nevermind|nvm|forget (?:it|about it|that)|leave it|cancel(?: (?:it|that))?|no thanks?(?: you)?|nothing(?: else)?|that s (?:all|it)|don t worry(?: about it)?|no need|skip it",
		"olvidal[oa]|olvida eso|no importa|dejal[oa](?: (?:asi|estar))?|nada(?: mas)?|cancela(?:l[oa])?|no hace falta|no gracias",
		"laisse(?: tomber)?|oublie(?:z)?(?: ca)?|tant pis|rien(?: d autre)?|annule(?: ca)?|pas grave|non merci|pas besoin",
		"lascia (?:stare|perdere)|non importa|fa niente|niente(?: altro)?|dimentica(?:lo)?|annulla|no grazie|non serve",
		"deixa (?:pra la|para la|quieto)|esquece(?: isso)?|nao importa|nada(?: mais)?|cancela(?: isso)?|nao precisa|nao obrigad[oa]",
		"(?:(?:कोई बात नही|कोई बात नहीं|रहने दो|रहने दीजिए|छोडो|छोड दो|जाने दो|कुछ नही|कुछ नहीं)(?: |$))+",
		"(?:やっぱり)?(?:いいです|いいや|大丈夫(?:です)?|結構です|気にしないで(?:ください)?|忘れて(?:ください)?|何でもない(?:です)?|なんでもない(?:です)?|不要です)",
		"算了(?:吧)?|没事(?:了|儿)?|沒事(?:了)?|不用(?:了|谢|謝)?|没关系|沒關係|当我没说|別管了|别管了|不需要了?",
	].join("|")})$`,
	"u",
);
/** "What can you do?": the model spoke of "using the IDs provided" (Qwen 3.5 4B, 2026-12-31). */
const WHAT_IT_CAN = new RegExp(
	`^(?:(?:hi|hello|hey|hola|salut|bonjour|ciao|ola|so|and|ok(?:ay)?|नमस्ते|こんにちは|你好|您好) ?)*(?:${[
		"what (?:all |else |exactly )?(?:can|could) (?:you|i|we) (?:do|make|help(?: me)?(?: with)?|change|edit|ask(?: you)?(?: for| to do)?|tell you(?: to do)?|say(?: to you)?)(?: (?:for me|here|with (?:this|my|the) video|in here|to do))*",
		"what (?:are you (?:able|capable) (?:to do|of)|do you do|is it you do|can this(?: thing| chat| ai| director)? do|does this(?: thing| chat| ai| director)? do)|how (?:can|do) you help(?: me)?(?: (?:here|with (?:this|my|the) video))?|who are you(?: and what can you do)?",
		"(?:que|en que|con que|como|de que) (?:(?:me|te|nos) )?(?:puedes?|sabes?|puedo|podes|eres capaz de)(?: (?:hacer(?: por mi)?|ayudar(?:me|nos)?|cambiar|pedir(?:te)?))*(?: (?:aqui|con (?:este|mi|el) video))?",
		"(?:que|qu est ce que|comment|en quoi|qu) ?(?:tu |vous )?(?:peux|pouvez|sais|savez)(?: (?:tu|vous))?(?: (?:faire(?: pour moi)?|m aider|modifier))*(?: (?:ici|avec (?:cette|ma|la) video))?|que puis je (?:te|vous) demander",
		"(?:che cosa|cosa|che|come) (?:mi )?(?:puoi|sai|posso)(?: (?:fare(?: per me)?|aiutarmi|chiederti|modificare))*(?: (?:qui|con (?:questo|il mio|il) video))?",
		"(?:o que|que|como|em que) (?:(?:voce|tu) )?(?:me )?(?:pode|podes|consegue|consegues|sabe|sabes|posso)(?: (?:fazer(?: por mim)?|me ajudar|ajudar|mudar|pedir))*(?: (?:aqui|com (?:este|meu|o) video))?",
		"(?:आप|तुम|तू)?(?: ?(?:मेरे लिए|यहाँ|यहां|मेरी))? ?क्या(?: क्या)? ?(?:मदद )?(?:कर|बदल) ?(?:सकत\\S*|लेत\\S*)(?: (?:हैं|हो|है))?",
		"(?:あなたは|君は|ここで|ここでは|これで)?(?:何|なに)(?:が|を)?(?:でき(?:る|ます)(?:の|ん(?:です)?)?|してくれ(?:る|ます)(?:の)?|頼め(?:る|ます))(?:か|の)?",
		"(?:你|您)?(?:都)?(?:能|可以|会|會)(?:帮我|幫我|为我|為我)?(?:做|干|改|帮我做|幫我做)(?:些|点|點)?(?:什么|什麼|啥|哪些(?:事|事情)?)(?:呢|呀|啊)?|(?:你|您)(?:都)?(?:会|會)(?:什么|什麼|啥)|你有(?:什么|什麼|哪些)(?:功能|用)",
	].join("|")})$`,
	"u",
);
/** It asks what can be asked for. Its answer is a text of the app, with orders that work. */
export const asksWhatItCan = (request: string): boolean => WHAT_IT_CAN.test(plain(request).replace(/[’'-]/g, " ").replace(/[^\p{L}\p{M}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim());

const SAYS_NOW = /(?<![\p{L}])(?:now|already|finally|better|ahora|ya|por fin|maintenant|enfin|deja|ora|adesso|finalmente|gia|agora|ja)(?![\p{L}])/u;
/** "Thanks, the title is really big" can be praise and a complaint: a model made it twice as big. */
const MORE_OR_LESS = /\b(?:big|bigger|large|larger|huge|small|smaller|tiny|loud|louder|quiet|quieter|fast|faster|slow|slower|bright|brighter|dark|darker|long|longer|short|shorter|grande|pequen[oa]|alt[oa]|baj[oa]|rapid[oa]|lent[oa]|clar[oa]|oscur[oa]|larg[oa]|cort[oa]|grand|petit|petite|fort|faible|rapide|clair|sombre|long|court|piccol[oa]|forte|veloce|chiar[oa]|scur[oa]|lung[oa]|escur[oa]|curt[oa])\b/;
/** "The title is really big now". */
const HOW_IT_IS =
	/^(?:(?:now|and|ahora|maintenant|ora|agora) )?(?:the|my|our|this|that|these|those|it|they|el|la|los|las|mi|le|les|l|mon|ma|mes|il|lo|i|gli|mio|mia|o|a|os|as|meu|minha)(?: [\p{L}\p{N}]+){0,4} (?:is|are|s|re|looks?|sounds?|es|esta|son|estan|se (?:ve|ven|oye)|est|sont|e|sono|sao|estao)(?: [\p{L}\p{N}]+){1,5}$/u;
/** Then something is wrong with it, or is to be another way. */
const NOT_WELL =
	/\b(?:please|want|wish|prefer\w*|rather|would like|por favor|quier[oa]|quisiera|prefier[oa]|veux|voudrais|voglio|vorrei|preferisco|per favore|quero|queria|prefiro|plait|upside|mis\w+|typos?|cut|cropped|cover\w*|hid\w+|unreadable|illegible|crooked|ugly|weird|strange|bad|worse|invisible|block\w*|over|under|behind|outside|al reves|mal escrit[oa]|tap\w+|cortad[oa]|encima|torcid[oa]|fe[oa]|a l envers|mal ecrite?|coupee?|cache\w*|sur|laide?|capovolt[oa]|sbagliat[oa]|taglat[oa]|copr\w*|sopra|storto|brutt[oa]|de cabeca|errad[oa]|tortos?|too|not|t|no|never|still|missing|wrong|gone|off|broken|hard|difficult|barely|hardly|nothing|should|must|needs?|could|would|supposed|instead|but|than|only|black|empty|demasiad\w*|nunca|sin|sigue|falta\w*|mal|pas|jamais|trop|encore|toujours|manque\w*|non|troppo|ancora|manca\w*|male|nao|ainda|demais|so)\b/;

/** "अब टाइटल बड़ा है", "タイトルが大きくなりました", "标题变大了", and what is no praise there. */
const IS_SO_NOW = /^(?:अब|अभी) .{1,40} (?:है|हैं|गया|गई|गए)$|^(?:今は?|もう|これで)?.{1,14}[がはも].{1,10}(?:く|に)な(?:りました|った|ってます|っています)(?:ね|よ)?$|^(?:现在|現在)?.{1,10}(?:变|變).{1,4}了$/u;
const NOT_WELL_THERE = /नही|गलत|ज्यादा|चाहिए|लेकिन|मगर|गायब|कट|すぎ|ない|まだ|もっと|ほしい|欲しい|ください|見え|変に|消え|不|没|沒|太|还|還|但|应该|應該|想|请|請|错|錯/u;
/** "Thanks the title is bigger now", with no comma. */
const THANKS_BEFORE = /^(?:thanks(?: a lot| so much)?|thank you(?: so much| very much)?|gracias|merci(?: beaucoup)?|grazie(?: mille)?|obrigad[oa]|धन्यवाद|शुक्रिया|ありがとう(?:ございます)?|谢谢你?|謝謝你?) ?(?=\S)/u;

/** `before`: the last thing the Director said. "Perfect" behind a question is the answer to it. */
export function asksForNothing(message: string, before = ""): boolean {
	if (/[?？]\s*$/.test(message.trim()) || said(message) !== message) return false;
	const clauses = plain(message.normalize("NFKC"))
		.replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, " ")
		.replace(/\bblack and white\b/g, "grey")
		.split(/[.,;:!?¡¿()।。、！，\n]+|\s[-–—]\s/u)
		.map((clause) => clause.replace(/['’]/g, " ").replace(/\s+/g, " ").trim())
		.filter(Boolean);
	const pleased = (clause: string) => PLEASED.test(clause) || NEVER_MIND.test(clause);
	if (clauses.some((clause) => NEVER_MIND.test(clause)) && clauses.every(pleased)) return true;
	if (/[?？]\s*$/.test(before.trim()) || !clauses.some((clause) => PLEASED.test(clause) || THANKS_BEFORE.test(clause)) || ordersAnEdit(message) || asAnOrder(message)) return false;
	const isWell = (clause: string) => (HOW_IT_IS.test(clause) && !NOT_WELL.test(clause) && (SAYS_NOW.test(clause) || MORE_OR_LESS.test(clause))) || (IS_SO_NOW.test(clause) && !NOT_WELL_THERE.test(clause));
	return clauses.every((clause) => pleased(clause) || isWell(clause) || (THANKS_BEFORE.test(clause) && isWell(clause.replace(THANKS_BEFORE, ""))));
}
