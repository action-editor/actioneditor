# HighLevel chat ("Ask our team")

When the AI Director cannot answer, a person can send the question to the site's team without
leaving the editor. The question arrives in the site owner's **HighLevel Conversations inbox** on the
person's contact. The team answers from HighLevel (web or phone app). The answer shows in the
Director's Help view, and is emailed when the person has left the editor.

## Who can ask

Admin → Site → **Ask our team**:

| Setting | Values |
|---|---|
| Who can ask (`supportChat`) | Nobody (off, the default) · Anyone with an account · People on a paid plan · People on a Team plan |
| Show people who cannot ask yet how to (`supportChatInvite`) | On: guests see "Sign up", lower plans see "Upgrade". Off: they see nothing |
| HighLevel location (`supportChatLocationId`) | Empty: the shared location |
| Conversation provider id (`supportChatProviderId`) | Optional; empty adds questions as live chat |
| Questions a day (`supportChatDailyLimit`) | 1–100, default 10; 0 ("Unlimited questions per person") sets no limit |
| Email a reply when the editor is closed (`supportChatEmailAway`) | On (default): a reply that comes while the person's editor has not checked for 2 minutes is also emailed. Off: it waits in the Help view |

Guests never send anything to the server: "Anyone with an account" asks them to sign up first.
A plan's level comes from its features (`lib/support-chat/access.ts`): any paid feature is
"paid", `team_share` is "team". Team seats count as the team's plan.

## Setup

1. The location must have this site's HighLevel app installed **with the conversations
   permissions** (`conversations.readonly`, `conversations.write`,
   `conversations/message.readonly`, `conversations/message.write`, asked for by
   `app/api/ghl/auth/start`). HighLevel has no re-authorize: a location installed before must
   uninstall the app and install it again.
2. In the HighLevel developer portal, set the app's webhook URL to `<site>/api/ghl/webhooks` and
   subscribe it to **OutboundMessage**: that is how replies typed in HighLevel come back.
3. Recommended: add a **conversation provider**, so the team can answer for free. In the
   developer portal, open Modules → Conversation Providers → Create. Type **SMS**, tick **Is this a
   custom conversation provider?** and **Always show this conversation provider?**, delivery URL
   `<site>/api/highlevel-chat/webhook`. Saving asks you to type CONFIRM and applies to every
   install at once. Put the provider's id on the Site page. Questions then arrive on that channel,
   and HighLevel's reply box offers it first: a reply there goes only to this site, never as an
   email or text, so HighLevel does not bill it.
   - A location that installed the app **before** the provider was made does not have it: asking
     fails ("The team's inbox could not be reached") until the app is uninstalled and installed
     again there.
   - Without **Always show**, the channel is only offered for contacts with a phone number, and
     most people who ask have none.
   - Without a provider, questions arrive as live chat and the reply box offers Email, which
     HighLevel bills per email.
4. Choose who can ask on the Site page.

## How it works

- `routes/ask.ts`: checks the setting, the plan and the daily limit, finds or makes the person's
  contact and conversation, adds the question as an inbound message with a short context block
  (plan, site, page, and the Director's last reply if the person kept it in), and stores it in
  `support_messages`.
- `routes/thread.ts`: the Help view polls it (no Realtime): every 15 s while a question waits
  and the view is open, every 2 minutes while the Director is open.
- `webhook.ts`: signed HighLevel message events. Only messages a staff member typed (not
  workflows or campaigns), on a contact and conversation a question opened, are stored, once
  per message id. **Internal comments stay in HighLevel**: they are notes for the team and never
  reach the person. If the person's editor has not polled for 2 minutes and `supportChatEmailAway`
  is on, the reply is also emailed, unless it went by SMS or email, which HighLevel delivers itself.

Tables: `support_threads` (one per account: location, contact, conversation, last seen/read)
and `support_messages`, server only.

## Learning from answers

Admin → **Questions** (site owner only; `routes/questions.ts`, `routes/facts.ts`, `learning.ts`)
lists the latest threads with the last question and the team's reply. **Mark answered** turns
them into a *suggested* help fact with proposed match words; the owner edits it and **Approves**
it. An approved fact answers a question in the AI Director at once, with or without a model,
when every match word starts a word in the question (`lib/help/learned.ts`). Approved facts are
public: signed-in editors read `GET /api/help/facts`, guest pages carry them in a JSON script tag
(`lib/help/page.tsx`). Table `help_facts`, supabase/schema.sql.

## Chat widget on the landing page

For people with no account, whose words never reach this site: admin → Site → **HighLevel chat
widget on the landing page**. Paste the widget's code from HighLevel (Sites → Chat Widget → the
widget → Get Code) or its widget id (setting `supportChatWidgetId`). The landing page on the front
door then loads HighLevel's loader (`lib/support-chat/widget.ts`,
`components/guest-editor/guest-landing-chat-widget.tsx`) while the page is open; closing the page
closes and hides the widget, so the editor never shows it. Messages go to the location's
Conversations inbox by HighLevel. The content policy needs no change: the page's own script adds
the loader ('strict-dynamic'), and connections and frames take any `https:` host.

## Without it

Off by default. With "Who can ask" off, or no location, the Director shows no button and no
Help view.
