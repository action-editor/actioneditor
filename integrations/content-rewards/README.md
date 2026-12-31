# Content Rewards

[Content Rewards](https://contentrewards.com) lists campaigns that pay people for posting clips of somebody else's
content, most of them so much for each 1,000 views of a post the campaign accepts. A plan can name the ones that fit a
business (`lib/business/campaigns.ts`). They are people's own campaigns: this project has no part in them, and what a
campaign's page says on the day somebody opens it is what counts.

**Nothing to set up.** There is no key and no account. Without a list, plans say nothing of campaigns.

## Loading the list, and reading it again

This site's server reads no web page, so somebody reads them on a computer of their own, when they want to:

```sh
pnpm exec tsx scripts/campaigns.ts read campaigns.json         # reads every campaign's public page, slowly: about five minutes
pnpm exec tsx scripts/campaigns.ts load campaigns.json         # says what it would load
pnpm exec tsx scripts/campaigns.ts load campaigns.json --yes   # loads it into the database .env.local points at
```

Loading again updates the campaigns that are there. One the new list does not name takes no more posts, and is not
offered; one the site's owner took off (/admin → Site AI) stays off. A campaign whose page was read more than 60 days ago
is not offered either, since most have ended by then: read the list again now and then. Keep the file out of the
repository.

## What is read

`CAMPAIGN_LIST` names every campaign with a public page, and `readCampaignPage` takes what a page's own script is given
of the campaign: its title, who runs it, what it says, what it pays and for what, the networks, its budget and what is
left of it, whether somebody has to apply, and its picture. Nothing of the people who post for it is read. The site's
`robots.txt` allows these pages; `read` asks for two at a time, with a pause after each, and says what it is.
