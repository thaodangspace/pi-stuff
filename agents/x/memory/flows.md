# Flows

## Time-bounded search

- entry: `https://x.com/search?q=<query>%20since%3A<YYYY-MM-DD>&src=typed_query&f=live`
- `f` variants: `top`, `media`, `user`
- operators valid inside `q`: `from:`, `to:`, `@handle`, `#tag`, `"exact phrase"`,
  `min_faves:`, `min_retweets:`, `filter:links`, `filter:media`,
  `-filter:replies`, `lang:xx`, `since:YYYY-MM-DD`, `until:YYYY-MM-DD`
- when to use: Latest (`f=live`) for breaking news, Top (`f=top`) for
  consensus; running both surfaces different posts
- wait for: timeline items; a "try reloading" card is rate limiting, not an
  empty result

## Open a post or profile

- post: `https://x.com/<handle>/status/<id>`
- profile: `https://x.com/<handle>`
- list: `https://x.com/i/lists/<id>`
- open the post rather than the search snippet when the reply chain matters
