/**
 * What the quality test of a person's own model (own-model-test.ts) asks, in
 * each language of the app: a model is tried in the language it will be used in.
 *
 * The requests are three things people ask the Director. The talk is what a
 * camera records in a minute and a half: a sound check, one good moment, an
 * interruption, a second good moment and a goodbye, in the same lines in every
 * language (`TALK`). The sound check and the goodbye are too long to go into a
 * clip with the whole of the moment beside them, so a pick that has them is not
 * a good one. Nobody in it says a number, so a number in the post was made up.
 */

export interface OwnModelTestTexts {
	/** "Turn the music down to 20%": the regexes of the app do not read it, so a model has to. */
	quieter: string;
	/** The title on the timeline, and the one it should become. */
	oldTitle: string;
	newTitle: string;
	/** The request for that, with `newTitle` in it word for word. */
	retitle: string;
	/** A text to add, and the request for it. */
	newText: string;
	addText: string;
	talk: readonly string[];
}

/** Line numbers of the talk, from 1: the moments worth a clip. Everything else is chat around them. */
export const TALK = { good: [[4, 7], [10, 13]] as const, lines: 15 };

export const OWN_MODEL_TEST_TEXTS: Record<string, OwnModelTestTexts> = {
	en: {
		quieter: "Turn the music down to 20%",
		oldTitle: "Autumn sale ends Sunday",
		newTitle: "Winter sale starts Monday",
		retitle: 'Change the title to "Winter sale starts Monday"',
		newText: "Grand opening Saturday",
		addText: 'Add a text that says "Grand opening Saturday"',
		talk: [
			"Hi everyone, can you hear me? Let me move this microphone a little.",
			"My phone won't stop buzzing either, so let me switch that off.",
			"Okay, I think that's better now, sorry about that.",
			"Most people water their plants on a schedule, and that is exactly how they kill them.",
			"A plant has no idea that it's Sunday.",
			"Push a finger into the soil first, and only water it when the soil feels dry.",
			"I lost every plant in my kitchen before I learned that.",
			"Sorry, someone is at the door, give me a second.",
			"Right, where was I?",
			"If your plant leans toward the window, it isn't growing, it's begging for light.",
			"Turn the pot a little every time you walk past, and it grows straight again.",
			"My oldest plant was half dead when I started doing that.",
			"Now it touches the ceiling, and all I ever did was turn the pot.",
			"Oh, look at the clock, it's late already, and I still have to find my keys and put my shoes on.",
			"Okay, that's all from me, I have to pick up my daughter, bye.",
		],
	},
	es: {
		quieter: "Baja la música al 20 %",
		oldTitle: "Las rebajas de otoño acaban el domingo",
		newTitle: "Las rebajas de invierno empiezan el lunes",
		retitle: 'Cambia el título a "Las rebajas de invierno empiezan el lunes"',
		newText: "Gran apertura el sábado",
		addText: 'Añade un texto que diga "Gran apertura el sábado"',
		talk: [
			"Hola a todos, ¿me escuchan? Voy a mover un poco este micrófono.",
			"El teléfono tampoco para de sonar, así que déjenme apagarlo un momento.",
			"Bien, creo que así está mejor, perdón.",
			"La mayoría riega sus plantas con un horario fijo, y así es justo como las mata.",
			"Una planta no tiene ni idea de que es domingo.",
			"Primero mete un dedo en la tierra, y riega solo cuando la notes seca.",
			"Perdí todas las plantas de mi cocina antes de aprender eso.",
			"Perdón, llaman a la puerta, denme un segundo.",
			"Bueno, ¿por dónde iba?",
			"Si tu planta se inclina hacia la ventana, no está creciendo, está pidiendo luz.",
			"Gira un poco la maceta cada vez que pases, y volverá a crecer recta.",
			"Mi planta más vieja estaba medio muerta cuando empecé a hacerlo.",
			"Ahora toca el techo, y lo único que hice fue girar la maceta.",
			"Uy, miren la hora, ya es tardísimo, y todavía tengo que encontrar las llaves y ponerme los zapatos.",
			"Bueno, eso es todo, tengo que recoger a mi hija, adiós.",
		],
	},
	fr: {
		quieter: "Baisse la musique à 20 %",
		oldTitle: "Les soldes d'automne finissent dimanche",
		newTitle: "Les soldes d'hiver commencent lundi",
		retitle: "Change le titre en « Les soldes d'hiver commencent lundi »",
		newText: "Grande ouverture samedi",
		addText: "Ajoute un texte qui dit « Grande ouverture samedi »",
		talk: [
			"Bonjour à tous, vous m'entendez ? Je déplace un peu ce micro.",
			"Mon téléphone n'arrête pas de vibrer non plus, alors je vais l'éteindre.",
			"Voilà, je crois que c'est mieux, pardon pour ça.",
			"La plupart des gens arrosent leurs plantes à jour fixe, et c'est exactement comme ça qu'ils les tuent.",
			"Une plante ne sait pas que c'est dimanche.",
			"Enfoncez d'abord un doigt dans la terre, et n'arrosez que si elle est sèche.",
			"J'ai perdu toutes les plantes de ma cuisine avant de comprendre ça.",
			"Pardon, on sonne à la porte, une seconde.",
			"Bon, où en étais-je ?",
			"Si votre plante penche vers la fenêtre, elle ne pousse pas, elle réclame de la lumière.",
			"Tournez un peu le pot chaque fois que vous passez, et elle repousse bien droite.",
			"Ma plus vieille plante était à moitié morte quand j'ai commencé.",
			"Aujourd'hui elle touche le plafond, et je n'ai fait que tourner le pot.",
			"Oh, vous avez vu l'heure, il est déjà tard, et il faut encore que je trouve mes clés et que je mette mes chaussures.",
			"Voilà, c'est tout pour moi, je dois aller chercher ma fille, au revoir.",
		],
	},
	hi: {
		quieter: "संगीत की आवाज़ 20% कर दो",
		oldTitle: "शरद सेल रविवार को खत्म",
		newTitle: "सर्दियों की सेल सोमवार से शुरू",
		retitle: 'शीर्षक बदलकर "सर्दियों की सेल सोमवार से शुरू" कर दो',
		newText: "शनिवार को भव्य उद्घाटन",
		addText: 'एक टेक्स्ट जोड़ो जिसमें लिखा हो "शनिवार को भव्य उद्घाटन"',
		talk: [
			"सबको नमस्ते, क्या आप मुझे सुन पा रहे हैं? मैं ज़रा यह माइक ठीक कर लूँ।",
			"मेरा फ़ोन भी कब से लगातार बज रहा है, तो पहले उसे पूरी तरह बंद कर लूँ।",
			"हाँ, अब ठीक लग रहा है, माफ़ कीजिए।",
			"ज़्यादातर लोग तय दिन पर पौधों को पानी देते हैं, और ठीक इसी वजह से पौधे मर जाते हैं।",
			"पौधे को नहीं पता कि आज रविवार है।",
			"पहले मिट्टी में उँगली डालकर देखिए, और पानी तभी दीजिए जब मिट्टी सूखी लगे।",
			"यह सीखने से पहले मेरी रसोई के सारे पौधे मर चुके थे।",
			"माफ़ कीजिए, दरवाज़े पर कोई है, एक सेकंड।",
			"हाँ, तो बात कहाँ थी?",
			"अगर आपका पौधा खिड़की की तरफ़ झुक रहा है, तो वह बढ़ नहीं रहा, रोशनी माँग रहा है।",
			"जब भी पास से गुज़रें, गमला थोड़ा घुमा दीजिए, और पौधा फिर सीधा बढ़ने लगेगा।",
			"जब मैंने यह शुरू किया, मेरा सबसे पुराना पौधा आधा मर चुका था।",
			"अब वह छत को छूता है, और मैंने बस गमला घुमाया था।",
			"अरे, ज़रा घड़ी देखिए, कितनी देर हो गई, और मुझे अभी अपनी चाबियाँ ढूँढनी हैं और जूते भी पहनने हैं।",
			"बस, आज के लिए इतना ही, मुझे बेटी को लेने जाना है, नमस्ते।",
		],
	},
	it: {
		quieter: "Abbassa la musica al 20%",
		oldTitle: "I saldi d'autunno finiscono domenica",
		newTitle: "I saldi d'inverno iniziano lunedì",
		retitle: 'Cambia il titolo in "I saldi d\'inverno iniziano lunedì"',
		newText: "Grande apertura sabato",
		addText: 'Aggiungi un testo che dice "Grande apertura sabato"',
		talk: [
			"Ciao a tutti, mi sentite? Sposto un attimo il microfono.",
			"Anche il telefono continua a squillare, quindi adesso lo spengo un attimo.",
			"Ecco, credo che così vada meglio, scusate.",
			"Quasi tutti annaffiano le piante a giorni fissi, ed è proprio così che le uccidono.",
			"Una pianta non sa che è domenica.",
			"Prima infilate un dito nella terra, e annaffiate solo quando la sentite asciutta.",
			"Ho perso tutte le piante della mia cucina prima di capirlo.",
			"Scusate, suonano alla porta, un secondo.",
			"Allora, dove eravamo?",
			"Se la vostra pianta si piega verso la finestra, non sta crescendo, sta chiedendo luce.",
			"Girate un po' il vaso ogni volta che ci passate davanti, e tornerà a crescere dritta.",
			"La mia pianta più vecchia era mezza morta quando ho iniziato a farlo.",
			"Adesso tocca il soffitto, e ho solo girato il vaso.",
			"Oh, guardate che ora è, è già tardi, e devo ancora trovare le chiavi e mettermi le scarpe.",
			"Bene, da parte mia è tutto, devo andare a prendere mia figlia, ciao.",
		],
	},
	ja: {
		quieter: "音楽の音量を20%に下げて",
		oldTitle: "秋のセールは日曜日まで",
		newTitle: "冬のセールは月曜日から",
		retitle: "タイトルを「冬のセールは月曜日から」に変えて",
		newText: "土曜日グランドオープン",
		addText: "「土曜日グランドオープン」というテキストを追加して",
		talk: [
			"みなさんこんにちは、聞こえますか？ちょっとマイクを動かしますね。",
			"電話もさっきから鳴りっぱなしなので、いったん切っておきますね。",
			"はい、これで大丈夫だと思います、すみません。",
			"ほとんどの人は決まった曜日に植物へ水をやりますが、まさにそれが枯らす原因なんです。",
			"植物は今日が日曜日だなんて知りません。",
			"まず土に指を入れてみて、乾いていると感じたときだけ水をやってください。",
			"それを知るまでに、私は台所の植物を全部枯らしてしまいました。",
			"すみません、誰か来たみたいです、少し待ってください。",
			"えっと、どこまで話しましたっけ。",
			"植物が窓のほうへ傾いていたら、それは育っているのではなく、光をほしがっているんです。",
			"そばを通るたびに鉢を少し回してあげると、またまっすぐ伸びます。",
			"いちばん古い植物は、それを始めたとき半分枯れていました。",
			"今では天井に届いています。私がしたのは鉢を回すことだけです。",
			"あ、もうこんな時間ですね、まだ鍵を探して靴も履かないといけないんです。",
			"では今日はここまでです、娘を迎えに行かないといけないので、さようなら。",
		],
	},
	pt: {
		quieter: "Abaixa a música para 20%",
		oldTitle: "A liquidação de outono termina domingo",
		newTitle: "A liquidação de inverno começa segunda",
		retitle: 'Muda o título para "A liquidação de inverno começa segunda"',
		newText: "Grande inauguração sábado",
		addText: 'Adiciona um texto que diz "Grande inauguração sábado"',
		talk: [
			"Oi, pessoal, vocês estão me ouvindo? Deixa eu mexer um pouco neste microfone.",
			"O celular também não para de tocar, então deixa eu desligar um instante.",
			"Pronto, acho que agora está melhor, desculpa.",
			"A maioria das pessoas rega as plantas em dia certo, e é exatamente assim que elas morrem.",
			"Uma planta não sabe que hoje é domingo.",
			"Primeiro coloque um dedo na terra, e só regue quando ela estiver seca.",
			"Perdi todas as plantas da minha cozinha antes de aprender isso.",
			"Desculpa, tem alguém na porta, só um segundo.",
			"Então, onde eu estava?",
			"Se a sua planta se inclina para a janela, ela não está crescendo, está pedindo luz.",
			"Gire um pouco o vaso toda vez que passar por ele, e ela volta a crescer reta.",
			"Minha planta mais velha estava meio morta quando comecei a fazer isso.",
			"Agora ela encosta no teto, e eu só girei o vaso.",
			"Nossa, olha a hora, já está tarde, e eu ainda tenho que achar minhas chaves e calçar os sapatos.",
			"Bom, é isso, preciso buscar minha filha, tchau.",
		],
	},
	zh: {
		quieter: "把音乐音量调低到20%",
		oldTitle: "秋季促销周日结束",
		newTitle: "冬季促销周一开始",
		retitle: "把标题改成“冬季促销周一开始”",
		newText: "周六盛大开业",
		addText: "添加一段文字：“周六盛大开业”",
		talk: [
			"大家好，能听到我说话吗？我把麦克风挪一下。",
			"手机也一直响个不停，我先把它关掉，请大家再等我一会儿。",
			"好，现在应该好多了，不好意思。",
			"大多数人按固定的日子给植物浇水，而植物恰恰就是这样被浇死的。",
			"植物可不知道今天是星期天。",
			"先把手指插进土里，摸到土是干的再浇水。",
			"在明白这一点之前，我厨房里的植物全都死了。",
			"不好意思，有人敲门，等我一下。",
			"好，刚才说到哪儿了？",
			"如果你的植物往窗户那边歪，它不是在长，而是在求你给它光。",
			"每次路过的时候把花盆转一点，它就会重新长直。",
			"我最老的那盆植物，刚开始这么做的时候已经半死了。",
			"现在它都碰到天花板了，而我只是转了转花盆。",
			"哎呀，都这个时间了，我还得去找钥匙，鞋子也还没有穿上呢。",
			"好，今天就到这里，我得去接女儿了，再见。",
		],
	},
};

/** The texts for a language code ("pt-BR" too), English for one the app does not have. */
export function ownModelTestTexts(language: string): { code: string; texts: OwnModelTestTexts } {
	const code = language.toLowerCase().split("-")[0];
	return code in OWN_MODEL_TEST_TEXTS ? { code, texts: OWN_MODEL_TEST_TEXTS[code] } : { code: "en", texts: OWN_MODEL_TEST_TEXTS.en };
}
