# Industries, areas and the site's own Claude key

A person's **business profile** (`business_profiles`) is their website, industries, reach (local, national, international) and places. It is private to them. They see and change it in the first-visit questions and in Research → My industry.

## The site's key

/admin → Site AI keeps one Claude API key for the whole site (`site_ai`, sealed by `lib/credentials/seal.ts`; `lib/site-ai/index.ts` is the only code that opens it). Each use has a switch, off at first:

| Use | Asked when | At most |
|---|---|---|
| A new person's industry and area | they said yes to the newsletter, and gave a website or social accounts | 3 in 30 days for one account |
| Top accounts in an industry | someone presses the button in Research and nothing is kept there or nearby | 10 in 30 days for one account |
| Content Ideas | someone who said yes to the newsletter presses Get ideas in Research → Content Ideas | 5 in 30 days for one account |

All count towards one monthly limit for the site. Every question is a `provider_usage` row (`billed_to` = `site_key`) written before it is asked, so a failed one counts.

Claude reads the web itself (`integrations/anthropic/web-research.ts`); this site's server fetches no page. Only public addresses are sent: the website and profile addresses, never a name, an email or an id. Content Ideas also sends the industry, places and goals the person picked, and the texts and addresses of the posts that did best.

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
| Their other accounts | Apify, on their own key: Instagram, TikTok, YouTube, Facebook | views where the platform shows them |
| Accounts in their industry | Apify, on the key of whoever presses the button | the same |
| Any account none of these gave a number for | pages Claude was given while it found the industry's accounts or wrote the ideas (`webPosts` in `answers.ts`) | what the page states |

Numbers from the web (`via` is `web`) are a fallback: they are kept only with a page Claude was given, shown with that page and as possibly out of date, never compared with a usual, and gone from view once a service has numbers for that account. The code checks that Claude was given the page, not that the page says the number.

A post is ranked against what its own account usually gets (the median of its last six months), by views where the account's posts have them, else by likes, comments and shares together. An account needs four posts to have a usual. `own_posts` is private to the person. `industry_posts` is shared by the industry, does not say who asked, and is not paid for again within a week.

**The ideas** are a plan (`lib/business/plan.ts` is its shape, `plan-store.ts` makes it), kept as rows so they can be searched, sorted and filtered:

| Table | Holds |
|---|---|
| `content_plans` | one row for a person: the summary, who the videos are for, when it was made |
| `content_ideas` | each idea, with its format, platform, reason, source, vote and when they started it; kept when a new plan is made |
| `content_reviews`, `content_watch`, `content_rules` | what to fix on their pages, accounts to watch, rules to film by; replaced by a new plan |
| `industry_findings` | what pages say works in an industry and area; shared, found together with its accounts |

- **Private.** Nobody else can read a person's rows and nothing in them goes to the shared tables.
- **Votes.** The next plan is told what they liked, what they turned down and what not to repeat. An idea they turned down no longer steers anything.
- **Checked.** A page is reviewed only if Claude was given it or a search result about it; otherwise it says it could not be read. A rule is kept only with a source Claude was given. An idea may have none, and then shows no source.
- **Every AI of theirs reads the same.** `content_plan_get` gives it to the Director and to an AI app connected to their account, with filters for the ideas.
- **Clip ideas and post texts** use it on a pipeline whose "Steer with a list" is set to Content Ideas (`agent.steerList` holds `content-plan:<user id>`), and only when its owner runs that pipeline. Other pipelines do not: they may be for another business.

## Plans for clients

Research → Clients, for everyone signed in. The same plan, made for someone else's business, on the person's own Claude and Apify keys (the site's owner uses the site's Claude key when they have none of their own, `claudeFor`): `client-plan.ts` is its shape, `client-plan-store.ts` makes it, `client_plans` keeps one row for each client.

- **Whose keys.** The Claude and Apify keys saved on the maker's own account, never the site's: it is not switched by /admin → Site AI and does not count towards its limit. Without a Claude key there is no plan; without Apify there are no new post numbers.
- **When it runs.** Only when they press the button, as three requests started by their browser: `accounts` (top accounts in the industry, unless some are kept), `posts` (the client's own profiles and those accounts), `plan`. The first two may fail; the plan is then made from what is kept. What is found of an industry is shared as usual; the client's posts are not.
- **The page.** `/plan/<token>` shows the kept report. Its maker can open it at once; anyone else only while its link is on. It is not indexed and does not say who made it. Any other name after `/plan/` is a promotion plan (`src/routes/plan`); only 32 characters of 0-9 and a-f are a client's.
- **How it looks is a page in the page builder.** The site page saved at the address `plan` (/admin → Pages → Site pages, `CLIENT_PLAN_PATH`) is the layout of every plan: its draft, publishing, share picture, header and footer work as on any site page, and `{name}` and `{date}` in any text become the client's name and the plan's date. The words, the packages and the calculator's numbers live in that site's database, never in this repository. With no such page, `clientPlanSeed` is drawn: neutral words, and the site's own products. `/plan/` followed by 32 zeros (what /admin → Pages opens) shows the owner a made-up sample and is a 404 to everyone else.
- **Its blocks** (`lib/pages/blocks/`): `client-plan` (one part of the report: summary, accounts, own posts, market posts, Account Inspiration, ideas, rules), `packages`, and `estimator`, whose sums are `lib/pages/estimate.ts`. In the calculator an account they have starts at what their posts usually get (`usualViews`); a new place starts at the page's own lower number.
- **Posts are shown in their network's player** (`lib/pages/embeds.ts`), in the visitor's browser. YouTube, TikTok and X say when a post is removed, private or not allowed on other sites (`embedMissing`); those, and a player that stays silent because something blocks it, become a link with the post's words. The other networks show their own notice, which the page cannot read.
- **What is sold there.** The packages typed in the page; one whose button leads to a product shows that product's price. With none typed: products marked "Show on client plans" in /admin → Access that are on sale (`access_products.on_client_plans`). They are work done for the buyer, so they may unlock nothing.
- **One plan page.** Every `/plan/…` is a `pages` row of kind `promotion`, drawn by `plan-client.tsx`. With blocks of its own (`PROMOTION_KIND`) it is those blocks; a client's without any follows the site's layout; any other without any shows the plan's usual sections. The plan's working parts (posts to approve, comments, budget) are blocks too (`lib/pages/blocks/plan-sections.ts`). Posts are always shown, even when no block asks for them.
- **Who changes it** (`lib/pages/plan-access.ts`). An open plan: anyone with the link, signed in or not; /admin → Pages can leave laying it out to people who are signed in (`VisitorRules.build`). A client's plan, and one its maker keeps to themselves: the maker. Everyone with the link still comments and approves or rejects posts. `PUT /api/plan/<name>/page` refuses to write over a page someone changed meanwhile (409).
- **Research on a plan.** Whoever made a client's research may show it on any plan they can edit; everyone who sees that plan then sees it. An idea in it can be added to the posts to approve.
- **Pipelines.** `agent.steerList` may hold `content-plan:client:<id>`, used only when the plan's maker runs the pipeline.

## Lists

- `site_industries`: common industries and YouTube's categories, from the migration. When none fits, Claude's own short name for it is added (`source` = `added`).
- `places`: countries, US states and cities, loaded with `pnpm exec tsx scripts/load-places.ts <file.tsv> --yes`. The file is not in this repository. With no places loaded the picker finds nothing and the rest works.
