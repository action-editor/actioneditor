# Industries, areas and the site's own keys

A person's **business profile** (`business_profiles`) is their website, industries, reach (local, national, international) and places. It is private to them. They see and change it in the first-visit questions and in Research → My industry.

## The site's key

/admin → Site AI keeps one Claude API key for the whole site (`site_ai`, sealed by `lib/credentials/seal.ts`; `lib/site-ai/index.ts` is the only code that opens it). Each use has a switch, off at first:

| Use | Asked when | At most |
|---|---|---|
| A new person's industry and area | they said yes to the newsletter, and gave a website or social accounts | 3 in 30 days for one account |
| Top accounts in an industry | someone presses the button in Research and nothing is kept there or nearby, or reads their market's posts with an Apify key and nobody searched that market this week | 20 in 30 days for one account |
| Content Ideas | someone who said yes to the newsletter presses Get ideas in Research → Content Ideas | 10 in 30 days for one account, two for each plan |
| Research one plan for free | someone who said yes to the newsletter has a plan page analysed, without a Claude key of their own | one plan for one account, and that plan once more for another direction; 30 questions in 30 days (a plan takes about 6, 13 at most) |

All count towards one monthly limit for the site. Every question is a `provider_usage` row (`billed_to` = `site_key`) written before it is asked, so a failed one counts.

Claude reads the web itself (`integrations/anthropic/web-research.ts`), and for a plan it opens each page as it is that day, never a copy kept from before; this site's server fetches no page. Only public addresses are sent: the website and profile addresses, never a name, an email or an id. Content Ideas also sends the industry, places and goals the person picked, and the texts and addresses of their newest posts and of the ones that did best in their market.

The same page can keep an **Apify key** of the site's (`lib/site-ai/apify.ts`). It pays for one thing, off at first: reading a new person's own posts once, so that their first plan knows which of them did well. They said yes to the newsletter, have no Apify key to run on, and press the button of a plan or of Content Ideas. It covers four of their profiles and costs 20 cents at most; one that came to nothing can be tried again, three times in all. The owner sets how many people a month get it. Each is a `provider_usage` row (`capability` = `first_reading`) with the most it can cost, written before anything is read. All other reading runs on a key of the person's own or one shared with them.

## Kept once, used for everyone

`industry_accounts` holds public accounts a web search found, each with its industries, the area it is in and the page it was found on. An account is kept only if that page was among the results Claude was given. Nothing in it comes from this site's own people. `industry_searches` records which industry and area were searched, so nobody pays for the same one twice.

A city stands for every city within 0.25 degrees of latitude and longitude, or 0.5 when that finds nothing. A new search covers the city and the two or three largest near it: by population from `places`, or Claude's own pick where the file has none (the United States).

## Content Ideas

Research → Content Ideas, which the button of that name on a pipeline's Generate tab opens too. Nothing on it refreshes by itself.

**What works for you, what works in your market** (`lib/business/post-numbers.ts`, `GET`/`POST /api/research/posts`). Read when the person presses the button:

| Whose posts | Read through | Numbers |
|---|---|---|
| Their accounts on HighLevel | `Publisher.posts` of the plugin, on their HighLevel link | likes, comments, shares; HighLevel gives no views |
| Their accounts on Upload-Post | the same, on their key | views too |
| Their other accounts | Apify, on their own key, or once on the site's (above): Instagram, TikTok, YouTube, Facebook; the newest 30 posts of each (on YouTube 20 videos and 20 Shorts) | views where the platform shows them |
| Accounts in their industry | Apify, on the key of whoever presses the button; the newest 10 of each | the same |
| The most watched of their market | the same key, once a week for everyone in that industry and area (below) | the same |
| Any account none of these gave a number for | pages Claude was given while it found the industry's accounts or wrote the ideas (`webPosts` in `answers.ts`) | what the page states |

Numbers from the web (`via` is `web`) are a fallback: they are kept only with a page Claude was given, shown with that page and as possibly out of date, never compared with a usual, and gone from view once a service has numbers for that account. The code checks that Claude was given the page, not that the page says the number.

A post is ranked against what its own account usually gets (the median of its last six months), by views where the account's posts have them, else by likes, comments and shares together. An account needs four posts to have a usual. Of an industry's posts the strong ones come first: those that got at least twice their account's usual and enough to mean something (`STRONG` in `post-numbers.ts`), one from each account before a second from any. Claude is told of the others only while there are fewer than twelve strong ones (`MARKET_LEAST`). Posts kept from an earlier reading stay in the comparison until they are too old for it. `own_posts` is private to the person. `industry_posts` is shared by the industry, does not say who asked, and is not paid for again within six days (`MARKET_FRESH`), so that a weekly reading finds it due.

**A market's most watched posts** (`market-search.ts`). The market's button searches first, when nobody did for that industry and area within six days (`industry_post_searches`). Claude says what people type into a search there before they buy: five searches, or three for each of two industries. Apify looks for each on YouTube and TikTok, the five that did best in the last month. Claude then says which of the accounts behind them sell the same. Eight at most join the industry's accounts, with the videos that were found; kinds of video that others made join `industry_findings`. The accounts that are due are read next, new ones first. An account keeps the views its posts usually get (`industry_accounts.usual_views`), and those under 300 are read last.

**How the best are built** (`market-videos.ts`). The words of the five best videos are read through Apify, once for each video, and Claude says in words of its own how it starts, goes on and ends. That alone is kept, on the post (`industry_posts.built`), for everyone in the industry. The words themselves are not kept, and a line that repeats six of them in a row is dropped.

**Which kinds of post work** (`study.ts`). Before a plan is written, Claude sorts the person's newest posts and up to 120 of the market's into kinds by their words alone: it is not told their numbers. It is told what the business sells, so that posts on something else, such as an agent's politics, are left out of every kind. The code counts. A kind needs five posts, and its number is the middle of how many times their account's usual they got. Their best kind is one to make more of, their worst one to make fewer of, and the market's best of those they hardly make is one to try, each only when it is a fifth or more above or below the usual. The study is kept (`content_plans.study`) so that the next one uses the same names. It is a request of its own, and a plan is made without it when it fails or is in another language.

**The ideas** are a plan (`lib/business/plan.ts` is its shape, `plan-store.ts` makes it), kept as rows so they can be searched, sorted and filtered:

| Table | Holds |
|---|---|
| `content_plans` | one row for a person: the summary, who the videos are for, up to five things only they can do (`todo`), the study above, when it was made |
| `content_ideas` | each idea, with its format, platform, reason, source, vote and when they started it; kept when a new plan is made |
| `content_reviews`, `content_watch`, `content_rules` | what to fix on their pages, accounts to watch, rules to film by; replaced by a new plan |
| `industry_findings` | what pages say works in an industry and area; shared, found together with its accounts |

- **Private.** Nobody else can read a person's rows and nothing in them goes to the shared tables.
- **Votes.** The next plan is told what they liked, what they turned down and what not to repeat. An idea they turned down no longer steers anything.
- **Read that day.** A plan starts from the website and the two or three newest things the business offers, whichever it has: listings, products, services, a menu, events. Claude is told today's date and looks for news of the last 60 days and the next 60 where the business works. An idea that is worth less after a certain day keeps the last day to film it (`film_by`, at most 120 days ahead, only with a page as its source); once that day is over the idea is not offered any more.
- **Checked.** A page is reviewed only if Claude was given it or a search result about it; otherwise it says it could not be read. A number that a review says of a page is kept only when Claude opened that page now or its posts were read now: a search result can be years old. An account the network says does not exist is named as a link to put right. A rule is kept only with a source Claude was given. An idea may have none, and then shows no source.
- **Every AI of theirs reads the same.** `content_plan_get` gives it to the Director and to an AI app connected to their account, with filters for the ideas.
- **Clip ideas and post texts** use it on a pipeline whose "Steer with a list" is set to Content Ideas (`agent.steerList` holds `content-plan:<user id>`), and only when its owner runs that pipeline. Other pipelines do not: they may be for another business.

## Plan pages

`/plan/<name>` is a page for a client or a team: they approve a pipeline's videos and clip ideas, comment, see its calendar, leave links, and read the research made for their business. It is free. It is made in a pipeline (its **Plan link** box, or `pipeline_plan_link` from an AI app), or by anyone at a name nobody uses yet, signed in or not.

- **Its pipeline** (`pages.pipeline_id`, one page a pipeline, `lib/pages/pipeline-plan.ts`). Its maker can give a page to a pipeline, or make a pipeline for it, at any time. Taking it off, or deleting the pipeline, leaves the page to whoever made it.
- **Who changes it** (`lib/pages/plan-access.ts`, which every route asks). A pipeline's page: the pipeline's owner and editors. One its maker keeps to themselves: the maker. Any other: anyone with the link; /admin → Pages can leave laying it out to people who are signed in (`VisitorRules.build`). Everyone else with the link reads it and comments. Its people can turn the link off or set a password. `PUT /api/plan/<name>/page` refuses to write over a page someone changed meanwhile (409).
- **Its address** can be changed by its own people, under **Access and approvals** on the page and in the Plan link box, or by an AI app (`op` `rename`). The names it had are kept (`plan_old_names`): links with them lead to the page, and nobody else can put a page there. Comments, answers, and who gave the password stay with the page.
- **Who approves on it** (`pages.data.approvers`), or asks for changes: anyone who can open it, as a new page has it; only the people its pipeline is shared with, viewers too, signed in; or only the pipeline's owner (without a pipeline, its maker). The owner alone sets it, under **Access and approvals** on the page and in the Plan link box. Everyone else sees the answers and who may give them.
- **What it shows of the pipeline** (`lib/pages/plan-pipeline.ts`): videos in review, approved and scheduled; clip ideas no video was made of yet; dates; accounts; sources; logo. For visitors, only what a block on the page shows is read. A video plays through `/api/plan/<name>/video/<id>`, so its file's address is never on the page.
- **Answers** are `page_entries` of type `item`, one for each video or idea, with their comments under them. They show in the pipeline's review list and review screen, in the Plan link box, and to AI apps in `queue_list` and `pipeline_plan_link`. An answer never posts, schedules or deletes anything.
- **Blocks.** With blocks of its own (`PROMOTION_KIND`) a page is those blocks; a pipeline's page without any has the usual ones (`clientPlanSeed`: neutral words, no offer of anyone's); any other without any shows the plan's usual sections. A pipeline of the site's owner has the layout they saved at the address `plan` in /admin → Pages (`CLIENT_PLAN_PATH`), where `{name}` and `{date}` become the plan's. The words, the packages and the calculator's numbers live in that site's database, never in this repository. `/plan/` followed by 32 zeros shows the owner a made-up sample and is a 404 to everyone else.
- **Numbers by week** (`plan_numbers`, one row for a plan, network and week; `lib/business/plan-week.ts`): how much the plan's accounts posted in the seven days before they were read, what it got, and the post that did best against its account's usual. A week is compared with the one before when both are of the same accounts. The block "Numbers by week" shows them, and the email updates tell of them (`docs/marketing-fields.md`). A row is written whenever the plan's posts are read by hand, and by the weekly readings below.
- **Weekly readings** (`lib/business/plan-readings.ts`) are the only reading nobody presses a button for. They need all of: the site's owner turned them on in /admin → Plan emails (`planUpdates`, off by default); one of the plan's own people turned them on for the plan, with an Apify key of their own (not one shared with them) and the most it may use in 30 days (`plan_research.weekly_usd`, `weekly_by`); and the plan is in the email updates of someone who said yes to the newsletter. Then BeeHiiv's automation asking for that person's fields starts the day's network, once a week for each plan: one Apify run for each person who pays, of their plans' accounts and up to two accounts of each plan's industry that are due, with the cost capped at Apify. The row is made first, so two who ask at once start one run. What counts against the limit is the most the reading may cost.
- **When Apify is done** it calls `/api/plan-read/<name>`, whose name the site signed. Nothing in that call is believed: the site asks Apify for the run and its posts with the payer's key. A run that came to nothing frees the week for the next who asks; one whose end was not heard of within an hour is asked about before another is paid for. The plan's lists of posts, its week and everyone's email fields are then brought up to date; what Claude wrote stays.
- **Stills** (`pipeline_queue.still_url`, `lib/clip/still.ts`): a frame of each finished video, shown before it plays and in the emails. The browser that made the video takes it, or the owner's own when their list of videos shows one without, at most twelve a visit. It is kept beside the video, in HighLevel or the owner's own folder.
- **Posts are shown in their network's player** (`lib/pages/embeds.ts`), in the visitor's browser. YouTube, TikTok and X say when a post is removed, private or not allowed on other sites (`embedMissing`); those, and a player that stays silent because something blocks it, become a link with the post's words. The other networks show their own notice, which the page cannot read.
- **What is sold there.** On the pages of the site's owner alone: the packages typed in the page, one whose button leads to a product at that product's price. With none typed: products marked "Show on client plans" in /admin → Access that are on sale (`access_products.on_client_plans`). They are work done for the buyer, so they may unlock nothing.
- **The calculator** (`estimator`, sums in `lib/pages/estimate.ts`) opens with the ways of earning the plan's goals name: products, services, pay for leads, pay for views, ads in a newsletter. An account they have starts at what its posts usually get (`usualViews`); a new place starts at the page's own lower number.

### Its research

What `/plan/<name>` knows of the business (website, profiles, goals, industry, area) and what was found, one `plan_research` row a page. `client-plan.ts` is its shape, `client-plan-store.ts` makes it. Everyone who sees the page sees what was found.

- **Whose key** (`claudeFor`). The Claude and Apify keys on the account of whoever presses the button. The site's Claude key is used for its owner without one of their own, and for the one free analysis below. Without an Apify key the plan's own posts may be read once on the site's (above), and nobody else's are.
- **What the videos are about** (`plan_research.offered`, `chosen`, `words`). The first step reads the pages and names up to five subjects, each with the industry whose accounts post about just that; a subject whose industry the list lacks adds one only when it is picked. The person picks two at most, or says it in their own words, which are looked up as the first subject. With several found and none said, nothing more runs until they do. Everything after rests on it: the accounts and posts of those industries, the summary and the ideas. Other pages start it over. A post of the market nobody could learn from, such as family news, is left out (`report.offSubject`).
- **One for free.** With "Research one plan for free" on in /admin → Site AI, an account that says yes to the newsletter gets one analysis on the site's key. `users.free_plan_at` is set before it is made and cleared when it fails, so deleting the page does not give another. A plan that is there can be made once more on the site's key when what it is about was changed (`made_for`, `users.free_plan_again_at`). Someone who is not signed in can type everything in; it waits for them.
- **From signing up** (`lib/onboarding/first-pipeline.ts`, `POST /api/account/onboarding/pipeline`). A website or a social account given in the first-visit questions makes one pipeline, named after the account's handle or else the website: the accounts on it with posting off, the website as a source, a plan page with their answers, and the pipeline steered by that plan. It is made also when they leave the questions early, and once (`generation_settings.fromSignUp`). The last question's **Make my plan** button runs the research below; it goes on while they work and stops if the page is closed. Websites and accounts can be on any number of pipelines; a pipeline has one plan page. When a typed-in account is connected, its cards move to the connected one.
- **When it runs.** Only when someone presses the button, as requests started by their browser: `business` (industry and area, unless given), `accounts` (top accounts in the industry, unless some are kept), `search` (the market's most watched posts), `posts` (their own profiles), `market` (the industry's accounts), `study` (how the best videos are built, and which kinds of post work), `plan`: all as in Content Ideas above. Without an Apify key `search` and `market` are left out (`stepsFor`). Every step but the first and the last may fail; the plan is then made from what is kept, and the form says what it was made without. They are requests of their own because a platform can take minutes to read, and one request may not be held open that long. The form shows about the most Apify credit it all uses. What is found of an industry is shared as usual; the business's own posts are not.
- **When it is done** the page shows it without loading again: the scripts of its ideas (below) are still being written by that browser, and the form says when they are there.
- **Pipelines.** `agent.steerList` may hold `content-plan:plan:<page id>`, used when someone who is in the page's pipeline, or made the page, runs the pipeline.

### Videos of its ideas

"Make this video" under an idea (on the page for whoever may change the plan, and in the pipeline's Generate tab) opens a window with the idea's script, its pictures, the voice, the captions and the post text. `lib/business/idea-video.ts` is a draft's shape, `idea_videos` keeps one for each idea of a page, and `/api/plan/<name>/scripts` reads, writes and saves them.

- **Scripts** are asked for once, right after a plan is written, for all its ideas (`idea-video-ask.ts`): on the person's own Claude key, or the site's for who has the free plan. For an idea that rests on a post of the market, Claude is told how that post is built. A failure there never fails the plan. "Write a new script" asks again for one idea.
- **Pictures and clips** run on the person's own Hugging Face, GPU machine or Local AI, never on the site's machines, and only when pressed. The window says first how many GPU minutes are left to spend. Each is kept in the draft with what it was made from, so changing a shot remakes that shot alone.
- **A person's own photo or clip** can take the place of a drawn picture (`Shot.own`, `own-file.ts`, `OwnShot.tsx`): from their files, or a photo from the websites on the pipeline. It takes no GPU time, except when a photo is made to move. The part that shows is chosen with a slider: a photo is cropped in the browser when the video is made, a clip is moved in the template. A clip plays without its sound, and one that ends before its line stops the work before any GPU time is spent. A website is read only when "Read my website" is pressed, by the person's own tab, desktop app or Hugging Face Space; a chosen picture is copied into their storage by their computer, which a website may refuse.
- **The voice** is Kokoro in the browser. The silence around each line is cut, and words light up by speech recognition when it is on the device already, else by the line's words and the pauses heard in the voice (`spokenTimes`).
- **The video** is an ordinary template on the pipeline (`idea-video-edit.ts`: captions, pictures and voice on tracks of their own), rendered by the pipeline's own Generate run into its review, with the post text on it. Nothing is posted until someone approves it there.

### Email updates

Research → Email updates is an ordered list of up to five of a person's plan pages (`users.email_plans`; nothing chosen: their first). For everyone who said yes to the newsletter, `lib/business/plan-mail.ts` writes them to the newsletter's list as text fields, `plan_1_…` to `plan_5_…`: `docs/marketing-fields.md`.

## Lists

- `site_industries`: common industries and YouTube's categories, from the migration. When none fits, Claude's own short name for it is added (`source` = `added`).
- `places`: countries, US states and cities, loaded with `pnpm exec tsx scripts/load-places.ts <file.tsv> --yes`. The file is not in this repository. With no places loaded the picker finds nothing and the rest works.
