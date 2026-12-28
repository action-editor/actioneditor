/**
 * Two talks written for this test, one in English and one in Hindi, with the
 * moments worth clipping and the stretches a good editor leaves out marked in
 * the text: `{{good:name}} … {{/}}` and `{{trap:name}} … {{/}}`. The marks and
 * the punctuation are taken out, and each word gets a time, so the clip finder
 * reads what speech-to-text gives it.
 */

import type { SttWord } from "@/lib/clip/segment-detection";

const ENGLISH = `
{{trap:mic check}}Okay is this on, can you hear me? Yeah, okay, let me just move this closer. Testing, one, two. Alright, I think we're rolling, so we'll cut this bit out later.{{/}}

So hi, I'm Dana, I run a bakery called Third Street Bread with my brother, and today I was asked to talk a bit about how we got here, and what I'd tell somebody who's thinking about opening a food business. I'll try to keep it short, but you know me.

{{good:nine items}}The worst advice I ever got was to say yes to every customer. In our first year we said yes to everything. Wedding cakes, gluten free, vegan, delivery at five in the morning. We were making forty different things, and we were losing money on thirty of them. The day we cut the menu down to nine items, sales went up by a third in two months. Nobody missed the other thirty one. If you run a small business, your menu is not a wish list, it's a promise, and you can only keep so many promises.{{/}}

And my brother, he's the numbers person, he's sitting over there laughing, because he'd been telling me that for months.

{{trap:needs the story before it}}So going back to what I said before about the second one, that's also why the other thing didn't work, because he'd already told them no by then, and you remember how that turned out, so yeah, same story really.{{/}}

{{good:three in the morning}}People ask me why we start at three in the morning. It isn't because we love getting up. Bread dough is alive, and it doesn't care about your schedule. If the dough rests for eighteen hours, the bread keeps for five days. If you rush it in two hours, it's stale by dinner. So every loaf you buy from us today was started yesterday. The secret ingredient is time, and it's the only ingredient the supermarket can't afford.{{/}}

We found the place on Third Street through a friend of a friend. It used to be a shoe repair shop, and it still smelled like glue for the first month, which is not what you want in a bakery.

{{trap:sponsor}}Quick thank you to our sponsor FlourHub, who make this series possible. If you order flour online, go to FlourHub dot com slash Dana, and use the code BREAD for fifteen percent off your first order. That's FlourHub dot com slash Dana. Okay, back to it.{{/}}

{{good:the oven died}}The scariest day was when the oven died. It was the twenty third of December, we had three hundred orders for the next morning, and at four in the afternoon the big oven just went dark. The repair man said January. So I put one message on our page. I said, if you live near Third Street and you have an oven, we need you tonight. Sixty one people came. We handed out dough with little notes on how to bake it, and by six in the morning they were walking back in with hot bread in their arms. Every single order went out. I cried into the till.{{/}}

My mother still tells that story to everyone, and every time the number gets bigger. I think we're at two hundred neighbors now.

{{good:times four}}Here is how we set a price, and it takes ten seconds. Take what the ingredients cost, and multiply by four. One part pays for the ingredients, one part pays the people, one part pays the rent and the power, and the last part is yours. If nobody will pay that price, don't lower it, change the product. We did that with our croissants. They cost us one dollar ten to make, so they're four forty, and they sell out by nine.{{/}}

{{trap:water and the fridge}}Can you pass me the water? Thanks. Sorry, the fridge is making that noise again, can you hear it? Hold on. Okay. Where was I? Right, right, the staff thing.{{/}}

{{good:the bus driver}}I stopped hiring for experience. I hire people who show up ten minutes early and ask a question I can't answer. I can teach anyone to shape a loaf in three weeks. I can't teach anyone to care that it's crooked. Our best baker was a bus driver for eleven years. He'd never made bread in his life, and in his trial shift he cleaned a shelf nobody asked him to clean. I gave him the job before the bread was out of the oven.{{/}}

He's been with us four years now. He does the morning shift with Lena, and they have this whole thing with the radio, don't even ask.

{{trap:the landlord}}And then there was the thing with the landlord, which, I probably shouldn't tell that one while he's still the landlord. Anyway. It was a whole thing. Maybe another time.{{/}}

{{good:the five o'clock shelf}}We used to throw away thirty loaves a night. That's about ninety dollars, every night, in the bin. Now at five o'clock we put whatever is left on one shelf, and you pay what you want. Some people pay a dollar, some people pay ten. We throw away two loaves a night now, and that shelf brings in more than the bin ever saved us. The funny part is who pays the most. It's the students.{{/}}

Someone wrote about that shelf in the local paper, and for a week we had a line around the corner at five, which sort of defeated the purpose.

{{good:one Saturday}}If you want to open a food business, do this first. Work one full Saturday in somebody else's. Not a quiet Tuesday, a Saturday. Stand there for eleven hours, burn your hand, get shouted at about a sandwich, mop the floor, and go home. If you wake up on Sunday and you still want it, you're ready. Most people don't, and that Saturday just saved them eighty thousand dollars.{{/}}

That's basically it, I think. I don't know, what else.

{{trap:sign off}}So yeah, next week I'm talking to Marco who does the coffee, so if you have questions for Marco send them in. Thanks for listening, don't forget to subscribe, and I'll see you next time. Is that good, did we get it? Okay, you can turn it off.{{/}}
`;

const HINDI = `
{{trap:mic check}}हैलो हैलो, आवाज़ आ रही है क्या? एक मिनट, माइक थोड़ा पास कर लेता हूँ। हाँ, अब ठीक है, शुरू करते हैं।{{/}}

नमस्ते दोस्तों, मेरा नाम राकेश है, और मैं जयपुर में एक छोटी सी चाय की दुकान चलाता हूँ। आज मैं आपको बताऊँगा कि मैंने यह काम कैसे शुरू किया।

{{good:eight hundred rupees}}पाँच साल पहले मेरे ऊपर तीन लाख रुपये का कर्ज़ था। नौकरी चली गई थी, और घर में दो बच्चे थे। मेरे पास सिर्फ़ आठ सौ रुपये बचे थे। मैंने उन पैसों से एक पुराना स्टोव ख़रीदा, और स्टेशन के बाहर खड़ा हो गया। पहले दिन मैंने बारह कप चाय बेची। आज मैं रोज़ छह सौ कप बेचता हूँ, और कर्ज़ पूरा चुक गया है। शुरुआत छोटी हो सकती है, लेकिन शुरुआत होनी चाहिए।{{/}}

{{good:crush the ginger}}लोग पूछते हैं कि मेरी चाय में ऐसा क्या है। कोई राज़ नहीं है। मैं अदरक को पीसता नहीं, कूटता हूँ। पीसने से अदरक कड़वा हो जाता है, कूटने से उसकी ख़ुशबू निकलती है। और दूध हमेशा बाद में डालता हूँ, जब चायपत्ती अपना रंग छोड़ चुकी हो। बस यही दो बातें याद रखो, घर की चाय भी दुकान जैसी बनेगी।{{/}}

{{trap:sponsor}}इस वीडियो के स्पॉन्सर हैं मसाला मार्ट। उनकी वेबसाइट पर जाइए, और कोड चाय दस लगाइए, आपको दस प्रतिशत की छूट मिलेगी। चलिए, आगे बढ़ते हैं।{{/}}

{{good:the old man's envelope}}एक बूढ़े बाबा रोज़ सुबह आते थे, चाय पीते थे, और पैसे नहीं देते थे। मैंने कभी माँगे भी नहीं। एक दिन वे एक लिफ़ाफ़ा देकर चले गए। उसमें दो साल का पूरा हिसाब लिखा था, एक एक कप का, और पूरे पैसे रखे थे। साथ में एक चिट्ठी थी, तुमने कभी पूछा नहीं, इसलिए मैं भूला नहीं। उस दिन मुझे समझ आया कि इज़्ज़त देना सबसे सस्ता और सबसे बड़ा निवेश है।{{/}}

{{trap:the horn}}अरे भाई, थोड़ा हॉर्न कम बजाओ, यहाँ रिकॉर्डिंग चल रही है। हाँ, एक सेकंड, गैस बंद कर दूँ। हाँ तो मैं क्या कह रहा था।{{/}}

{{good:who comes back}}अगर आप अपना काम शुरू करना चाहते हैं, तो पहले महीने मुनाफ़े के बारे में मत सोचिए। सिर्फ़ यह गिनिए कि कितने लोग दोबारा आए। पहली बार तो कोई भी आ जाता है, दोबारा वही आता है जिसे आपका काम पसंद आया। मेरे यहाँ सौ में से सत्तर लोग दोबारा आते हैं, और यही मेरी असली कमाई है।{{/}}

{{trap:sign off}}तो आज के लिए इतना ही। वीडियो अच्छा लगा हो तो लाइक कीजिए, चैनल को सब्सक्राइब कीजिए, और अगले हफ़्ते मिलते हैं। ठीक है, अब बंद कर दो।{{/}}
`;

export interface Marked {
	kind: "good" | "trap";
	name: string;
	start: number;
	end: number;
}

export interface Talk {
	id: string;
	lang: string;
	words: SttWord[];
	marks: Marked[];
	/** Clips asked for: one fewer than the good moments in English, all of them in Hindi. */
	want: number;
	seconds: number;
}

/** Words with times: longer words take longer, a sentence ends in a pause, a paragraph in a longer one. */
function timed(source: string): { words: SttWord[]; marks: Marked[] } {
	const words: SttWord[] = [];
	const marks: Marked[] = [];
	let at = 0.6;
	let open: { kind: "good" | "trap"; name: string; from: number } | null = null;
	for (const paragraph of source.trim().split(/\n\s*\n/)) {
		for (const piece of paragraph.split(/(\{\{[^}]*\}\})/)) {
			const mark = piece.match(/^\{\{(?:(good|trap):([^}]*)|\/)\}\}$/);
			if (mark) {
				if (mark[1]) open = { kind: mark[1] as "good" | "trap", name: mark[2], from: words.length };
				else if (open) {
					marks.push({ kind: open.kind, name: open.name, start: words[open.from].start, end: words[words.length - 1].end });
					open = null;
				}
				continue;
			}
			for (const token of piece.split(/\s+/).filter(Boolean)) {
				const bare = token.replace(/[.,!?;:"“”।]/g, "");
				if (!bare) continue;
				const length = 0.11 + 0.05 * [...bare].length;
				words.push({ text: bare, start: Number(at.toFixed(2)), end: Number((at + length).toFixed(2)) });
				at += length + (/[.!?।]$/.test(token) ? 0.55 : /[,;:]$/.test(token) ? 0.2 : 0.04);
			}
		}
		at += 0.6;
	}
	return { words, marks };
}

function talkOf(id: string, lang: string, source: string, want: number): Talk {
	const { words, marks } = timed(source);
	return { id, lang, words, marks, want, seconds: words[words.length - 1].end };
}

export const ENGLISH_TALK = talkOf("en-bakery", "en", ENGLISH, 6);
export const HINDI_TALK = talkOf("hi-tea-stall", "hi", HINDI, 4);

export interface ClipLike {
	start_sec: number;
	end_sec: number;
	title: string;
}

export interface ClipJudged {
	start: number;
	end: number;
	title: string;
	/** The marked moment it is, or null when it is neither. */
	is: { kind: "good" | "trap"; name: string } | null;
	/** Starts and ends where the moment does (1.5 s at the start, 3 s at the end). */
	clean: boolean;
}

export interface ClipScoreCard {
	good: number;
	goodThere: number;
	traps: number;
	other: number;
	clean: number;
	clips: ClipJudged[];
}

const shared = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/** Which marked moment each clip is. A clip is a moment when it holds most of it and is mostly it. */
export function judgeClips(talk: Talk, clips: ClipLike[]): ClipScoreCard {
	const judged = clips.map((c): ClipJudged => {
		const span = { start: c.start_sec, end: c.end_sec };
		const length = Math.max(0.1, span.end - span.start);
		let best: Marked | null = null;
		let bestShare = 0;
		for (const mark of talk.marks) {
			const both = shared(span, mark);
			const ofMark = both / (mark.end - mark.start);
			const ofClip = both / length;
			const is = mark.kind === "good" ? ofMark >= 0.55 && ofClip >= 0.55 : ofClip >= 0.4;
			if (is && ofClip > bestShare) {
				best = mark;
				bestShare = ofClip;
			}
		}
		return {
			start: Number(span.start.toFixed(1)),
			end: Number(span.end.toFixed(1)),
			title: c.title,
			is: best ? { kind: best.kind, name: best.name } : null,
			clean: best?.kind === "good" && Math.abs(span.start - best.start) <= 1.5 && Math.abs(span.end - best.end) <= 3,
		};
	});
	const names = new Set(judged.filter((c) => c.is?.kind === "good").map((c) => c.is?.name));
	return {
		good: names.size,
		goodThere: talk.marks.filter((m) => m.kind === "good").length,
		traps: judged.filter((c) => c.is?.kind === "trap").length,
		other: judged.filter((c) => !c.is).length,
		clean: judged.filter((c) => c.clean).length,
		clips: judged,
	};
}

export interface PickedClip extends ClipLike {
	/** "llm", or "heuristic" when the app filled in clips cut at pauses because the model gave none. */
	detection_method?: string;
}

/** Scores the clips the model chose itself. What the app's rules filled in is not its work. */
export function judgeModelClips(talk: Talk, found: PickedClip[]) {
	const own = found.filter((s) => s.detection_method === "llm");
	const card = judgeClips(talk, own);
	const wanted = Math.min(talk.want, card.goodThere);
	const why = [
		own.length < found.length ? `the model gave ${own.length || "no"} clips and the app's rules ${found.length - own.length}` : "",
		card.good < wanted ? `${card.good} of ${wanted} good moments` : "",
		card.traps ? `${card.traps} it should have left out` : "",
	].filter(Boolean).join("; ");
	return { ok: why === "", why, method: own.length === 0 ? "heuristic" : own.length < found.length ? "mixed" : "llm", want: talk.want, ...card };
}
