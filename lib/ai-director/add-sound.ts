/**
 * Music and sound effects from the editor's own library, for a signed-in person's open video: which one, and when.
 *
 * For "add some upbeat music" the small model wrote an `add` without the id that nobody can know, and then asked the
 * person for "a file path or ID" (Qwen 3.5 4B, 2026-12-31). It says what it is to sound like now, and the tool finds it
 * (mcp-editor-ops/sound-choice.ts).
 *
 * Pure.
 */

import { clipsOn, saysThisClip } from "./clips-on";
import type { Stretch } from "./closing-up";
import { PERCENT, partOf, saysATime, saysSomeSeconds } from "./part-of-time";
import { asksSomething, ordersAnEdit, politeOrder } from "./phrasing";
import { readPlaces } from "./place-words";
import type { PlainForm, Step, TimelineClip } from "./plain-steps";
import { saysHere } from "./pointed-at";
import { clipsOfSound, FADES, MUSIC, soundTracksNamed } from "./sound-words";
import { anyOf, saidWords } from "./translate-request";

const TOOL = "editor_add_sound";
/** Kinds of music the library has, by the words it knows them by. */
export const KINDS = ["calm", "upbeat", "happy", "energetic", "inspiring", "cinematic", "dramatic", "dark", "mysterious", "nostalgic", "electronic", "pop", "hip-hop", "lo-fi", "jazz", "ambient", "corporate", "funky"];
const NOTHING_LIKE_IT = "none of these";
/** Asked for applause, a small model put the success chime there (Qwen 3.5 4B, 2026-12-31). */
const NOT_IN_IT = "applause, laughter, voices, animals, weather, vehicles, instruments";
/** Its sound effects with their seconds: one that began near the end would leave a black picture behind the last clip. */
export const EFFECTS: Readonly<Record<string, number>> = {
	whoosh: 0.5, swoosh: 0.8, riser: 2, impact: 1.2, punch: 1.2, "light hit": 0.6, "epic hit": 4, click: 0.08, tap: 0.08, "key press": 0.08, notification: 0.5, ding: 0.5, "success chime": 0.6, "error beep": 0.4,
	"countdown beeps": 4, pop: 0.15, bubble: 0.15, boing: 0.4, glitch: 0.5, laser: 0.25, zap: 0.25, "power up": 1.2, "logo stinger": 3, "room tone": 30,
};
/** The one that lies under the clips from where it begins, however long they are. */
const GOES_ON = "room tone";
/** How far into it one is loudest: that is to be heard on the cut. */
const RISES: Readonly<Record<string, number>> = { whoosh: 0.25, swoosh: 0.4, glitch: 0.25, riser: 2 };
/** Beside clips that are heard, and alone. */
const [UNDER_THE_CLIPS, ALONE] = [0.3, 0.8];

const ITS_OWN_FILE = new RegExp(`(?<![\\p{L}])(?:my|our|mi|mis|mon|ma|mes|mia|mio|meu|minha|minhas) (?:own |[\\p{L}]+ )?(?:${MUSIC}|file|recording|archivo|fichier|arquivo)(?![\\p{L}])|\\.(?:mp3|wav|m4a|aac|ogg|flac)(?![\\p{L}])|https?:|मेरा (?:गाना|संगीत)|(?:自分|私|僕)の(?:曲|音楽)|我的(?:音[乐樂]|歌)`, "u");
const AN_EFFECT = anyOf(
	"sfx|(?:sound|audio) ?effects?|w?h?oosh\\w*|swoosh\\w*|swish\\w*|ding|click\\w*|beeps?|chimes?|boing|bell|applause|clapping|efectos? (?:de )?(?:sonido|sonoros?)|bruitages?|effets? sonores?|effett[oi] sonor[oi]|efeitos? (?:de som|sonoros?)",
	"साउंड इफेक्ट|ध्वनि प्रभाव|効果音|音效",
);
/** Often asked for, and not there; a heartbeat is a movement of the editor. A small model put a laser for laughter, and a motion for a drum roll (Qwen 3.5 4B, 2026-12-31). */
const HEARD_ELSEWHERE = [
	"applause|clapping|(?:hand )?claps?|cheering|crowd (?:noise|sounds?|cheers?)|laugh(?:s|ter|ing| tracks?)?|giggles?|booing|gasps?|screams?|drum ?rolls?|rim ?shots?|cymbals?|cash registers?|(?:cha|ka) ching|gun ?shots?|thunder(?:claps?)?|sirens?|door ?bells?|ringtones?|phone ring(?:s|ing)?|car horns?|air ?horns?|honk(?:s|ing)?|bark(?:s|ing)?|meow(?:s|ing)?|foot ?steps|trumpets?|sad trombone|(?:record|vinyl) scratch(?:es)?|crickets",
	"aplausos?|risas?|carcajadas?|ovacion(?:es)?|abucheos?|gritos?|redobles?(?: de tambor(?:es)?)?|caja registradora|disparos?|truenos?|sirenas?|bocinas?|ladridos?|maullidos?|trompetas?|grillos",
	"applaudissements?|rires?|huees|cris|roulements? de tambours?|caisse enregistreuse|coups? de feu|tonnerre|sirenes?|klaxons?|aboiements?|miaulements?|trompettes?",
	"applaus[oi]|risat[ae]|urla|rull[oi] di tambur[oi]|registratore di cassa|spar[io]|tuon[io]|siren[ae]|clacson|abbaio|miagolii?|tromb[ae]",
	"palmas|risos|risadas?|gargalhadas?|vaias?|rufar de tambores|caixa registradora|tiros|trovao|trovoes|buzinas?|miados?|trombetas?",
].join("|");
const HEARD_ELSEWHERE_WIDE = "तालिया[ँं]?|ताली|ह[ँं]सी|ठहाके?|सायरन|ड्रम रोल|拍手|笑い声|歓声|ドラムロール|レジの音|銃声|雷鳴|雷の音|サイレン|クラクション|犬の鳴き声|猫の鳴き声|足音|掌声|掌聲|鼓掌|笑声|笑聲|欢呼|歡呼|收银机|收銀機|枪声|槍聲|雷声|雷聲|警笛|门铃|門鈴|狗叫|猫叫|貓叫|脚步声|腳步聲";
const ELSEWHERE = anyOf(HEARD_ELSEWHERE, HEARD_ELSEWHERE_WIDE);
/** "A pop when the laughter starts": that one is there. */
const IN_THE_LIBRARY = anyOf(`${Object.keys(EFFECTS).join("|")}|w?h?oosh\\w*|swoosh\\w*|swish\\w*|clicks?|beeps?|chimes?|pops?|dings?|bells?|risers?|impacts?|hits?|glitch(?:es)?|lasers?`, "लेज़र|क्लिक|クリック|ポップ|チャイム|レーザー|点击|點擊|提示音|激光");
const NOT_THERE = anyOf(
	"rock|metal|punk|classical|clasic[ao]|classique|classic[ao]|piano|guitars?|guitarra|guitare|chitarra|violins?|violin[oe]?|orchestr\\w*|orquest\\w*|country|reggae|folk|salsa|latin[ao]?|k ?pop|christmas|navid\\w*|noel|natal\\w*|birthday|sad|trist\\w*|romantic\\w*|romantique|scary|spooky|horror",
	"रॉक|क्लासिकल|शास्त्रीय|पियानो|गिटार|उदास|दुखी|रोमांटिक|ロック|クラシック|ピアノ|ギター|悲し|ロマン|クリスマス|ホラー|摇滚|搖滾|古典|钢琴|鋼琴|吉他|悲伤|悲傷|浪漫|圣诞|聖誕|恐怖",
);
const QUIETLY = anyOf(
	"quiet\\w*|soft\\w*|low|gentl[ey]|under|behind|background|subtle|de fondo|baj[oa]|bajit[oa]|suave\\w*|de fond|en fond|doucement|sottofondo|piano piano|bass[oa]|ao fundo|de fundo|baix[oa]\\w*",
	"बैकग्राउंड|धीम[ाीे]|हल्क[ाीे]|BGM|bgm|バック|背景|小さ|静か|控えめ|輕|轻|小声|小聲",
);
const LOUDLY = anyOf(
	"loud\\w*|blasting|full (?:volume|blast)|fuerte\\w*|(?:alto|todo) volumen|volumen alto|fort|a fond|volume eleve|forte|(?:alto|tutto) volume|volume alto",
	"तेज आवाज|जोर से|大音量|大きな音|大きめ|大声|大聲|响亮|響亮",
);
/** "At 20% volume". Of "the last 20% of the video" the part is taken out first. */
const HOW_LOUD = new RegExp(PERCENT, "u");
/** The music that is there makes room for it. */
const INSTEAD = anyOf(
	"replac\\w*|change\\w*|swap\\w*|switch\\w*|instead|reemplaz\\w*|cambi\\w*|sustitu\\w*|en vez|en lugar|remplac\\w*|chang\\w*|a la place|sostitu\\w*|invece|substitu\\w*|troc\\w*|mud[ae]\\w*|em vez",
	"बदल|की जगह|के बजाय|変え|替え|差し替|代わり|换|換|改成|改为|改為",
);
/** "Add another song after the first clip": the one that is there stays. */
const ADDS_MORE = anyOf("add|also|too|as well|second|anad\\w*|agreg\\w*|tambien|ajout\\w*|aussi|aggiung\\w*|anche|adicion\\w*|tambem", "जोड|भी|追加|も入れ|添加|再加|也");
/** "At the end", "when the title appears": it is not for all of the video. */
const A_POINT = anyOf(
	"starts?|starting|beginning|ends?|ending|intro|outro|half|middle|until|till|from|after|before|when|once|while|during|between|titles?|texts?|part|principio|inicio|comienzo|final|fin|hasta|desde|despues|antes|cuando|entre|titulos?|debut|jusqu|depuis|apres|avant|quand|pendant|titres?|inizio|fine|fino|dopo|prima|quando|tra|titol[oi]|comeco|fim|ate|depois|meio|mitad|moitie|meta|metade",
	"शुरू|अंत|आखिर|तक|के बाद|पहले|जब|बीच|टाइटल|最初|最後|終わり|始ま|まで|から|あと|後|前|途中|タイトル|开头|開頭|开始|開始|结尾|結尾|最后|直到|之后|之後|之前|中间|中間|标题|標題|时候|時候",
);
const saysWhen = (request: string): boolean =>
	saysATime(request) || saysSomeSeconds(request) || saysHere(request) || saysThisClip(request) || clipsOn(request) !== null || readPlaces(request).named.length > 0 || A_POINT.test(saidWords(request));

const ITS_MUSIC = `(?:background )?(?:${MUSIC})(?: (?:de fondo|de fond|di sottofondo|de fundo))?`;
const TO_WHAT = "(?= *$| (?:to|for|with|into|by|por|a|con|par|pour|en|in|para|pela|com) )";
/** "Replace the music with something calmer", "use a different song". */
const OTHER_MUSIC = new RegExp(
	`(?<![\\p{L}])(?:${[
		`(?:replac|swap|substitut|exchang|chang|switch)\\w*(?: out)? (?:the |this |that |my |our |its )?${ITS_MUSIC}${TO_WHAT}`,
		`(?:use|try|put|pick|find|choose|want|need|add|give|get|play|have)(?: [\\p{L}]+){0,3} (?:another|(?:some |a )?(?:different|other|new)) (?:(?:kind|type|piece|style) of )?${ITS_MUSIC}`,
		`(?:cambi|reemplaz|sustitu)\\w* (?:la |el |mi )?${ITS_MUSIC}${TO_WHAT}|(?:pon|usa|quiero|busca|prueba|elige)\\w* (?:otra ${ITS_MUSIC}|una? ${ITS_MUSIC} (?:diferente|distint[oa]))`,
		`(?:chang|remplac)\\w* (?:la |de |ma |le )?${ITS_MUSIC}${TO_WHAT}|(?:mets|utilise|choisis|trouve|essaie|veux)\\w* (?:une autre ${ITS_MUSIC}|une ${ITS_MUSIC} differente)`,
		`(?:cambi|sostitui)\\w* (?:la |il )?${ITS_MUSIC}${TO_WHAT}|(?:metti|usa|scegli|prova|voglio)\\w* (?:un altr[ao] ${ITS_MUSIC}|una ${ITS_MUSIC} divers[ao])`,
		`(?:troc|troqu|mud|substitu|alter)\\w* (?:a |o |minha )?${ITS_MUSIC}${TO_WHAT}|(?:coloque|coloca|use|usa|quero|escolha)\\w* (?:outr[ao] ${ITS_MUSIC}|uma ${ITS_MUSIC} diferente)`,
	].join("|")})(?![\\p{L}])|(?:संगीत|म्यूजिक|गाना|गाने)(?: को)? (?:\\S+ ){0,4}?बदल|(?:दूसर[ाे]|अलग|नया) (?:\\S+ )?(?:संगीत|म्यूजिक|गाना)|(?:音楽|BGM|bgm|曲)[をは][^。]{0,14}?(?:変え|替え|差し替|変更)|(?:別|違う|他)の?(?:音楽|BGM|bgm|曲)|(?:替|更)?[换換](?:掉|一?[个個首种種段]|成)?(?:[别別]的|其他|另一?[个個首种種段])?(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|曲子)|(?:音[乐樂]|歌曲?|配[乐樂])(?:给我|給我)?[换換改](?:成|为|為|掉|一)`,
	"u",
);
/** How loud it is, how fast, or when: the music stays the one it is. */
const STAYS_THAT_MUSIC = anyOf("volume\\w*|loud\\w*|percent|half|mute\\w*|speed|tempo|silence|silencio|silenzio|voice\\w*|narrat\\w*|starts?|ends?|fade\\w*", "%|音量|वॉल्यूम|आवाज|速|静音|靜音|ミュート|フェード|淡");
/** "An emoji of laughter", "a title with applause". */
const A_PICTURE = "emojis?|gifs?|stickers?|icon[eoi]?s?|(?:ph|f)otos?|pictures?|images?|imagen(?:es|s)?|imagem|immagin[ei]|titles?|titulos?|titres?|titol[oi]|texts?|textos?|textes?|test[oi]|captions?|subtitulos?|legendas?|videos?|clips?";
/** A sound, not "a laughing emoji": what may stand behind it. */
const AND_NO_PICTURE = "(?= *$|[^\\p{L}\\p{N} ]| (?:sounds?|noises?|sfx|audio|a|al|at|to|on|in|into|after|before|when|whenever|during|between|under|over|behind|from|for|with|and|then|please|here|there|now|right|every|each|as|while|once|where|en|de|del|despues|antes|cuando|durante|entre|bajo|y|por|aqui|ahora|cada|au|aux|dans|sur|apres|avant|quand|lorsque|pendant|sous|et|ici|chaque|s|alla|allo|ai|alle|su|sul|sulla|dopo|prima|quando|tra|sotto|e|qui|ora|ogni|per|ao|aos|em|no|na|depois|sob|agora)(?!\\p{L}))";
const ANY_EFFECT = `(?:(?:${HEARD_ELSEWHERE})${AND_NO_PICTURE}|w?h?oosh\\w*|swoosh\\w*|swish\\w*|ding|boing|sfx|(?:sound|audio) ?effects?|efectos? (?:de sonido|sonoros?)|bruitages?|effets? sonores?|effett[oi] sonor[oi]|efeitos? (?:sonoros?|de som))`;
/** "Put a whoosh between the clips". Not "the whoosh", which is there. */
const ADDS_AN_EFFECT = new RegExp(
	`(?<![\\p{L}])(?:add|put|insert|play|drop|place|use|include|want|need|anad\\w*|agreg\\w*|pon|pone|insert\\w*|mete|quiero|ajout\\w*|mets|place[rz]?|veux|aggiung\\w*|metti|inserisc\\w*|voglio|adicion\\w*|coloque|coloca|insira|quero)(?: (?!(?:the|this|that|my|our|its|el|la|le|l|il|lo|o|mi|ma|mon|mio|meu|minha|${A_PICTURE}) )[\\p{L}\\p{N}]+){0,3} ${ANY_EFFECT}(?![\\p{L}])|(?:साउंड इफेक्ट|ध्वनि प्रभाव|${HEARD_ELSEWHERE_WIDE})(?: \\S+){0,3} (?:जोड|डाल|लगा)|(?:効果音|${HEARD_ELSEWHERE_WIDE})(?:の音|の効果音)?を[^。]{0,8}?(?:入れ|付け|つけ|追加|足し|鳴ら)|(?:加|添加|插入|放|来|來)[^，。]{0,8}?(?:音效|${HEARD_ELSEWHERE_WIDE})`,
	"u",
);
const A_TRANSITION = anyOf("transition\\w*|transici\\w*|transizion\\w*|transic\\w*", "ट्रांजिशन|ट्रांसिशन|トランジション|转场|轉場|过渡|過渡");

/**
 * The tool by the words alone, where a small model erred: for "put a whoosh between the clips" it took a transition, and
 * for "replace the music with something calmer" the volume (Qwen 3.5 4B, 2026-12-31).
 */
export function asksForASound(request: string): boolean {
	const words = saidWords(request);
	if (ITS_OWN_FILE.test(words) || A_TRANSITION.test(words)) return false;
	return ADDS_AN_EFFECT.test(words) || (OTHER_MUSIC.test(words) && !STAYS_THAT_MUSIC.test(words));
}

/** "Lower the music" may mean what is heard in the footage. */
const CHANGES_IT = anyOf(
	"louder|quieter|softer|down|up|off|out|mut\\w*|lower\\w*|rais\\w*|reduc\\w*|increas\\w*|decreas\\w*|turn\\w*|set|make|keep|too|less|more|remov\\w*|without|no|is|fade\\w*|sub[ea]\\w*|baj[ae]\\w*|quit\\w*|silenci\\w*|mas|menos|demasiad\\w*|sin|mont\\w*|baiss\\w*|coup\\w*|trop|plus|moins|sans|alz\\w*|abbass\\w*|togli|mut\\w*|tropp\\w*|piu|meno|senza|aument\\w*|diminu\\w*|reduz\\w*|tir[ae]|mais|demais|sem",
	"कम|ज्यादा|बढ|घट|धीम|तेज|बंद|म्यूट|हट|बिना|下げ|上げ|小さく|大きく|消|ミュート|オフ|なし|调|調|小|大|静音|靜音|关|關|低|高|去掉|没有|不要",
);
const THE_MUSIC_THERE = new RegExp(`(?<![\\p{L}])(?:the|this|that|my|our|its|la|el|le|l|il|lo|o|a|ma|mi|minha) (?:[\\p{L}]+ )?(?:${MUSIC})(?![\\p{L}])|(?:音楽|BGM|bgm|曲)[はを]|[把将將]`, "u");
/** "Music at 20% volume please, something jazzy", in a video without any: the clips were to be played at 20% (Qwen 3.5 4B, 2026-12-31). */
export function wantsMusic(request: string): boolean {
	const words = saidWords(request);
	return soundTracksNamed(request).includes("music") && !ITS_OWN_FILE.test(words) && !THE_MUSIC_THERE.test(words) && !CHANGES_IT.test(words);
}

/** What only an `add` takes. */
const OF_AN_ADD = ["start", "duration", "volume", "trackId", "fadeIn", "fadeOut"];

/**
 * The tool's own fields, as the model writes them where it is not asked in plain words (a guest's video). For "Add some
 * upbeat background music" it wrote a `list` that also said when, how long and how loud, and then told the list as the
 * music (Qwen3 4B, 2026-12-31). Who orders a sound and says that much means the sound; `add` finds it by its kind.
 */
export function soundAsMeant(args: Record<string, unknown>, request: string): Record<string, unknown> {
	if (args.op !== "list" || !OF_AN_ADD.some((field) => args[field] !== undefined && args[field] !== null)) return args;
	const order = politeOrder(request) ?? request;
	return !asksSomething(order) && (ordersAnEdit(order) || wantsMusic(order) || asksForASound(order)) ? { ...args, op: "add" } : args;
}

const number = (value: unknown, otherwise = 0) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
const rounded = (value: number) => Math.round(value * 100) / 100;
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

/** Stretches that follow each other are one: "for the last two clips". */
const joined = (parts: readonly Stretch[]): Stretch[] =>
	[...parts].sort((a, b) => a.start - b.start).reduce<Stretch[]>((all, one) => {
		const last = all.at(-1);
		return last && one.start - last.end < 0.05 ? [...all.slice(0, -1), { start: last.start, end: Math.max(last.end, one.end) }] : [...all, one];
	}, []);

/** "To the end of the second clip" was given the end of the video (Qwen 3.5 4B, 2026-12-31): when each clip is seen, right where it is asked. */
function whenEachIsSeen(clips: readonly TimelineClip[]): string {
	const seen = clips.filter(({ kind, on }) => kind === "media" && on !== "audio" && on !== "background").map(({ start = 0, duration = 0 }) => ({ start: rounded(start), end: rounded(start + duration) })).sort((a, b) => a.start - b.start);
	return seen.length > 1 && seen.length <= 12 ? `Clips: ${seen.map(({ start, end }, i) => `clip ${i + 1} starts at ${start} and ends at ${end}`).join(", ")}` : "";
}

/**
 * `cuts`: where one clip follows another, when the message is for all of those places ("between the clips"). `when`: the
 * time it is for, where that could be read ("on the last clip"). Null: a file of their own is meant, or a voice.
 */
export function addsASound(request: string, clips: readonly TimelineClip[], duration: number, cuts: readonly number[] | null, when: readonly Stretch[] | "unclear" | null = null): PlainForm | null {
	const words = saidWords(request);
	const tracks = soundTracksNamed(request);
	const music = tracks.includes("music");
	if (duration <= 0 || ITS_OWN_FILE.test(words) || (tracks.includes("narration") && !music)) return null;
	if (!music && ELSEWHERE.test(words) && !IN_THE_LIBRARY.test(words)) {
		return { lines: "", schema: object({ effect: { type: "string", enum: [NOTHING_LIKE_IT] } }), asksBack: () => "director.noSuchSound", steps: async () => null };
	}
	const effect = !music && (cuts !== null || AN_EFFECT.test(words));
	const old = music && (INSTEAD.test(words) || OTHER_MUSIC.test(words)) && !ADDS_MORE.test(words) ? clips.filter(({ id }) => clipsOfSound("music", clips).includes(id)) : [];
	const fades = music && FADES.test(words);
	const parts = when && when !== "unclear" && !old.length ? joined(when) : [];
	// "That fades out at the end": that is when it goes away.
	const whole = old.length > 0 || parts.length > 0 || (fades ? when !== "unclear" : !saysWhen(request));
	const partOfTheOld = old.length > 0 && (when !== null || (!fades && saysWhen(request)));
	const end = rounded(duration);
	const second = { type: "number", minimum: 0 };
	const fade = { type: "number", minimum: 0, maximum: 20 };
	const times = whole ? "" : `,"from":0,"until":${end}`;
	const forms: Array<[Record<string, unknown>, string]> = [
		...(effect ? [] : ([[object({ music: { type: "string", enum: KINDS }, ...(whole ? {} : { from: second, until: second }), ...(fades ? { in: fade, out: fade } : {}) }), `{"music":"<kind>"${times}${fades ? ',"in":<seconds>,"out":<seconds>' : ""}}: music${whole ? "" : ` from one second of the video to another, 0 is its beginning and ${end} its end`}${fades ? ". in: over how many seconds it comes in at the start, 0 if not asked for, else 2 unless they say. out: the same for how it goes away at the end" : ""}`]] as Array<[Record<string, unknown>, string]>)),
		...(music ? [] : ([[object({ effect: { type: "string", enum: [...Object.keys(EFFECTS), NOTHING_LIKE_IT] }, ...(cuts ? {} : { at: { type: "array", items: second, minItems: 1, maxItems: 20 } }) }), `{"effect":"<sound>"${cuts ? "" : ',"at":[<second>]'}}: a sound effect${cuts ? " at every cut" : ", once at each of these seconds of the video"}`]] as Array<[Record<string, unknown>, string]>)),
	];
	return {
		lines: [forms.length > 1 ? "ONE of these:" : "This:", ...forms.map(([, line]) => line), ...(effect ? [] : [`<kind> is the closest of: ${KINDS.join(", ")}. "calm" where they do not say which`]), ...(music ? [] : [`<sound> is one of: ${Object.keys(EFFECTS).join(", ")}. "${NOTHING_LIKE_IT}" for any other sound: ${NOT_IN_IT}`]), ...(whole && (music || cuts) ? [] : [whenEachIsSeen(clips)].filter(Boolean))].join("\n"),
		schema: forms.length > 1 ? { anyOf: forms.map(([form]) => form) } : forms[0][0],
		cannotBe: ({ from, until, at }) =>
			from !== undefined && number(until) <= number(from) ? '"until" comes after "from"' : [from, ...(Array.isArray(at) ? at : [])].some((one) => number(one) > duration) ? `the video ends at ${end} s` : undefined,
		// "Replace the music on the last clip": all of it would go.
		asksBack: ({ effect: wanted }) => (wanted === NOTHING_LIKE_IT ? "director.noSuchSound" : partOfTheOld ? "director.failed" : undefined),
		steps: async ({ music: kind, from, until, in: comes, out: goes, effect: name, at }, read) => {
			const quiet = QUIETLY.test(words);
			const percent = HOW_LOUD.exec(saidWords(partOf(request)?.rest ?? request));
			const told = percent ? Math.min(4, Number(percent[1]) / 100) : LOUDLY.test(words) ? ALONE : undefined;
			if (typeof name === "string") {
				const where = cuts?.map((cut) => cut - (RISES[name] ?? 0)) ?? (Array.isArray(at) ? at : [at]).map((one) => number(one));
				const itself = EFFECTS[name] ?? 0;
				const starts = [...new Set(where.map((one) => rounded(Math.max(0, Math.min(one, duration - (name === GOES_ON ? 1 : itself))))))];
				if (!starts.length) return null;
				const rest = rounded(duration - Math.max(...starts));
				const lasts = name === GOES_ON ? rest : Math.min(itself, rest);
				return [{ tool: TOOL, args: { op: "add", search: name, start: starts.length > 1 ? starts : starts[0], ...(lasts !== itself ? { duration: lasts } : {}), ...(told !== undefined ? { volume: told } : quiet ? { volume: 0.4 } : {}) }, says: `${name} sound at ${starts.join(" s, ")} s${cuts ? ", at every cut" : ""}` }];
			}
			if (typeof kind !== "string") return null;
			const rows = await Promise.all(clips.filter(({ kind: is }) => is === "media").map(async ({ id }) => ({ id, ...(await read(id)) })));
			const before = rows.filter(({ id }) => old.some((one) => one.id === id));
			const heard = rows.some(({ mediaType, volume, id }) => mediaType !== "image" && number(volume, 1) > 0 && !old.some((one) => one.id === id));
			const volume = told ?? (before.length ? number(before[0].volume, 1) : quiet || heard ? UNDER_THE_CLIPS : ALONE);
			const [fadeIn, fadeOut] = [number(comes), number(goes)];
			const itsOld = { start: Math.min(...old.map(({ start }) => number(start))), end: Math.max(...old.map((one) => number(one.start) + number(one.duration))) };
			const added = (before.length ? [itsOld] : parts.length ? parts : [whole ? { start: 0, end: duration } : { start: number(from), end: Math.min(number(until, duration), duration) }]).map(({ start, end: ends }): Step => ({
				tool: TOOL,
				args: { op: "add", category: "music", search: kind, start: rounded(start), duration: rounded(ends - start), volume, ...(fadeIn > 0 ? { fadeIn } : {}), ...(fadeOut > 0 ? { fadeOut } : {}) },
				says: `${kind} music from ${rounded(start)} s to ${rounded(ends)} s${told !== undefined ? ` at ${Math.round(told * 100)}%` : volume <= UNDER_THE_CLIPS ? ", quietly, so that the clips are heard" : ""}${fadeIn > 0 ? `, it fades in over ${fadeIn} s` : ""}${fadeOut > 0 ? `, it fades out over ${fadeOut} s` : ""}${NOT_THERE.test(words) ? " (what they asked for is not in the library, this is the closest: say that)" : ""}`,
			}));
			// The new one first: where it cannot be made, the old one stays.
			return before.length ? [...added, { tool: "editor_edit_clip", args: { op: "delete", clipIds: before.map(({ id }) => id) }, says: "the music that was there is gone" }] : added;
		},
	};
}
