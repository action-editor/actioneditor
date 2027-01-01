/**
 * "Remove …", "take … off", "I don't want …", "… हटाओ", "…を消して", "去掉…": what says that something is to go.
 *
 * Shared by edit-words.ts (a look, "take the blur off") and taken-off.ts (a transition, a zoom, a title's shadow).
 *
 * Pure strings and patterns, for text without accents and in lower case (`saidWords`).
 */

const DO_NOT = "(?:do not|don ?t)(?: (?:really|actually))? (?:want|like|need)";
/** In front of what goes. */
export const TAKE = [
	`remove|delete|drop|clear|cancel|reset|ditch|get rid of|(?:take|turn|switch) (?:off|away|out)|no more|(?:i )?(?:${DO_NOT}|hate|dislike)`,
	"quit\\w*|elimin\\w*|borr(?:a|ar|e)|sac(?:a|ar|ale)|no (?:me gustan?|quiero|necesito)",
	"retir\\w*|enlev\\w*|supprim\\w*|ot(?:e|er|ez)|(?:je )?(?:n aime|ne veux) (?:pas|plus)",
	"togli\\w*|rimuov\\w*|lev(?:a|are)|non (?:mi piac(?:e|ciono)|voglio)",
	"tir(?:e|a|ar)|remov[ae]\\w*|apag(?:a|ar|ue)|(?:eu )?nao (?:gosto (?:d[aeo]s?)|quero)",
].join("|");

/** Around it, in English: "take the blur off". */
export const TAKE_AROUND = ["take|turn|switch|get", "off|away|out"] as const;

/** `others` with what says behind it, or in Chinese in front of it as well, that it goes. The thing is the first group. */
export const goesInOtherScripts = (others: string): RegExp[] =>
	[
		`((?:${others})[\\p{L}\\p{M}]*)(?: (?:इफेक्ट|फिल्टर|प्रभाव))?(?: (?:को|भी|सब|पूरी तरह))* (?:हटा|निकाल|नहीं चाहिए|नही चाहिए)[\\p{L}\\p{M}]*`,
		`((?:${others})し?)(?:効果|エフェクト|フィルター?|加工)?[をはも]?(?:全部|すべて|全て)?(?:消し|外し|はずし|取っ|取り除い|なくし|無くし|解除し|削除し|やめ|オフにし|いらない|要らない|不要)て?`,
		`((?:${others}))(?:效果|特效|滤镜|濾鏡)?(?:全部|都)?(?:去掉|去除|移除|取消|删除|刪除|删掉|刪掉|关闭|關閉|关掉|關掉)了?`,
		`(?:去掉|去除|移除|取消|删除|刪除|删掉|刪掉|关闭|關閉|关掉|關掉|不要|不想要|不需要|不喜欢|不喜歡)了?((?:[^,，。!！]*的)?(?:所有|全部|一切|那个|那個|这个|這個)?(?:第|最[后後])?[一二三四五六七八九十两兩\\d]*[个個处處]?(?:${others}))(?:效果|特效|滤镜|濾鏡)?(?=[吧了。!！\\s]*$)`,
	].map((pattern) => new RegExp(pattern, "u"));

/** What joins such a thing to the clip it is on: "the blur ON the last clip". */
export const ON_IT = /^ ?(?:(?:effect|filter|look|level|animation) )?(?:from|on|off?|in|to|for|del?|en|al?|sur|dans|du|aux?|di|dell[oa]?|dal(?:l|la)?|su|sull?a?|nell?a?|n[oa]|d[oa]|ao) (?=\S)/;
