# Contact fields on the marketing lists

When a person adds, imports or removes a social account, their contact in HighLevel (the shared
location) and, if they said yes to the newsletter, their BeeHiiv subscription get their profile
addresses: one text field a platform, several addresses separated by commas, empty when they have
none (`lib/social/account-fields.ts`). Accounts others shared with them are left out.

Both services drop a value whose field does not exist. Make the fields once:

- **BeeHiiv** (needs `BEEHIIV_API_KEY` with `custom_fields:write`): `pnpm exec tsx scripts/beehiiv-fields.ts`
  lists what is missing, `--yes` makes it. It makes the plan and purchase fields below too.
- **HighLevel**: Settings → Custom Fields on the shared location → Add field, type Single line, object Contact. Use the
  names below exactly: HighLevel makes the key (`contact.instagram_profile`) from the name. The app
  does not ask for `locations/customFields.write`, which would make every customer connect again.

Names: Instagram profile, TikTok profile, YouTube profile, Facebook profile, X profile, LinkedIn
profile, Threads profile, Pinterest profile, Snapchat profile, Bluesky profile, Reddit profile.

## Plan pages in an email (BeeHiiv)

One email shows each reader their own plans, whatever the weekday. For people who said yes to the
newsletter, the app fills in text fields about up to five of their plan pages, in the order they set in
Research → Email updates (`lib/business/plan-mail.ts`). `plan_count` is how many there are, and `plan_news`
is `yes` when one of them has something new that day (below), else empty. For each place 1 to 5:

| Field | Holds |
|---|---|
| `plan_1_name`, `plan_1_website`, `plan_1_link` | the plan's name, the business's website, the page's address |
| `plan_1_places` | the networks the next four are of, by name |
| `plan_1_posts`, `plan_1_views`, `plan_1_change` | how much was posted there in seven days, its views, and the change from the week before, such as `+35%` |
| `plan_1_best`, `plan_1_best_link`, `plan_1_best_views`, `plan_1_best_times` | the best of those posts: account and words, address, views, and how many times that account's usual |
| `plan_1_idea` | an idea to film, another each day; one the client approved if there is one, never one they turned down |
| `plan_1_post`, `plan_1_post_link`, `plan_1_post_views`, `plan_1_post_times` | a post that did well in its market, on the day's network if there is one |
| `plan_1_waiting` | how many videos, clip ideas and posts wait for this reader's answer; 0 where they may not give one |
| `plan_1_video_1`, `plan_1_video_1_picture`, `plan_1_video_1_link` | a video to review: its title, a picture, and the page at that video. Also `video_2` and `video_3` |
| `plan_1_week` | the numbers above in one line: `3 posts, 1,350 views, +35% from the week before` |
| `plan_1_week_label`, `plan_1_best_label`, `plan_1_waiting_label`, `plan_1_idea_label`, `plan_1_post_label` | what stands over each part of the ready-made email, such as `To film next`; empty when that part has nothing to say |

Every field is written each time. One with nothing to say is empty, except that a plan that is there always
has an address in each `_link` and `_picture`: the plan's own page, or a picture nobody sees. Other people's
words come without `<`, `>`, `"`, `{` and `}`: BeeHiiv makes `'` safe in custom HTML (seen on December 29,
2026), but does not promise it of the others. So a field cannot carry HTML of its own either.

**The day.** Monday tells of Facebook, Tuesday of TikTok, Wednesday of YouTube, Thursday of Instagram and
Friday of the whole week (`READ_ON` in `lib/business/plan-week.ts`). Where the
day's network was not read this week, the numbers are those of the others that were. `plan_news` is `yes` when
the day's own network was read this week, when something waits for an answer, and on Friday when there are
numbers of the week or an idea. How they are read: `docs/business-profiles.md`, "Numbers by week".

**When they are written.** When a person changes their list, says yes to the newsletter, has a plan analysed,
or a weekly reading of one of their plans ends; and when BeeHiiv asks, just before the email.

### The email and the automation

/admin → Plan emails, for the site's owner, has all of it to copy: the subject, the preview text, a custom
HTML block for each of the five plans, and the address BeeHiiv asks at. It shows the email with the owner's
own plans on any weekday. The HTML (`lib/business/plan-email.ts`) has plain words, the site's name and its
colours, and is a start to change in BeeHiiv.

Every site has its own: the publication, the key and the address are that site's, and nothing of this names
Action Editor. What stands over a part is in English; for other words, write them in BeeHiiv in the place of
that `_label` field. They then stay when the part is empty.

- The blocks of plans 2 to 5 are shown only to readers who have that many, with BeeHiiv's
  [dynamic content](https://www.beehiiv.com/support/article/37679600724375-using-dynamic-content-in-your-newsletter)
  on `plan_count`. Without dynamic content, paste the first alone.
- Give a `_link` or `_picture` no fallback text: inside an address it breaks the address.
- A part with nothing to say is not there: BeeHiiv puts words in the place of a field and cannot hide a part for
  want of them, so what stands over a part is a field too, and two empty lines take no room.
- A video's picture is a still of it (`lib/clip/still.ts`), or how its template looks, or a plain one with a
  play sign. The link opens the page at that video, where one press approves it. A link approves nothing by
  itself: mail scanners open links.
- The web version of an email shows no picture to a reader who is not signed in.

The steps, as the tab lists them:

1. A segment of people whose `plan_count` is 1 to 5, and an automation people can enter again that starts
   when someone enters it.
2. **Wait until** Monday to Friday, an hour before the email should arrive.
3. **Webhook** to `https://<site>/api/beehiiv/webhook?token=<BEEHIIV_WEBHOOK_TOKEN>&refresh=plans&zone=<time zone>`,
   method POST, content type JSON. `zone`, such as `America/New_York`, says what day it is; UTC without one.
4. **Time delay** of an hour. The fields are written at once, and again when the day's numbers are read.
5. **True/false branch** on `plan_news` is `yes`. On the true side, **Send email**.
6. After both sides, **Enroll in automation**: a second automation that waits 12 hours and enrolls them in
   this one again. BeeHiiv has both steps but does not say that they may go round, so try it with a segment
   that holds only you.

## A thank-you for a purchase (BeeHiiv)

After the first payment for a product (/admin → Access), by any method, its buyer gets one email: thanks, what they
bought, and what the owner wrote for that product under **After they buy**, such as a link to book a call
(`lib/payments/after-purchase.ts`). Its fields:

| Field | Holds |
|---|---|
| `purchase_name` | the product's name |
| `purchase_note` | what to do next, in the owner's words; that it is on their account when there are none |
| `purchase_link`, `purchase_link_label` | the owner's link and the words on its button; the buyer's account when there is none |

The email to paste, with a preview for each product, is in /admin → Access, under **The thank-you email**.

1. Make the fields (above).
2. An automation with the trigger **Added by API** that people may enter again, with one email: a custom HTML block.
3. Publish it, and put its `aut_…` id in /admin → Site → Newsletter.

The site sends the same email itself where no automation is named, while the one named is not live, and to a buyer
who is not on the list.

**Who goes on the list.** Buying puts a person on the newsletter, without BeeHiiv's own welcome email. The payment
sheet says so before they pay, and the sign-in form shows no newsletter box to somebody on their way to a checkout.
Somebody who had left the list stays off it.
