/**
 * Which of the languages the translation models know a text is in, or "" when that is not certain.
 *
 * For a translation that is paid for: those models have to be told the language, and a wrong one gives a text that
 * makes no sense. So it does not guess, as detectScriptLang does, and it reads a line of a few words, for which
 * clearScriptLang (both in lib/speech/script-lang.ts) has too little to go by.
 */

/** Words these languages are full of. One that several of them have says nothing between those, so it has to be in the list of each. */
const COMMON: Record<string, string> = {
	en: "the and you your to of a in is it it' for on with that that' this these are we we' be have has our at from or will can can' not as if what what' when how why where my me so do does don' doesn' isn' didn' won' i i' ll ve just get got all out up by per plus now about was were an he he' she she' his her they they' them their there there' here here' who who' which would could should been no non yes hello hi hey thanks thank please new more than then one two any some need want know see come call again back before after over under only make week day day' days best first into every each its let' check click reply how' much price email message service information question help support offer comment home team video work people use used free today tomorrow tonight morning soon learn find watch available still yet next last year years good great other",
	es: "¿ ¡ sé el la los las de que y e a en un una uno unas unos dos es por con para del al se su sus no lo le les como más pero está están estás esté este esta esto estos estas ese esa eso tu tus te ti usted ustedes nosotros nuestro nuestra nuestros nuestras nos muy ya si sí hay ser son fue era cuando también porque qué cómo quién dónde cuál cuánto cuánta hola gracias favor hoy mañana ahora aquí nuevo nueva nuevos nuevas todo toda todos todas hacer puede puedes pueden tiene tienes tienen tenemos quiero quieres queremos mi mis me sin sobre hasta desde entre cada o u día días semana mes meses año años he ha has han haz antes después solo sólo bien bueno buenos buena buenas señor señora así aún luego vez nada otra otro da van cuesta precio cita correo dirección enviar mensaje información servicio oferta negocio casa gran grande trabajo equipo gente gratis venta comprar llamar llámanos confirmar reunión horas noche tarde pronto gustaría ayuda pregunta mira aprende encuentra disponible video vídeo clic haga",
	fr: "le la l' les de d' des du et en un une est sont dans pour pas que qu' qui ne n' vous votre vos nous notre nos je j' tu il elle ils on ce c' cette ces cet mais avec sur au aux à plus non par se s' sa son ses mon ma mes m' me ton ta tes t' te leur leurs être avoir fait faire tout toute tous toutes si comme bien très aussi où ou là quand comment pourquoi quel quelle combien bonjour bonsoir salut merci aujourd' hui demain maintenant ici oui ci y a as avez avons êtes sommes peut peux pouvez voulez veux chez sans jusqu' jour jours semaine mois an ans année avant après encore même entre première premier fois deux bon bonne bons aucun aucune chaque nouveau nouvelle nouveaux autre rien depuis puis été mis prix rendez-vous est-ce avez-vous pouvez-vous voulez-vous peut-être adresse message service question information offre envoyer équipe travail maison entreprise grand grande gens gratuit gratuite vente acheter appeler confirmer réunion heures soir matin bientôt aimerais aide regardez découvrez trouvez disponible sera solo clic cliquez appelez",
	it: "il lo la l' i gli le di del della dei delle dello degli dell' d' da dal dalla dall' dai in nel nella nei nelle nell' un uno una un' è e ed che non per con su sul sulla sull' sono sei siamo siete ha hai abbiamo ho hanno ti te mi me ci c' vi v' si s' ne tu io voi noi tuo tua tuoi tue suo sua suoi sue vostro vostra nostro nostra nostri questo questa questi queste quest' quello quella quelle quel quell' come quando perché più anche ma o se ciao grazie buongiorno buonasera oggi domani ora adesso qui tutto tutti tutte tutta molto puoi può vuoi fare fatto fa solo dove chi cosa sempre mai già ancora poi così quindi ogni altro altra no sì era nuovo nuova nuovi nuove giorno giorni settimana mese mesi anno anni senza prima dopo a al alla all' alle agli essere stato quanto costa prezzo appuntamento messaggio indirizzo servizio offerta inviare riunione squadra lavoro casa azienda grande buono buona bene ore sera mattina presto vorrei aiuto domanda guarda impara trova gente informazioni comprare vendita gratis chiamare chiama prenota pronto disponibile video clic clicca",
	pt: "o a os as de do da dos das d' em no na nos nas num numa um uma uns umas dois duas é e que não para pra por com se seu sua seus suas você vocês nós nosso nossa nossos nossas eu ele ela eles elas mais mas como quando também porque está estão estou esteja são sou foi ser tem têm temos tenho muito muita já ou ao aos à às pelo pela pelos pelas isso isto este esta estes estas esse essa deste desta neste nesta olá oi obrigado obrigada hoje amanhã agora aqui tudo todos todas todo toda pode podem quer quero fazer novo nova novos novas dia dias semana mês meses sem até sobre entre meu minha me te lhe só bem bom boa boas antes depois onde quem qual cada quanto ainda então sempre vez nada outra outro há lá sim som custa preço mensagem telefone endereço serviço oferta enviar confirmar reunião equipe equipa trabalho casa empresa negócio grande horas noite tarde manhã gostaria ajuda pergunta vídeo assista aprenda encontre gente ano anos informações comprar venda grátis ligar reserve pronto disponível clique ligue",
};
/** The same of some languages that the models do not know, so that a text in one of those is not taken for another. */
const OTHERS = [
	"der die das und ist nicht ich sie ein eine einen einem mit für auf den dem zu im von es wir ihr ihre ihnen sind haben hat wie auch bei nach aus wenn oder an um am was so sich noch nur mehr werden kann guten morgen danke bitte heute geht",
	"de het een en van ik je niet dat die op te zijn met voor is aan er maar om ook als bij naar uw wij we ze hun wat nog kan heeft dit deze hoe goed dank vandaag morgen jij bedankt",
	"och att det som är en på för inte jag med har till av ett den om men vi du kan så från hej tack ikke og af er til jeg han de vil være kunne hvad",
	"nie się jest na to że jak ale za do tak czy dla w z i o od po są już tylko może być dzień dobry dziękuję",
	"și este nu că cu pe să din pentru care mai sunt o un la de ce în au fost sau bună ziua mulțumesc",
	"és amb els per una què però més aquest aquesta les del i la el en un que no hi són gràcies bon dia molt",
	"bir ve bu için ne çok de var ben sen biz mi gibi daha merhaba teşekkürler olarak değil evet",
	"yang dan di ini itu untuk dengan tidak dari saya ada akan kami anda pada ke bisa sudah kita juga atau halo terima kasih",
	"có không là của và một cho được tôi bạn người này với các những để đã trong em xin chào cảm ơn",
	"ang ng sa mga na ay at ko ka po mo ito para hindi kung siya ako ikaw kami tayo salamat kumusta",
	"na ya wa ni kwa za la katika si hii yako sana habari asante karibu nzuri wewe mimi",
];
/** Letters that none of ours is written with. */
const OTHER_LETTERS = /[äößåøæłąęśżźćńőűčďěňřšťůžğışșţțăđơư\u1ea0-\u1ef9]|(?<!g)ü/;

const LISTS: ReadonlyArray<{ code: string; common: ReadonlySet<string> }> = [
	...Object.entries(COMMON).map(([code, words]) => ({ code, common: new Set(words.split(" ")) })),
	...OTHERS.map((words) => ({ code: "", common: new Set(words.split(" ")) })),
];

/** What stands in a text in no language: addresses, names of accounts, tags, and the fields HighLevel fills in. */
const NO_WORDS = /\{\{.*?\}\}|https?:\/\/\S+|www\.\S+|\S+@\S+|[@#][\p{L}\p{N}_]+/gu;
/** This word is in every language. */
const EMAIL = /\be-?mails?\b/g;

/** "3D" and "5s" are none; the marks that open a Spanish question count as one. What stands before an apostrophe keeps it: "l'" is Italian and French, and an "l" is nothing. */
const WORD = /(?<![\p{L}\p{M}\p{N}])[\p{L}\p{M}]+(?:-[\p{L}\p{M}]+)*(?![\p{L}\p{M}\p{N}])'?|[¿¡]/gu;
/** Written in Chinese and not in Japanese. */
const CHINESE_ONLY = /[你您们們这這吗嗎呢吧还還说說个為为对對时請请谢么麼]/;
/** Han letters without a kana between them: as many are no Japanese sentence any more. */
const NO_JAPANESE = 10;

const count = (text: string, letters: RegExp) => text.match(letters)?.length ?? 0;

/** Whether there is anything in a text to translate: an emoji, a number or an address has no word. */
export function hasWords(text: string): boolean {
	return /\p{L}/u.test(text.replace(NO_WORDS, " "));
}

export function textLanguage(text: string): string {
	const plain = text.normalize("NFC").toLowerCase().replaceAll("’", "'").replace(NO_WORDS, " ").replace(EMAIL, " ");
	const words = plain.match(WORD) ?? [];
	const latin = words.filter((word) => /\p{Script=Latin}|[¿¡]/u.test(word)).length;
	const kana = count(plain, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
	const han = count(plain, /\p{Script=Han}/gu);
	// A few names in Latin letters do not make it another language.
	if (kana + han > latin) {
		if (kana > 0) return kana * 20 > han ? "ja" : "zh";
		return han >= NO_JAPANESE || CHINESE_ONLY.test(plain) ? "zh" : "";
	}
	if (words.filter((word) => /\p{Script=Devanagari}/u.test(word)).length > latin) return "hi";
	if (latin < words.length * 0.9) return "";

	const has = (common: ReadonlySet<string>) => words.filter((word) => common.has(word) || common.has(word.replace("'", ""))).length;
	const [best, second] = LISTS.map(({ code, common }) => ({ code, words: has(common) })).sort((a, b) => b.words - a.words);
	const foreign = words.filter((word) => OTHER_LETTERS.test(word)).length;
	const lead = best.words - Math.max(second.words, foreign);
	// One word that no other list has is enough for a line of three; a longer text has to have more of them.
	return lead >= Math.max(1, words.length / 10) && best.words >= Math.min(2, words.length / 3) && best.words >= words.length / 6 ? best.code : "";
}
