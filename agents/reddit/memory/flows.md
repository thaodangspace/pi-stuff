# Flows

## Read a subreddit listing

- entry: `https://www.reddit.com/r/<name>/` — add `?sort=new` for newest, or
  `top/?t=day|week|month` for ranked
- wait for: `shreddit-post` nodes to render (the feed is JS-driven)
- result: one node per post; read attributes instead of parsing text (`ui.md`)

## Read a thread

- entry: the post `permalink`, optionally with `?sort=top`
- only the first ~10 top-level comments render; for depth, open the
  sub-thread/permalink of the comment instead of scrolling the same page
- stop once the question is answered; long scrolls rarely load more

## 2026-12-04T06:11:26.170Z · run 20261204T060817Z-01e04d

## Read a thread (preferred)

- entry: `https://old.reddit.com/r/<sub>/comments/<id>/<slug>/?sort=top`
- renders the whole comment tree server-side in one page (no lazy loading,
  no truncation at ~10 comments), far cheaper than the JS thread page
- fallback only if old.reddit redirects: the normal `www.reddit.com` thread

## Search

- posts: `https://old.reddit.com/search?q=<terms>&sort=relevance&t=year`
- scoped: `https://old.reddit.com/r/<sub>/search?q=<terms>&restrict_sr=on&sort=new&t=year`
- several subs at once: `https://old.reddit.com/r/a+b+c/search?q=...&restrict_sr=on`
  (sorted `new` surfaces recent items that relevance ranking hides)
- `www.reddit.com/search/?q=...` tokenises loosely (returns unrelated subs);
  prefer old.reddit search, then confirm inside the sub

## 2026-12-04T06:16:31.952Z · run 20261204T061510Z-7719ee

- full-tree sweep: load `?sort=top` once, extract every `.thing.comment`, then
  reload `?sort=new` and compare `data-fullname` sets to prove nothing was
  truncated (cheaper and more reliable than chasing "load more" links).
