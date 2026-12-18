/**
 * 224 card texts for scripts/text-embed-parity.ts: the ready-to-read
 * text a card record carries (lib/source/store/records/cards.ts readyText:
 * "Said", "Seen", "In frame", "On screen", "About"), which is what a card's
 * meaning vector is made from.
 *
 * The rows are made the way test/source-store-records.test.ts makes its
 * podcast (its host and guest lines are the first video here), then nine
 * more videos of the kinds the app indexes: a factory tour, a webinar with
 * slides, a house walkthrough, a recipe, a fitness ad, a phone review, a
 * travel vlog, and two not in English (a Spanish interview; a French product
 * video with Chinese on-screen text). Scene descriptions stay in English, as
 * the caption models write them. Each video's rows go through the real
 * cardsFromRows, so the texts are the records' own.
 *
 * Deterministic: no clock, no randomness, no network.
 */

import type { CardIn, CardSignpostIn } from "../lib/source/store/records/cards";
import { cardsFromRows } from "../lib/source/store/records/cards";
import { recordFile } from "../lib/source/store/records/input";

export interface ParityCard {
	id: string;
	video: string;
	kind: string;
	language: string;
	text: string;
}

interface Video {
	name: string;
	language: string;
	/** Spoken lines, in order; each becomes a speech card (two short ones share a card). */
	lines: string[];
	/** Who speaks each line, by index: 0 or 1. */
	voices?: number[];
	scenes: string[];
	inFrame: string[];
	onScreen: string[];
	/** Topic label for a line, by a word in it. */
	topics: Array<[RegExp, string]>;
	person?: string;
	product?: string;
}

/** test/source-store-records.test.ts HOST_LINES and GUEST_LINES, with one line said word for word in the model trial's failure case. */
const PODCAST: Video = {
	name: "podcast",
	language: "en",
	lines: [
		"So how did Acme get its first hundred customers?",
		"We started with a waiting list and a very rough video.",
		"Honestly the first version was embarrassing.",
		"Jane wrote every email herself for the first year.",
		"What would you tell someone starting out today?",
		"The trick is to talk to ten customers every week.",
		"There are two kinds of people: the ones who ship and the ones who wait.",
		"Why did you raise the price to $20 a month?",
		"Our sales doubled once we put the price on the page.",
		"We lost about 40% of the list when we moved to paid.",
		"That was the hardest month we ever had.",
		"How long did the launch take?",
		"It took us six weeks to ship the new checkout.",
		"I remember sitting in the car park reading the reviews.",
		"What went wrong the first time?",
		"Nobody reads a long landing page on a phone.",
		"Who on the team made the call?",
		"We hired our first engineer after eighteen months.",
		"Can you walk me through the numbers?",
		"We tested three prices and kept the middle one.",
		"You should never hide the price from people who ask.",
		"Was Shopify the right place to start?",
		"Shopify gave us the first thousand orders.",
		"The mug was a joke at first and then it sold out.",
		"Most of the growth came from short videos.",
		"People share a clip when it says one clear thing.",
		"The podcast started as a way to answer the same questions.",
	],
	voices: [0, 1, 1, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1],
	scenes: [
		"A woman in a navy blazer and a man in a grey sweater talk across a wooden table in a small podcast studio",
		"The woman holds up a white mug with the Acme logo while the man laughs",
		"Close-up of the woman explaining with her hands, a microphone in front of her",
		"Both speakers lean over a laptop showing a sales chart",
		"Wide shot of the studio as the two speakers wrap up and smile at the camera",
	],
	inFrame: ["Jane Doe", "Acme Mug", "microphone"],
	onScreen: ["JANE DOE | FOUNDER, ACME", "ACME PODCAST", "EPISODE 12", "Q3 revenue up 40%"],
	topics: [
		[/price|paid|\$|numbers/i, "Pricing"],
		[/customers|waiting list|first version|launch|checkout|Shopify|orders/i, "Early growth"],
		[/engineer|team|hired/i, "Hiring"],
		[/videos|clip|podcast/i, "Short videos"],
	],
	person: "Jane Doe",
	product: "Acme Mug",
};

const VIDEOS: Video[] = [
	PODCAST,
	{
		name: "factory",
		language: "en",
		lines: [
			"Welcome to the factory where every house starts as a flat pack.",
			"Each wall panel is framed, insulated and wired on this line.",
			"It takes about four hours to fold a full house for shipping.",
			"The roof hinges down so the whole unit fits under a bridge.",
			"We ship two houses a day on a standard flatbed truck.",
			"When it arrives, a crane lifts the module onto the foundation.",
			"Unfolding the walls takes the crew less than an hour.",
			"Every unit passes a forty point inspection before it leaves.",
			"The kitchen comes installed, cabinets, sink and appliances.",
			"Most buyers use it as a backyard office or a rental unit.",
			"Permits are the slowest part, not the building.",
			"Our goal is a house you can order like a car.",
			"The steel frame is stronger than a timber frame of the same size.",
			"We test the windows in a rain booth for six hours.",
			"Solar panels can be added on the roof at the factory.",
			"Delivery anywhere in the state is included in the price.",
			"This forklift moves finished panels to the folding station.",
			"A full crew can set and unfold a house in one afternoon.",
		],
		scenes: [
			"Workers in hard hats frame wall panels on a long factory floor",
			"A crane lifts a folded white house module off a flatbed truck",
			"A semi-truck drives a wrapped house module down a highway",
			"Two workers unfold the side wall of a modular home on a concrete slab",
			"Inside a finished studio unit with a small kitchen and large windows",
			"Aerial view of rows of finished house modules in a factory yard",
		],
		inFrame: ["Mark Lee", "crane", "forklift", "hard hat"],
		onScreen: ["FACTORY TOUR", "40-POINT INSPECTION", "SHIPS IN 1 DAY"],
		topics: [
			[/factory|panel|frame|line|forklift/i, "Manufacturing"],
			[/ship|truck|delivery|bridge/i, "Shipping"],
			[/crane|unfold|foundation|set/i, "Installation"],
			[/permit/i, "Permits"],
		],
		person: "Mark Lee",
	},
	{
		name: "webinar",
		language: "en",
		lines: [
			"Today I'll show you the three steps we use to double qualified leads.",
			"Step one is a landing page with a single call to action.",
			"Most people lose half their visitors in the first five seconds.",
			"Step two is a short email sequence, five emails over ten days.",
			"Our average open rate on the first email is about forty-eight percent.",
			"Step three is retargeting the people who watched half the video.",
			"Retargeting ads cost a third of what cold ads cost us.",
			"Here's the dashboard from last month's campaign.",
			"Cost per lead dropped from twelve dollars to four.",
			"Questions are coming in, let me answer a couple now.",
			"Yes, this works for local businesses too, maybe better.",
			"Don't run ads before your landing page converts.",
			"Grab the template from the link in the chat.",
			"We'll send the recording to everyone who registered.",
			"The subject line matters more than anything inside the email.",
			"Keep the form to three fields: name, email, phone.",
		],
		scenes: [
			"A presentation slide with large white text reading 3 Steps to More Leads on a blue background",
			"A split-screen video call with the presenter in a small window beside a slide",
			"A slide showing a bar chart of cost per lead by month",
			"Screen share of an email marketing dashboard with open rates",
			"The presenter talks to a webcam in a home office with a bookshelf behind him",
		],
		inFrame: ["Tom Rivera", "webcam", "headset"],
		onScreen: ["3 STEPS TO MORE LEADS", "COST PER LEAD: $12 → $4", "OPEN RATE 48%", "LINK IN CHAT"],
		topics: [
			[/lead|landing|form/i, "Lead generation"],
			[/email|open rate|subject/i, "Email marketing"],
			[/retarget|ads/i, "Retargeting"],
		],
		person: "Tom Rivera",
	},
	{
		name: "walkthrough",
		language: "en",
		lines: [
			"Welcome to 412 Maple Street, a four bedroom home on a quiet cul-de-sac.",
			"The kitchen was remodeled last year with a marble island and new appliances.",
			"This is the main bathroom, with a walk-in shower and double vanity.",
			"The backyard has a heated pool and a covered patio.",
			"Hardwood floors run through the whole first floor.",
			"The primary bedroom has a walk-in closet and a view of the garden.",
			"Schools are a five minute walk from the front door.",
			"The asking price is eight hundred and fifty thousand.",
			"There's a two car garage with an electric vehicle charger.",
			"Open house is Saturday from one to four.",
			"The basement is finished and could be a home gym.",
			"Natural light fills the living room in the afternoon.",
			"The roof was replaced three years ago.",
			"Call me to book a private showing.",
		],
		scenes: [
			"A bright kitchen with a white marble island, pendant lights and stainless steel appliances",
			"A bathroom with a glass walk-in shower and a double vanity",
			"A backyard pool with lounge chairs and a covered patio",
			"The front of a two-story house with a green lawn on a cul-de-sac",
			"A living room with hardwood floors and large windows",
		],
		inFrame: ["Sarah Kim", "for sale sign"],
		onScreen: ["412 MAPLE ST", "4 BED | 3 BATH", "$850,000", "OPEN HOUSE SAT 1-4"],
		topics: [
			[/kitchen|bathroom|bedroom|floors|basement|living room|roof/i, "Inside the house"],
			[/backyard|pool|garage|garden/i, "Outside"],
			[/price|thousand/i, "Price"],
			[/open house|showing/i, "Open house"],
		],
		person: "Sarah Kim",
	},
	{
		name: "recipe",
		language: "en",
		lines: [
			"Today we're making a pineapple salsa that takes ten minutes.",
			"Start by cutting the top and bottom off the pineapple.",
			"Slice the skin off in strips, following the curve of the fruit.",
			"Dice the red onion as small as you can.",
			"One jalapeño is plenty, take the seeds out if you want less heat.",
			"Squeeze in the juice of two limes.",
			"A pinch of salt brings out the sweetness.",
			"Let it sit for twenty minutes so the flavors come together.",
			"It's great on fish tacos or grilled chicken.",
			"Keep it in the fridge for up to three days.",
			"If your pineapple isn't ripe, add a teaspoon of honey.",
			"Chop the cilantro last so it stays bright green.",
		],
		scenes: [
			"A man cuts a pineapple on a wooden cutting board in a home kitchen",
			"Close-up of diced red onion and jalapeño in a glass bowl",
			"Hands squeeze a lime over a bowl of chopped fruit",
			"Fish tacos topped with pineapple salsa on a white plate",
		],
		inFrame: ["Chef Marco", "pineapple", "cutting board"],
		onScreen: ["PINEAPPLE SALSA", "STEP 2: CHOP", "10 MINUTES"],
		topics: [
			[/pineapple|onion|jalapeño|lime|cilantro|salt|honey/i, "Ingredients"],
			[/cutting|slice|dice|chop/i, "Knife skills"],
			[/tacos|chicken|fridge/i, "Serving"],
		],
		person: "Chef Marco",
	},
	{
		name: "fitness",
		language: "en",
		lines: [
			"You don't need a gym to get strong, you need twenty minutes a day.",
			"This is day one of the thirty day challenge.",
			"Start with ten push-ups, knees down is fine.",
			"Now hold a plank for thirty seconds, keep your back flat.",
			"Squats next, push your hips back like you're sitting in a chair.",
			"Rest for a minute and drink some water.",
			"By week two most people double their push-ups.",
			"Track every workout in the app so you can see your progress.",
			"Join today and get the first month free.",
			"Sarah lost twelve pounds in her first month.",
			"Stretch for five minutes when you finish.",
			"Consistency beats intensity every single time.",
		],
		scenes: [
			"A woman does push-ups on a yoga mat in a bright living room",
			"A trainer demonstrates a plank in a gym with mirrors",
			"A phone screen shows a workout tracking app with a progress chart",
			"A group of people doing squats in a park at sunrise",
		],
		inFrame: ["Coach Dana", "yoga mat", "dumbbells"],
		onScreen: ["30 DAY CHALLENGE", "FIRST MONTH FREE", "DAY 1"],
		topics: [
			[/push-ups|plank|squats|stretch|workout/i, "Workout"],
			[/challenge|week|day one/i, "Challenge"],
			[/app|join|free|month/i, "Subscription"],
		],
		person: "Coach Dana",
	},
	{
		name: "review",
		language: "en",
		lines: [
			"This is the new Pixel phone, and the camera is the reason to buy it.",
			"In low light it beats every phone I've tested this year.",
			"Battery life got me through a full day and a half.",
			"The screen is bright enough to read in direct sunlight.",
			"It charges to fifty percent in about thirty minutes.",
			"My only complaint is the price, nine hundred ninety-nine dollars.",
			"Let's unbox it, you get the phone, a cable and nothing else.",
			"Typing on the keyboard feels fast and accurate.",
			"The speakers are loud but a little thin.",
			"If you have last year's model, I'd wait.",
			"Here's a photo of the city at night taken handheld.",
			"Video stabilization is the best I've seen on Android.",
		],
		scenes: [
			"A man unboxes a black smartphone on a desk with a laptop",
			"Close-up of hands typing on a laptop keyboard",
			"A night photo of a city skyline displayed on a phone screen",
			"Side-by-side comparison of two phones on a white table",
		],
		inFrame: ["Alex Chen", "Pixel phone", "laptop"],
		onScreen: ["PIXEL 10 REVIEW", "$999", "BATTERY: 36 HRS"],
		topics: [
			[/camera|photo|light|stabilization/i, "Camera"],
			[/battery|charges/i, "Battery"],
			[/price|dollars/i, "Price"],
		],
		person: "Alex Chen",
		product: "Pixel phone",
	},
	{
		name: "travel",
		language: "en",
		lines: [
			"We landed in Lisbon this morning and went straight to the old town.",
			"The trams here are over a hundred years old.",
			"This viewpoint is the best place to watch the sunset.",
			"Pastel de nata for breakfast, every single day.",
			"We took a day trip to the beach at Cascais.",
			"The drone shot over the red rooftops was worth the hike.",
			"Prices are lower than most of Western Europe.",
			"Next stop is Porto, three hours north by train.",
			"Book the castle tickets online to skip the line.",
			"The city at night is completely different, so much energy.",
		],
		scenes: [
			"A yellow tram climbs a narrow street in an old European city",
			"Drone shot flying over red tile rooftops and a river",
			"A sandy beach with surfers and blue water",
			"A city street at night with lights and crowded cafes",
		],
		inFrame: ["yellow tram", "drone"],
		onScreen: ["LISBON DAY 1", "CASCAIS", "PORTO NEXT"],
		topics: [
			[/Lisbon|Porto|Cascais|town|city/i, "Places"],
			[/nata|breakfast/i, "Food"],
			[/tickets|prices|train/i, "Planning"],
		],
	},
	{
		name: "entrevista",
		language: "es",
		lines: [
			"¿Cómo consiguieron sus primeros cien clientes?",
			"Empezamos con una lista de espera y un video muy sencillo.",
			"Los primeros cien clientes llegaron por recomendación.",
			"Subimos el precio a veinte dólares al mes y las ventas crecieron.",
			"Hay que hablar con diez clientes cada semana.",
			"Contratamos al primer ingeniero después de dieciocho meses.",
			"La mayoría del crecimiento vino de videos cortos.",
			"Nunca escondas el precio a quien lo pregunta.",
			"Fue el mes más difícil que tuvimos.",
		],
		voices: [0, 1, 1, 1, 1, 1, 1, 1, 1],
		scenes: ["Two people talk at a table in a radio studio with microphones", "A woman smiles while holding a coffee cup in a studio"],
		inFrame: ["Lucía Gómez"],
		onScreen: ["LUCÍA GÓMEZ | FUNDADORA"],
		topics: [
			[/precio/i, "Precios"],
			[/clientes|crecimiento|videos/i, "Crecimiento"],
		],
		person: "Lucía Gómez",
	},
	{
		name: "produit",
		language: "fr",
		lines: [
			"Ce mug garde le café chaud pendant six heures.",
			"Il passe au lave-vaisselle sans problème.",
			"Livraison gratuite dès deux articles.",
			"Disponible en noir, blanc et vert.",
		],
		scenes: ["A green travel mug on a kitchen counter next to a coffee machine"],
		inFrame: ["travel mug"],
		onScreen: ["限时优惠 50%", "保温杯"],
		topics: [[/mug|café/i, "Produit"]],
		product: "Travel mug",
	},
];

/** The rows of one video: speech cards on its lines, then scene, in-frame and on-screen cards spread over its length. */
function rowsOf(video: Video): { cards: CardIn[]; signposts: CardSignpostIn[] } {
	const cards: CardIn[] = [];
	const signposts: CardSignpostIn[] = [];
	let t = 2;
	let n = 0;
	for (let i = 0; i < video.lines.length; i++) {
		// A short line shares its card with the next one when both are the same voice.
		const voice = video.voices?.[i] ?? 1;
		const take = video.lines[i].length < 40 && i + 1 < video.lines.length && (video.voices?.[i + 1] ?? 1) === voice ? 2 : 1;
		const text = video.lines.slice(i, i + take).join(" ");
		const t0 = t;
		const t1 = t0 + Math.round(text.length / 14) + 1;
		const id = `${video.name}-c${n++}`;
		cards.push({ id, kind: "speech", t0, t1, speaker: voice, text, label: "", labelled: false });
		for (const [re, label] of video.topics) {
			if (re.test(text)) signposts.push({ card_id: id, kind: "topic", key: label.toLowerCase(), label });
		}
		if (video.person && voice === 1) signposts.push({ card_id: id, kind: "person", key: video.person.toLowerCase(), label: video.person });
		if (video.product && new RegExp(video.product.split(" ")[0], "i").test(text)) {
			signposts.push({ card_id: id, kind: "product", key: video.product.toLowerCase(), label: video.product });
		}
		t = t1 + 1;
		i += take - 1;
	}
	const end = t;
	const span = (k: number, of: number) => [Math.round((end * k) / of), Math.round((end * (k + 1)) / of)] as const;
	video.scenes.forEach((caption, k) => {
		const [t0, t1] = span(k, video.scenes.length);
		cards.push({ id: `${video.name}-v${k}`, kind: "scene", t0, t1, text: caption, label: caption.split(" ").slice(0, 4).join(" ") });
	});
	video.inFrame.forEach((label, k) => {
		const [t0, t1] = span(k, video.inFrame.length);
		cards.push({ id: `${video.name}-a${k}`, kind: "appearance", t0, t1, label });
	});
	video.onScreen.forEach((label, k) => {
		const [t0] = span(k, video.onScreen.length);
		cards.push({ id: `${video.name}-t${k}`, kind: "text", t0, t1: t0 + 6, label });
	});
	return { cards, signposts };
}

/** Every video's cards as records, then their ready texts, in video and time order. */
export async function parityCards(): Promise<ParityCard[]> {
	const out: ParityCard[] = [];
	for (const video of VIDEOS) {
		const file = await recordFile(`parity-${video.name}`);
		const { cards, signposts } = rowsOf(video);
		for (const r of cardsFromRows(file, { cards, signposts, language: video.language, rules: 1 })) {
			out.push({ id: r.id, video: video.name, kind: r.card_kind, language: r.card_kind === "speech" ? video.language : "en", text: r.ready });
		}
	}
	return out;
}

/** Ten searches for the quality check, each with what a right answer says. */
export const PARITY_QUERIES: Array<{ query: string; right: RegExp }> = [
	{ query: "how did they get their first customers", right: /first hundred customers|waiting list|primeros cien clientes|lista de espera/i },
	{ query: "a crane lifting a house", right: /crane/i },
	{ query: "why did they raise the price", right: /raise the price|put the price on the page|tested three prices|Subimos el precio/i },
	{ query: "a slide with large text", right: /slide/i },
	{ query: "someone cutting a pineapple", right: /cut(ting|s)? (the top|a pineapple)|Slice the skin/i },
	{ query: "a kitchen with a marble island", right: /marble island/i },
	{ query: "drone shot over rooftops", right: /drone shot|over red tile rooftops/i },
	{ query: "two kinds of people", right: /two kinds of people/i },
	{ query: "how long does the phone battery last", right: /battery/i },
	{ query: "cómo conseguir los primeros clientes", right: /first hundred customers|waiting list|primeros cien clientes|lista de espera/i },
];
