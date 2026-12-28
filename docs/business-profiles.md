# Industries, areas and the site's own Claude key

A person's **business profile** (`business_profiles`) is their website, industries, reach (local, national, international) and places. It is private to them. They see and change it in the first-visit questions and in Research → My industry.

## The site's key

/admin → Site AI keeps one Claude API key for the whole site (`site_ai`, sealed by `lib/credentials/seal.ts`; `lib/site-ai/index.ts` is the only code that opens it). Each use has a switch, off at first:

| Use | Asked when | At most |
|---|---|---|
| A new person's industry and area | they said yes to the newsletter, and gave a website or social accounts | 3 in 30 days for one account |
| Top accounts in an industry | someone presses the button in Research and nothing is kept there or nearby | 10 in 30 days for one account |

Both count towards one monthly limit for the site. Every question is a `provider_usage` row (`billed_to` = `site_key`) written before it is asked, so a failed one counts.

Claude reads the web itself (`integrations/anthropic/web-research.ts`); this site's server fetches no page. Only public addresses are sent: the website and profile addresses, never a name, an email or an id.

## Kept once, used for everyone

`industry_accounts` holds public accounts a web search found, each with its industries, the area it is in and the page it was found on. An account is kept only if that page was among the results Claude was given. Nothing in it comes from this site's own people. `industry_searches` records which industry and area were searched, so nobody pays for the same one twice.

A city stands for every city within 0.25 degrees of latitude and longitude, or 0.5 when that finds nothing. A new search covers the city and the two or three largest near it: by population from `places`, or Claude's own pick where the file has none (the United States).

## Lists

- `site_industries`: common industries and YouTube's categories, from the migration. When none fits, Claude's own short name for it is added (`source` = `added`).
- `places`: countries, US states and cities, loaded with `pnpm exec tsx scripts/load-places.ts <file.tsv> --yes`. The file is not in this repository. With no places loaded the picker finds nothing and the rest works.
