# Hosted search store

For an install with no turbopuffer key of its own: its store requests go to another Action Editor site's `/api/store-gateway` (`lib/store-hosting`), which keeps them in namespaces of this install's own and charges a prepaid balance.

- `SOURCE_STORE_HOSTED_KEY`: the key the hosting site made for this install (`aest_…`). Set it on the setup page (/admin → Payments & email).
- `SOURCE_STORE_HOSTED_URL`: optional, the hosting site's address. Unset: the Action Editor project's site.

A turbopuffer key of the install's own (`integrations/turbopuffer`) wins when both are set. When the balance is used up the install goes on without a store (searches by words, meaning vectors kept in each person's browser) and asks again ten minutes later, or at once when the Test button is pressed.

The hosting site's side (who may use it, prices, balances) is /admin → Site → "Host the search store for other sites".
