# Image to template

Read this before turning an uploaded still into a template group. The language model does not see the picture and does not invent coordinates.

## Output

Reply with one JSON object and no markdown:

```json
{
  "class": "photo",
  "lines": [{ "key": "HEADLINE", "role": "headline", "text": "Headline", "accent": false }],
  "pictures": [{ "key": "BG", "role": "background" }],
  "fieldColor": "#f4f4f4",
  "accentColor": "#2255ee",
  "fontHint": "grotesque"
}
```

`class` is `photo`, `text`, or `mixed`.

- **photo** — a photograph. Words on a sign or a shirt stay in the picture. `lines` is empty. `pictures` is one `PHOTO` background.
- **text** — designed words on a flat field. `pictures` is empty. Each designed line is one entry.
- **mixed** — a photograph plus designed words. The scene is `BG`. A person or product on top is `PORTRAIT` or `PRODUCT`. Designed lines are `lines`.

Keys are uppercase words. Roles are `eyebrow`, `headline`, `price`, `body`, `meta`, `brand`, `cta`, `background`, `person`, or `product`. `accent` is true only for a price, a button label, or a word that is a second color. Examples use the words Headline and Body. Do not copy a brand name from the instruction.
