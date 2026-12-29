# Contact fields on the marketing lists

When a person adds, imports or removes a social account, their contact in HighLevel (the shared
location) and, if they said yes to the newsletter, their BeeHiiv subscription get their profile
addresses: one text field a platform, several addresses separated by commas, empty when they have
none (`lib/social/account-fields.ts`). Accounts others shared with them are left out.

Both services drop a value whose field does not exist. Make the fields once:

- **BeeHiiv** (needs `BEEHIIV_API_KEY` with `custom_fields:write`): `pnpm exec tsx scripts/beehiiv-fields.ts`
  lists what is missing, `--yes` makes it. It makes the plan fields below too.
- **HighLevel**: Settings → Custom Fields on the shared location → Add field, type Single line, object Contact. Use the
  names below exactly: HighLevel makes the key (`contact.instagram_profile`) from the name. The app
  does not ask for `locations/customFields.write`, which would make every customer connect again.

Names: Instagram profile, TikTok profile, YouTube profile, Facebook profile, X profile, LinkedIn
profile, Threads profile, Pinterest profile, Snapchat profile, Bluesky profile, Reddit profile.

## Plan pages in an email (BeeHiiv)

One email template shows each reader their own plans. For people who said yes to the newsletter, the app
fills in text fields about up to five of their plan pages, in the order they set in Research → Email
updates (`lib/business/plan-mail.ts`). `plan_count` is how many there are. For each place 1 to 5:

| Field | Holds |
|---|---|
| `plan_1_name`, `plan_1_website`, `plan_1_link` | the plan's name, the business's website, the page's address |
| `plan_1_idea` | the first idea to film, one the client approved if there is one |
| `plan_1_post`, `plan_1_post_link`, `plan_1_post_views`, `plan_1_post_times` | the best post in its market: account and words, address, views, and how many times that account's usual |
| `plan_1_waiting` | how many videos, clip ideas and posts wait for an answer |
| `plan_1_video_1`, `plan_1_video_1_picture`, `plan_1_video_1_link` | a video to review: its title, a picture, and the page at that video. Also `video_2` and `video_3` |

A field with nothing to say is empty, so a block can be shown only when its field exists.

They are written when a person changes their list, says yes to the newsletter, or has a plan analysed.
To send today's state, let BeeHiiv ask for it just before the email, in the automation that sends it:

1. **Send webhook** to `https://<site>/api/beehiiv/webhook?token=<BEEHIIV_WEBHOOK_TOKEN>&refresh=plans`,
   method POST, content type JSON.
2. **Time delay** of ten minutes.
3. **Send email.** Let people enter the automation again, or it runs once for each.

In the email:

- Put a video's picture in a custom HTML block, `<a href="{{plan_1_video_1_link}}"><img src="{{plan_1_video_1_picture}}" alt="{{plan_1_video_1}}" width="600"></a>`.
  Give these no fallback text: inside an address it breaks the address.
- Show a video's block when `plan_1_video_1` exists. Its picture always has an address.
- The picture is how the video's template looks, or a plain one with a play sign. The link opens the page
  at that video, where one press approves it. A link approves nothing by itself: mail scanners open links.
- The web version of an email shows no picture to a reader who is not signed in.
