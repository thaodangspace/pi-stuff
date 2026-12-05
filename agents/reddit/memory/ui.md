# UI map

- Reddit renders in **Vietnamese** in this profile; nav and button labels match
  Vietnamese strings (e.g. "Phần bình luận", "giờ trước"), not English ones.
- Fast extraction: `document.querySelector('shreddit-post')` exposes attributes
  `post-title`, `score`, `comment-count`, `created-timestamp`, `permalink` —
  cheaper and steadier than parsing rendered text.
- Thread pages render only ~10 top-level comment nodes; `?sort=top` ranks them,
  and scrolling does not reliably lazy-load more.
- `browser_*` tools require the Playwright extension in the profile the agent
  pins; the failure is pre-navigation (see `blockers.md`).

## 2026-12-04T06:11:26.169Z · run 20261204T060817Z-01e04d

- old.reddit thread page: post is `.thing.link` (`time[datetime]`,
  `data-score`, `.usertext-body`), comments are `.commentarea .thing.comment`
  (`.usertext-body` text, `.score.unvoted[title]` score, `data-author`).
- old.reddit search results: `.search-result-link` → `a.search-title` (text +
  href), `time[datetime]`, `.search-result-meta` (score, comment count, sub).
- new reddit (www) search results have **no** `shreddit-post` nodes; harvest
  `a[href*="/comments/"]` inside `search-telemetry-tracker` instead.
- old.reddit is not localised here (English UI, English dates/permalink slugs),
  so no Vietnamese label matching is needed there.

## 2026-12-04T06:16:31.952Z · run 20261204T061510Z-7719ee

- old.reddit comment nodes aggregate the whole tree in one page, but
  `data-parentid` is empty; derive nesting by counting `.comment` ancestors of
  each `.thing.comment` (DFS pre-order), not by trusting parent ids.
- the header comment count can be 1 higher than the rendered `.thing.comment`
  count on old.reddit even with no `.morechildren` / "[removed]" nodes; treat
  the DOM as complete when both `?sort=top` and `?sort=new` return the same
  `data-fullname` set.
- comment scores differ by ±2 between two loads of the same page (vote fuzz);
  quote the value from one load and say so.
