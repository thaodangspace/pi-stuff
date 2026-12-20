# UI map

> Native runtime note (2026-12-20): `browser_evaluate`, `browser_run_code_unsafe`
> and DOM querying tools are unavailable. Use `browser_snapshot` (with
> continuation for long feeds), `browser_scroll`/`browser_press` (PageUp/PageDown/
> Home/End/Arrows only), and `browser_open`; the DOM/selector details below are
> historical hints for interpreting snapshots, not executable JavaScript.

Append only what changes automation: selectors, element locations, language of
the UI, viewport or scroll behaviour. No post or account content.

- Threads renders in the profile's locale; match the actual on-screen labels
  instead of assuming English.
- Logged-out visitors get an interstitial/login wall on nearly every route; if
  it appears, the profile lost its session — report it, do not guess content.
- No post-level selectors are verified yet. Verify once with a live post, then
  record the cheapest stable extraction here (preferred over parsing rendered
  text).
- Engagement counts are abbreviated and localized (`1.2K`, `3,4 Tr`); quote them
  as displayed rather than converting silently.
- Timestamps are relative (`2h`, `3d`); note that they cannot be pinned to an
  absolute date.

## 2026-12-04T06:25:47.140Z · run 20261204T062416Z-7b939f

## Verified 2026-12-04 (run 20261204T062416Z-7b939f)

- Left nav (desktop + a duplicated compact nav) carries Home / New thread /
  Search / Messages / Activity / Profile / Insights / More; a "Log in" link in
  that nav means the session is logged out.
- Logged-out pages end with a footer panel "Log in or sign up for Threads" and
  "Log in with username instead" (`a[href^="/login"]`, 3 per page).
- Post row anatomy (SSR): `a[href="/@handle"]` + `img[alt="<handle>'s profile
  picture"]`, then a timestamp link `a[href="/@handle/post/<shortcode>"]`
  containing `<time>` whose accessible name is absolute ("04/04/26") for older
  posts and relative ("2 hours ago", visible text "2h") for recent ones.
  Engagement is in buttons named `Like 371` / `Comment 7` / `Repost 2` /
  `Share 4` — parse the accessible name, not the visible span.
- `role="status"` elements are skeleton placeholders ("Loading..."); 89 of them
  with 0 `a[href*="/post/"]` means the feed never rendered.
- Filter tabs, if they render, would be `[role="tab"]`; none in the logged-out
  blocked state. Quote timestamps and counts exactly as displayed (localized).

## 2026-12-04T06:28:17.487Z · run 20261204T062638Z-2a0b53

## Verified hydrated 2026-12-04 (run 20261204T062638Z-2a0b53)

- Logged-out but hydrated UI has **no** filter tabs: 0 `[role="tab"]`, no
  `tablist` string in the DOM, no Top/Recent/Profiles/Tags labels anywhere on
  `/search?q=AI`. Do not report "filters: none exist" universally — report "none
  visible while logged out".
- Cheapest post inventory: `a[href*="/post/"]`, drop hrefs ending `/media` (the
  same post appears twice when it has a media attachment).
- `time[datetime]` gives an absolute ISO instant; visible text may be
  `05/12/26` (MM/DD/YY) or relative (`2h`). Use `time.textContent` for the report.
- Engagement accessible names on a permalink: `Like299` / `Comment16` /
  `Repost` / `Share`; Reply rows have single-digit `Like1` / `Comment1`. Repost
  and Share names stay bare when the count is 0 or not rendered.
- Reply rows repeat the author handle, so dedupe handles via
  `/^\/@[^/]+$/` hrefs before counting participants.

## 2026-12-04T06:33:58.128Z · run 20261204T063008Z-9c6a5e

## Verified 2026-12-04 (run 20261204T063008Z-9c6a5e)

- Permalink header carries a views line as plain text above the timestamp
  (`2.4M views`, `7.7K views`, `12.5K views`) — logged out still shows it.
- A permalink page ends with a "Related threads" block: older-dated posts on the
  same subject, each with its own time/engagement. Cheap way to widen a topic
  without more navigation.
- Pinned author follow-up renders as the second row with `· Author` and a
  `Pinned` label; useful for "did the author add the link/prompt later".
- A single row can read `Post not available` inside an otherwise normal result
  list — skip it, it is not a load failure.
- `document.body.innerText` gives the whole result page (handles, dates, full
  text, 4 engagement numbers in order likes/replies/reposts/shares); it is
  cheaper and more complete than the a11y snapshot for these searches.

## 2026-12-04T06:47:34.169Z · run 20261204T064643Z-6aa480

## 2026-12-04 · run 20261204T064643Z-6aa480

- Logged-out `/` shows a `role="dialog"` onboarding overlay ("Say more with
  Threads", "Continue with Instagram") that intercepts pointer events over the
  nav — a click on the nav "Log in" link times out with "subtree intercepts
  pointer events". Navigate to `/login/` instead of clicking through.
- `/login/` layout: heading text, two textboxes (`Username, phone or email`,
  `Password`), `button "Log in"`, link `Forgot password?`, then
  `button "Continue with Instagram"`. No cookie/consent banner is shown for
  Profile 22 (only a footer "Cookies Policy" link), so nothing blocks typing.

## 2026-12-04T06:59:48.231Z · run 20261204T065436Z-658816

## 2026-12-04T07:00Z · run 20261204T065436Z-658816 (logged-in UI map)

- Left nav when logged in: For you · New thread · Search · Messages · Activity ·
  **Profile** · **Insights** · **Saved** · Feeds · Following · Ghost posts ·
  More. Presence of Profile/Insights/Saved = logged in (no "Log in" link).
- Post wrapper heuristic that works in feed, search, and trend views: from each
  `<time>`, climb ancestors until the parent has ≥2 children that each contain a
  `<time>`; that node is the post row. Its `innerText` (newline-split) is
  `handle | topic | time | post text | Translate | <counts>`.
- Engagement in a row is 4 numbers in order: **likes, replies, reposts,
  shares**; a carousel post inserts `1 / N` before them, so count from the right.
- Permalink view adds `"<n> views"` as the first line under the "Thread" header,
  and lists the author's self-reply chain inline (one `<time>` per post).
- Logged in, the "Log in for more threads about this topic." boundary marker and
  the login footer are absent — that marker now reliably means logged out.
- Posts carry a topic pill (e.g. trending tag name) between handle and time;
  it is part of `innerText`, not the post text.

## Login-wall recovery

- After the user signs in, no restart is needed: reload `https://www.threads.com/`
  and the nav switches to Profile/Insights immediately (same browser session).

## 2026-12-04T07:02:47.389Z · run 20261204T065747Z-af74cc

## 2026-12-04T07:05Z · run 20261204T065747Z-af74cc (logged in)

- Logged-in `/` layout (VI locale): left nav `For you / New thread / Search /
  Messages / Activity / Profile / Insights / Saved / Feeds / Edit / Following /
  Ghost posts / More`, then the feed, then a right rail `Trending now` (AI
  summaries + "N posts") and `Follow suggestions` (bio + follower count).
- The page does **not** scroll via `window` (`window.scrollY` stays 0); the
  feed is an inner scroll container. `page.mouse.wheel` over the feed column is
  the reliable scroller — don't compute scroll offsets from `window`.
- Feed rows: `a[href="/@handle/post/<shortcode>"]`, handle as plain text first
  line, optional topic badge second line ("Food Threads", "AI Threads"), then
  relative time, post text, "Translate", then 4 counts. Media posts duplicate
  the href as `/media` — dedupe.
- Permalink header shows `<n> views` above the timestamp; `time[datetime]` gives
  the absolute instant even when text is `4h`.

## 2026-12-04T07:09:49.701Z · run 20261204T070440Z-6d44ec

## 2026-12-04T07:09Z · run 20261204T070440Z-6d44ec (logged in, search views)

- Distinguishing a post's own media from noise on a permalink: reply photos and
  Shopee/link-card thumbnails also render as `img`. The reliable own-post signal
  is `img[alt^="Photo by"]` (one per slide); anything with a long product title
  as alt is a link preview, not post media.
- A multi-slide post shows `1 / N` as separate lines inside the row `innerText`,
  so in search lists the tail numbers must be read from the right (likes stays
  fixed at the 4th-from-last position).
- Search page scroll: `window.scrollY` does move on `/search` (observed 5900
  after 7 wheels) — the "scrollY stays 0" note applies to the home feed only.
- Follower count + display name in one read from `/@handle`: `body.innerText`
  line 14-ish is `<n> followers\n·\n<n> recent views`; `document.title` is
  `<name> (@handle) • Threads, Say more`. No display name means the account never
  set one (page repeats the handle twice).

## 2026-12-04T07:16:52.399Z · run 20261204T071347Z-3b085b

## 2026-12-04T07:18Z · run 20261204T071347Z-3b085b (logged in, profile view)

- Profile header: `h1[level=1]` = display name, next line = handle; then a row of
  **buttons** `"<n> followers"` and `"<n> recent views"` (there is **no following
  count** on a Threads web profile). A bio, when present, is plain text between
  that row and the Follow/Message buttons; an absent bio leaves no blank line —
  do not infer "hidden bio".
- Header action icons are links: `instagram.com/<handle>/` (the IG link-out),
  notification bell, "More". Only an actual website/link-in-bio renders as extra
  text+link under the bio.
- Profile tabs are plain links `Threads` (= `/@handle`), `Replies`, `Media`,
  `Reposts` → `/@handle/replies|media|reposts`. They are **not** counts and
  `/media` can omit posts (5 posts on Threads tab, only 4 on Media) — count posts
  from the Threads tab, scroll to load, never from `/media`.
- Engagement on a profile row: zeros are omitted, so a row's number list is
  `likes[, replies][, reposts][, shares]` and cannot be mapped positionally.
  Read the a11y snapshot instead: buttons are named `Like 670` / `Reply 13` /
  `Repost 1` / `Share 12`; a bare `Repost` button means 0. (These are accessible
  names, not `aria-label` attributes — attribute scraping returned nothing.)
- Permalink: `"<n> views"` hangs under the `Thread` heading; when there are no
  replies the page prints `No replies yet` then `View activity`, so 0-reply posts
  are countable from innerText.
