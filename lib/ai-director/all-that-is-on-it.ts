/**
 * "Remove everything I added to the last clip", "make it normal again", "reset it", in eight languages: all that was put
 * on a clip is to go, and the clip stays. A model in the browser deleted the clip for "Reset the last clip" and doubled
 * it for "Remets le dernier clip comme avant" (Qwen 3.5 4B, 2026-12-31).
 *
 * Pure. taken-off.ts works out what that is, what-stays.ts and agent-loop.ts ask whether a message says so.
 */

import { TAKE } from "./take-words";
import { anyOf } from "./translate-request";

/** As `saidWords` has it. */
export const ALL_OF_IT = anyOf(
	`(?:${TAKE}|undo) (?:(?:everything|all|anything)(?: (?:that |of what )?(?:i|we|you)(?: (?:have|ve|had))? (?:added|put|did|done|changed|applied|made)| (?:of )?(?:the|my) (?:edits|changes|additions))?|what (?:i|we|you)(?: (?:have|ve|had))? (?:added|put|did|done|changed|applied|made))(?= (?:to|from|on|of|in) )|(?<=(?:make|get|set|turn|bring|put|return|restore) (?:[^ ]+ ){1,5}?)(?:back )?(?:to )?(?:normal(?: again)?|(?:how|the way|as|like) it was(?: before| originally| at first)?|(?:its|the) original (?:state|look|version|form))(?= |$)|reset(?: (?:everything|all)(?: (?:on|in|about|of))?)?(?= )|start(?: all)? over(?: again)? with(?= )`,
	"(?:quit\\w*|elimin\\w*|borr(?:a|ar|e)|deshaz) todo(?: lo que (?:le )?(?:he |hemos )?(?:anad\\w+|agreg\\w+|puse|puest[oa]|hice|hecho|cambi\\w+|aplic\\w+))?(?= (?:al?|del?|en) )|(?<=(?:deja|dejar|pon|haz|devuelve|regresa) (?:[^ ]+ ){1,5}?)(?:como (?:estaba|era)(?: antes| al principio)?|normal(?: (?:otra vez|de nuevo))?|a (?:la normalidad|su estado original))(?= |$)|(?:restablece|restablecer|resetea|resetear|reinicia|reiniciar)(?= )",
	"(?:enlev\\w*|supprim\\w*|retir\\w*|annul\\w*) tout(?: ce que (?:j ai|nous avons|on a) (?:ajoute|mis|fait|change|applique))?(?= (?:a|au|aux|sur|de|du|dans) )|(?<=(?:remets|remettre|rends|laisse|ramene) (?:[^ ]+ ){1,5}?)(?:comme (?:avant|(?:il|elle) etait(?: avant)?|au debut)|a la normale|normale?|a son etat (?:d origine|original|initial))(?= |$)|reinitialise[rz]?(?= )",
	"(?:togli\\w*|rimuov\\w*|elimin\\w*|annull\\w*) tutto(?: (?:quello|cio) che ho (?:aggiunto|messo|fatto|cambiato|applicato))?(?= (?:a|al|all|alla|da|dal|dall|dalla|su|sul|sull|sulla) )|(?<=(?:rimetti|riporta|fai tornare|lascia|metti|rendi) (?:[^ ]+ ){1,5}?)(?:com era(?: prima| all inizio)?|come (?:prima|all inizio)|(?:alla normalita|normale)(?: di nuovo)?|allo stato (?:originale|iniziale))(?= |$)|(?:reimposta|ripristina|resetta)(?= )",
	"(?:tir(?:e|a|ar)|remov[ae]\\w*|apag(?:a|ar|ue)|desfa[cz]\\w*) tudo(?: o que (?:eu )?(?:adicionei|coloquei|fiz|mudei|apliquei|pus))?(?= (?:a|ao|d[eao]|n[ao]) )|(?<=(?:deixe|deixa|volte|coloque|ponha|traga) (?:[^ ]+ ){1,5}?)(?:como (?:estava|era)(?: antes| no inicio)?|(?:ao )?normal(?: (?:de novo|outra vez))?|ao estado original)(?= |$)|(?:redefina|resete|reinicie)(?= )",
	"(?<= से )(?:सब ?कुछ|सभी बदलाव|सारे बदलाव) हटा(?:ओ|एं| दो)?|(?:को )?(?:पहले जैसा|सामान्य|नॉर्मल|रीसेट) (?:कर(?:ो|ें| दो| दें)|बना(?:ओ| दो))|(?:に追加した(?:もの|内容)|の(?:加工|編集|変更))(?:を|は)?(?:全部|すべて|全て)?(?:を)?(?:消して|外して|なくして|取り消して|削除して)|を?(?:元|もと)(?:の状態|通り)?に(?:戻し|もどし)て|を?(?:リセット|初期化)して|(?:上|里|裡)?(?:我)?(?:添?加|做|改)?的(?:所有|全部|一切)(?:效果|修改|改动|改動|编辑|編輯|东西|東西)|(?:恢复|恢復|变回|變回|还原|還原|回到)(?:成|到|为|為)?(?:原样|原狀|原状|原樣|正常|原来的?样子|原來的?樣子)|重置|重设|重設|还原|還原|复原|復原",
);
/** "PUT the last clip back to normal". */
export const BRINGS_BACK = /(?<![\p{L}\p{N}])(?:make|get|set|turn|bring|put|return|restore|deja|dejar|pon|haz|vuelve a|devuelve|regresa|remets|remettre|rends|laisse|ramene|rimetti|riporta|fai tornare|lascia|metti|rendi|deixe|deixa|volte|coloque|ponha|traga)(?![\p{L}\p{N}])/gu;
