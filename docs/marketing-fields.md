# Contact fields on the marketing lists

When a person adds, imports or removes a social account, their contact in HighLevel (the shared
location) and, if they said yes to the newsletter, their BeeHiiv subscription get their profile
addresses: one text field a platform, several addresses separated by commas, empty when they have
none (`lib/social/account-fields.ts`). Accounts others shared with them are left out.

Both services drop a value whose field does not exist. Make the fields once:

- **BeeHiiv** (needs `BEEHIIV_API_KEY` with `custom_fields:write`): `pnpm exec tsx scripts/beehiiv-account-fields.ts`
  lists what is missing, `--yes` makes it.
- **HighLevel**: Settings → Custom Fields on the shared location → Add field, type Single line, object Contact. Use the
  names below exactly: HighLevel makes the key (`contact.instagram_profile`) from the name. The app
  does not ask for `locations/customFields.write`, which would make every customer connect again.

Names: Instagram profile, TikTok profile, YouTube profile, Facebook profile, X profile, LinkedIn
profile, Threads profile, Pinterest profile, Snapchat profile, Bluesky profile, Reddit profile.
