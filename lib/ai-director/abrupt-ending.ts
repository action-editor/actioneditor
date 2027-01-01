/**
 * "The ending feels abrupt", "the video stops too suddenly": what is wanted then, as the order it is. A setting that
 * changes nothing was written for it, on the first clip, and "Done." told (Qwen 3.5 4B, 2026-12-31).
 *
 * Read only where nothing else is said. Pure: complaints.ts puts the order in the message's place.
 */

import { plain } from "./translate-request";

const [RATHER_EN, RATHER_ES, RATHER_FR, RATHER_IT, RATHER_PT] = [
	"(?: (?:a bit|a little|kind of|sort of|way|too|so|very|really|rather|pretty|somewhat|just|quite))*",
	"(?: (?:demasiado|muy|un poco|algo|tan|bastante|de forma|de manera))*",
	"(?: (?:trop|tres|un peu|assez|vraiment|bien))*",
	"(?: (?:troppo|molto|un po|un poco|cosi|piuttosto|in modo))*",
	"(?: (?:muito|um pouco|meio|tao|bastante|demais|de forma))*",
];
const SAID: ReadonlyArray<readonly [RegExp, string]> = [
	[
		new RegExp(
			`^(?:(?:i (?:think|feel|find)(?: that)?|but|and|now|hmm+|ok(?:ay)?|well) )*(?:(?:(?:the|my|this|its|that|video) )*(?:end|ending|finish|outro)(?: of (?:the|my|this) (?:video|reel|film|movie))?(?: (?:is|feels?|looks?|seems?|sounds?|comes))?|(?:(?:the|my|this) (?:video|reel|film|movie)|it) (?:just )?(?:ends|finishes|stops|cuts off))${RATHER_EN} (?:abrupt|abruptly|sudden|suddenly|harsh|harshly|out of nowhere)$`,
			"u",
		),
		"Fade out the last clip",
	],
	[new RegExp(`^(?:pero |y |creo que )*(?:(?:el|mi) (?:final|fin|cierre)(?: del? (?:video|el video))?(?: (?:es|se siente|queda|parece|resulta|esta|se ve))?|(?:el|mi|este) (?:video|reel) (?:se )?(?:termina|acaba|para|corta))${RATHER_ES} (?:abrupt[oa]|abruptamente|brusc[oa]|bruscamente|repentin[oa]|repentinamente|de golpe|de repente)$`, "u"), "Haz un fundido de salida en el último clip"],
	[new RegExp(`^(?:mais |et |je trouve que )*(?:la fin(?: de (?:la|ma) video)?(?: (?:est|semble|parait|arrive))?|(?:la|ma|cette) video (?:se termine|finit|s arrete|se coupe|s acheve))${RATHER_FR} (?:abrupte?|abruptement|brusque|brusquement|brutale?|brutalement|soudaine?|soudainement|d un coup)$`, "u"), "Fais un fondu de sortie sur le dernier clip"],
	[new RegExp(`^(?:ma |e |secondo me )*(?:(?:la fine|il finale)(?: del video)?(?: (?:e|sembra|risulta|arriva))?|(?:il|questo) video (?:finisce|termina|si (?:interrompe|ferma)))${RATHER_IT} (?:brusc[oa]|bruscamente|improvvis[oa]|improvvisamente|all improvviso|di colpo|repentin[oa]|nett[oa])$`, "u"), "Fai una dissolvenza in uscita sull'ultima clip"],
	[new RegExp(`^(?:mas |e |acho que )*(?:(?:o|meu) (?:final|fim)(?: do video)?(?: (?:e|esta|parece|ficou|fica))?|(?:o|meu|este) video (?:termina|acaba|para|corta))${RATHER_PT} (?:abrupt[oa]|abruptamente|brusc[oa]|bruscamente|repentin[oa]|repentinamente|de repente|do nada)$`, "u"), "Adicione um fade-out no último clipe"],
	[/^(?:लेकिन |मुझे )*(?:(?:वीडियो (?:का |की )?)?(?:अंत|आखिर|एंडिंग)(?: (?:बहुत|थोडा|काफी|कुछ))* अचानक(?: (?:सा|से|है|हैं|लगता है|लग रहा है|हो जाता है|आता है))*|वीडियो (?:(?:बहुत|काफी) )?अचानक (?:से )?(?:खत्म|बंद|रुक)(?: \S+){0,3})$/u, "आखिरी क्लिप को फेड आउट करो"],
	[/^(?:(?:動画の|ビデオの)?(?:終わり(?:方)?|ラスト|最後|エンディング)(?:が|は)(?:ちょっと|少し|とても|すごく|かなり|なんか)*(?:唐突|急|いきなり|突然)(?:すぎる?|過ぎる?|な(?:感じ|気)がする|に感じる|だ|です|ます)*(?:ね|よ)?|(?:動画|ビデオ)(?:が|は)(?:急に|いきなり|突然|唐突に)(?:終わ|切れ|止ま)\S{0,6})$/u, "最後のクリップをフェードアウトして"],
	[/^(?:(?:视频|視頻|影片)的?)?(?:(?:结尾|結尾|结束|結束|片尾)(?:得|的?地方)?(?:有点|有點|太|很|过于|過於|非常)*(?:突然|突兀|仓促|倉促|生硬)(?:了|啦)?|(?:视频|視頻|影片)?突然(?:就)?(?:结束|結束|停|断)(?:了|掉了?)?)$/u, "让最后一个片段淡出"],
];

/** The order such a message is, in its own language. */
export function endsAbruptly(request: string): string | null {
	const words = plain(request).replace(/[’'-]/g, " ").replace(/[.!…。！,，、]+/g, " ").replace(/\s+/g, " ").trim();
	return SAID.find(([says]) => says.test(words))?.[1] ?? null;
}
