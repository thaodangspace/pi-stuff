# Flows

> Native runtime note (2026-12-20): the native tools are `browser_open`,
> `browser_snapshot` (continuations for long pages), `browser_click`,
> `browser_type`, `browser_press` (scroll keys only), `browser_wait`, and
> `browser_scroll`. Historical `browser_evaluate`/`run_code`/DOM notes below are
> selector hints only and cannot be called in native mode.

## Search

- entry: `https://www.threads.com/search?q=<urlencoded query>`
- variants: the filter tabs the page exposes (top / recent, tags / accounts);
  read the tab labels instead of inventing query parameters
- when to use: default for topic missions; reproducible, unlike the "For you" feed
- wait for: result rows to render (the feed is JS-driven)
- note: a login prompt or "something went wrong" card is not an empty result

## Tag page

- entry: `https://www.threads.com/tag/<tag>` (no `#`)
- fallback: search for `#<tag>` if the tag route does not resolve

## Profile and post

- profile: `https://www.threads.com/@<handle>` (add `/replies`, `/reposts`, or
  `/media` where the profile exposes them)
- single post: `https://www.threads.com/@<handle>/post/<shortcode>`
- open the post permalink rather than the search snippet when the reply chain or
  the rest of an author's chain matters
- `threads.net` links redirect to `threads.com`; normalize to `www.threads.com`

## 2026-12-04T06:25:47.141Z · run 20261204T062416Z-7b939f

## Verified 2026-12-04 (run 20261204T062416Z-7b939f)

- `https://www.threads.com/search?q=AI` works over plain navigation and returns
  SSR-rendered result rows even when JS/CSS are blocked; column heading is the
  query in quotes. No filter tabs were in the DOM in that state — tabs are
  client-rendered, so a tab-less view is not proof of "no filters".
- Tag results appear as `https://www.threads.com/search?q=<tag>&serp_type=tags&tag_id=<id>`
  inside posts; reuse that shape when a tag page needs to be opened.
- Post links are plain `<a href="/@handle/post/<shortcode>">` in the SSR HTML;
  a reliable post inventory is `document.querySelectorAll('a[href*="/post/"]')`.
- A logged-out search is not empty: the list renders, then ends with
  "Log in for more threads about this topic." — treat that node as the
  logged-out boundary marker, not as the end of results.

## 2026-12-04T06:28:13.342Z · run 20261204T062638Z-2a0b53

## Verified 2026-12-04 (run 20261204T062638Z-2a0b53, hydrated)

- `https://www.threads.com/tag/AI` resolves (title `<tag> · 342M threads`) but
  returned the same ordering as `?q=AI`; treat the tag route as a view of search,
  not a separate corpus.
- Permalink pages render the reply chain inline: `document.querySelectorAll('time')`
  yields one per post/reply in display order, and the thread header carries a
  views count as plain text (`897 views`).
- Timestamps: every `<time>` has a `datetime` ISO attribute even when the visible
  text is relative (`2h`) — read `time[datetime]` for the real instant, quote the
  visible text for the report.
- Home `/` is a logged-out teaser (~5 posts), not a feed; use search/tag/profile.

## 2026-12-04T06:33:58.129Z · run 20261204T063008Z-9c6a5e

## Verified 2026-12-04 (run 20261204T063008Z-9c6a5e)

- Tag route only resolves for ASCII/alphanumeric tags (`/tag/spotifywrapped`
  → title `spotifywrapped · 112K threads`, `/tag/meme` → `16M threads`).
  A non-ASCII tag (`/tag/h%C3%A0i`) returns title `h%C3%A0i` and literal
  "No results." — use `?q=%23hài` or search the plain word instead.
- Query with spaces works as `?q=c%C3%B4ng%20ngh%E1%BB%87`; no `+` needed.
- Search matches substrings, so short VN words are unusable (`hài` returns
  "Hải Phòng", "hải ly", "hai bé hải ly"). Use 2+ syllable phrases or slang
  with few false friends (`xàm` worked well).
- Generic single-word English queries can be dead weight: `?q=Trump` returned
  ~20 low-quality old posts, not the day's news. `?q=<proper noun from the
  story>` (`NVIDIA`) surfaced the live thread instead.

## 2026-12-04T06:47:34.168Z · run 20261204T064643Z-6aa480

## 2026-12-04 · run 20261204T064643Z-6aa480

- Login form: `https://www.threads.com/login/?show_choice_screen=false` goes
  straight to "Log in with your Instagram account" (username/phone/email +
  password + Log in button, plus "Continue with Instagram" alternative).
  The username field is `document.activeElement` on load, so the user can type
  immediately. Plain `/login/` may show the choice screen first.
- The left-nav "Log in" link (`/login?show_choice_screen=false`) is a real link
  but clicking it can be intercepted by the logged-out onboarding dialog; direct
  navigation to the same URL is the reliable route.

## 2026-12-04T06:59:48.231Z · run 20261204T065436Z-658816

## 2026-12-04T07:00Z · run 20261204T065436Z-658816 (logged in)

- Search filter tabs are plain `<a href>` with these real params (no JS click
  needed), same for every query:
  - Top:      `/search?exact_match=false&q=<q>`
  - Recent:   `/search?exact_match=false&q=<q>&filter=recent`
  - Profiles: `/search?exact_match=false&q=<q>&filter=profiles`
- `/search` with **no** query is the trends rail: ~15 trending topics each with
  an AI-written summary line and a post count, href shape
  `/search?q=<topic>&serp_type=trends&trend_fbid=<id>`; the same call also lists
  "Follow suggestions". Best starting point for a "what's happening today" run.
- `?q=<word>&serp_type=tags&tag_id=<id>` is the tag-scoped view; a bare
  `?q=<single-word tag>` can 302 into it (e.g. `?q=Claude` →
  `/search/?q=claude&serp_type=tags&exact_match=false&filter=recent`). `filter=`
  survives the redirect.
- Pagination is infinite scroll only: `window.scrollBy(0,~1500)` then wait
  ~1.2–1.5 s appends the next batch (7 → 13 posts observed). No page/cursor
  parameter in the URL.
- Trend pages mix in loosely related posts (they are a query, not a curated
  set), so filter by topic before quoting.
- Relative timestamps ("1h", "23h", "1d") for recent items, absolute
  ("11/10/26") for older ones; `time[datetime]` is always the exact instant.

## 2026-12-04T07:02:47.389Z · run 20261204T065747Z-af74cc

## 2026-12-04T07:05Z · run 20261204T065747Z-af74cc (logged in)

- The pinned profile is now **logged in**: `/` renders the real "For you" feed
  (nav shows Profile/Insights/Saved/Feeds, no `a[href^="/login"]`). Check
  `!!document.querySelector('a[href^="/login"]')` to tell logged-in from teaser.
- Feed flows: open `/`, then scroll with `page.mouse.wheel(0, 1600)` after
  `page.mouse.move(500, 500)`. ~25 posts per ~10 wheels, lazy-loaded.
- Feed rows are virtualized: DOM holds only ~6–11 rows at a time, so accumulate
  into a `window.__seen[href]` map on every scroll step; a single read loses rows.
- Row innerText order: `handle · [topic badge] · time · text · Like/Reply/
  Repost/Share` (Vietnamese UI inserts "Translate"). Read the numbers in that order.
- Follower count: open `https://www.threads.com/@<handle>` and regex
  `([\d.,KMB]+)\s*followers` on `body.innerText`; display name is in
  `document.title` as `<name> (@handle) • Threads, Say more`.
- Permalink engagement confirmed on-page as 4 numbers + `<views> views` line.

## 2026-12-04T07:09:49.701Z · run 20261204T070440Z-6d44ec

## 2026-12-04T07:09Z · run 20261204T070440Z-6d44ec (logged in)

- For Vietnamese lifestyle/product topics, the *verb* in a phrase pulls in
  noise: `outfit đi làm` matches every recruitment/spam post containing "đi
  làm", so `filter=recent` is unusable there. Replacing the verb with the domain
  noun (`outfit công sở`) gave a far cleaner result set — try the noun variant
  before reporting thin results.
- `filter=recent` on such a query is not a rate limit and not an empty page: it
  renders fine, just full of job ads and unrelated replies. Check row text before
  concluding "no results".
- Iterating profile loads in a single `browser_run_code_unsafe` call (goto +
  waitForTimeout + evaluate per handle) worked for 6 handles back-to-back with no
  throttle.

## 2026-12-04T07:16:58.887Z · run 20261204T071347Z-3b085b

## 2026-12-04T07:18Z · run 20261204T071347Z-3b085b

- Profile audit flow (fast, one tab): `/@handle` → read header from a11y snapshot
  (name/handle/followers/views) → inventory `a[href*="/post/"]` minus `/media` →
  loop permalinks in one `run_code` call (2.2 s wait each) reading
  `body.innerText` for `views`, counts, and `No replies yet` → `/replies`,
  `/reposts` for activity type.
- Profile tab rows render in place via `/@handle` (SPA): after scrolling the
  Threads tab, navigating to `/replies` etc. works with plain `page.goto`.
- Follower count drifts within a run (276 → 278 over ~2 min on an actively
  growing account), so quote it with the read time.
