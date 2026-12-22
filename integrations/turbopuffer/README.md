# turbopuffer

The search store for files kept in accounts (`lib/source/store`): each file's cards, transcript
segments and vision records, and the vectors that find a moment by its meaning or its look.

**Optional.** An install uses the store of its own turbopuffer organization, with a key of its
own. No install shares another's: a key names one organization, and the namespaces in it hold
every account of the install that uses it.

## Setting it up

- On the setup page (/admin → Payments & email → turbopuffer), when the install stores its keys
  (`SETTINGS_ENCRYPTION_KEY` is set): enter the API key, and the region if it is not
  `aws-us-east-1`. **Test connection** lists one namespace with the key.
- Or as environment variables: `TURBOPUFFER_API_KEY` and `TURBOPUFFER_REGION`. A variable wins
  over a stored value of the same name.

The key needs to read, write and list namespaces. Choose the region before anything is indexed:
records do not move when it changes.

## Without a key

Transcripts, cards, captions and clip ideas are still kept in the install's own database, and
files on This computer are searched in the browser. What only the store holds is not available:
search by meaning across an account's files, look-alike search, and the face and appearance
vectors of a vision index.

## Who owns what

- **The core** (`lib/source/store/turbopuffer.ts`) makes every request, with the key and region
  it finds in the environment at that moment.
- **This integration** names the two settings (`manifest.ts`) and tests them (`check.ts`).
