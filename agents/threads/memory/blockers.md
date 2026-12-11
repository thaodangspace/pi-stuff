# Blockers

Login walls, rate limits, missing extension, blocked assets, and the workaround
or the decision to hand it back to the user. No page content.

<!--
## <symptom>
- where: <url / screen>
- seen: <date> · <run id>
- symptom: <exact error text>
- fix / workaround: <what unblocks it, or "ask the user">
-->

## Unhydrated page: asset CDN not in `allowedOrigins`

- where: every threads.com page (home, /search?q=…) in Profile 22
- seen: 2026-12-04 · run 20261204T062416Z-7b939f
- symptom: unstyled HTML, ~89 `role="status"` "Loading..." skeletons, 0
  `a[href*="/post/"]`, console `net::ERR_BLOCKED_BY_CLIENT` for
  `static.cdninstagram.com/rsrc.php/…`
- cause: Playwright MCP `--allowed-origins` is a **request** allowlist (not just
  navigation), so the agent's own origin list blocked Threads' JS/CSS
- fix: `https://*.cdninstagram.com` and `https://*.fbcdn.net` are now in the
  agent's `allowedOrigins`. SSR HTML still works when hydration fails, so treat
  an unstyled page as "partial read", not "no results"
- note: this is also the likely cause of the x.com asset blocker; check
  `allowedOrigins` before blaming a Chrome extension

## Logged out in the pinned profile

- where: https://www.threads.com/ and /search?q=AI
- seen: 2026-12-04 · run 20261204T062416Z-7b939f
- symptom: nav shows "Log in"; list ends with "Log in for more threads about
  this topic."; footer "Log in or sign up for Threads"; home feed never loads
- workaround: ask the user to sign in to Threads/Instagram in Chrome Profile 22
  (the agent must not perform login). Until then report logged-out, limited
  results and stop at the boundary marker

## 2026-12-04T06:28:13.343Z · run 20261204T062638Z-2a0b53

## RESOLVED 2026-12-04 · run 20261204T062638Z-2a0b53

- Asset blocker is gone: `static.cdninstagram.com` JS/CSS load, `body` bg is
  `rgb(16,16,16)` (dark theme applied), 0–1 `role="status"` skeletons, post text
  and `<time>` render. No `ERR_BLOCKED_BY_CLIENT` remains. Only console noise is
  Meta's own minified React error #418 (hydration mismatch) — harmless.
- Logged-out state still applies, but it is a *teaser*, not a wall: `/` renders
  ~5 public posts (different set each load), `/search?q=` and `/tag/<tag>` render
  ~16–22, all ending at the "Log in for more threads about this topic." / "Log
  in or sign up for Threads" panel. Read those, then stop — do not scroll for more.
- A permalink whose shortcode was guessed/typo'd 302s to `/?error=invalid_post`.
  `/` is the failure URL: re-read the real `a[href*="/post/"]` href instead of
  inventing shortcodes.
- Search result *sets* differ between consecutive loads (ordering and which
  posts appear), so record the permalink you actually read, not "top result".

## 2026-12-04T06:34:02.170Z · run 20261204T063008Z-9c6a5e

## 2026-12-04 · run 20261204T063008Z-9c6a5e

- No throttle hit across ~10 sequential single-tab loads (5 searches, 3 tags,
  3 permalinks) inside a few minutes. Keep one tab and navigate; no backoff
  needed until a "Something went wrong" card appears (not seen this run).
- Console shows 1–4 errors per page load (Meta React #418/#423 hydration noise);
  harmless, do not treat as a failed load — check for post text instead.

## 2026-12-04T06:59:53.785Z · run 20261204T065436Z-658816

## 2026-12-04T06:54Z · RESOLVED — logged out in the pinned profile

- User signed in to Threads/Instagram in Chrome Profile 22. Confirmed logged in:
  nav shows Profile/Insights/Saved/Messages/Activity/Feeds, home `/` renders a
  real "For you" feed, no "Log in for more threads" marker anywhere.
- Do not attempt login again; if a future run shows the "Log in" link and the
  boundary marker, the session lapsed → ask the user to sign in, do not fake a
  full report.
- Still true: keep `*.cdninstagram.com` and `*.fbcdn.net` in `allowedOrigins`,
  else the page renders unhydrated.
- No rate limit hit across ~12 sequential single-tab loads this run (4 trend
  pages, 4 searches, 3 permalinks). Console still logs Meta React #418/#423
  hydration noise on every load — harmless, check for post text instead.

## 2026-12-04T07:02:47.389Z · run 20261204T065747Z-af74cc

## 2026-12-04T07:05Z · run 20261204T065747Z-af74cc — logged-out blocker RESOLVED

- The pinned profile is logged in now; `/` is a working feed, not a teaser. The
  "Logged out in the pinned profile" note above applies only to earlier runs.
- Re-check per run with `document.querySelector('a[href^="/login"]')`; if it
  returns a node, the session dropped and the old teaser limits apply again.
- No rate limit across ~30 feed scrolls + 10 profile loads in one tab this run.

## 2026-12-04T07:16:52.402Z · run 20261204T071347Z-3b085b

## 2026-12-04T07:18Z · run 20261204T071347Z-3b085b

- No rate limit across ~12 loads in one tab (profile ×3, /replies, /reposts,
  /media, 5 permalinks) inside ~4 minutes; the 5-permalink loop inside one
  `run_code` call with 2.2 s waits worked fine.
- One profile row rendered as `Post hidden by your Hidden Words settings.
  Manage / Show` instead of the post. That is the scout account's own filter, not
  a deleted post — report it as "hidden by viewer's Hidden Words", not as missing.

## 2026-12-04T08:41:02.368Z · run 20261204T084032Z-a7978b

## 2026-12-07T11:05Z · VM Chrome is logged out of Threads

- where: https://www.threads.com/ and `?feed=following` in the `browser` VM
- symptom: `a[href^"/login"]` present (2×), no left nav, "Continue with Instagram"
  CTA, feed is the logged-out teaser (5–6 posts) in a Japanese/German locale
- consequence: the user's own "For you" feed is unreadable; a teaser read is not
  the same result — do not present it as the user's feed
- fix: human signs in to Threads/Instagram in the VM's Chrome over VNC
  (`ansible/browser/browser.sh open`), then reload `/`

## 2026-12-07T11:05Z · Browser tools missing in every child (env markers)

- where: any agent with `browser:` in frontmatter (threads, reddit, x, browser-vm)
- symptom: child system prompt has no `## Browser` section, no `mcp__browser__*`
  tools, no `agent_memory_*`; the model reports `blocked` with no page visited
- cause: `pi-browser-subagents` reads `PI_HC_AGENT_FILE` / `PI_HC_RUN_DIR`, but
  `pi-hc-subagents` 0.5.0 never exports them (markers are only `PI_HC_SUBAGENT`,
  `_RUN_ID`, `_CHILD_ID`, `_PARENT_SESSION`, `_PIPE`, `_ALLOWED_COMMANDS`), so
  `loadAgentConfig()` returns null and Playwright MCP is never registered
- workaround: drive the MCP server by hand — send `initialize` +
  `tools/call browser_navigate|browser_evaluate` over `/Users/dt/.local/bin/pw-mcp-browser`
- real fix: export `PI_HC_AGENT_FILE` (`agent.filePath`), `PI_HC_AGENT`
  (`agent.name`) and `PI_HC_RUN_DIR` (`paths.runDir`) in
  `extensions/pi-interactive-subagents/src/child/child-command.ts` spawn markers.
  The current extension exports the renamed `PI_INTERACTIVE_SUBAGENT_*` markers.

## 2026-12-04T08:41Z · run 20261204T084032Z-a7978b — session lapsed again

- `/` shows `a[href^="/login"]`, "Continue with Instagram" CTA, no left nav, but
  ~5 public posts still render (teaser). Logged-in check still works.
- Browser env fact: UA is `X11; Linux x86_64` Chrome/158, `navigator.webdriver`
  false, tz Asia/Saigon, 1920x971 @ dpr 1, 12 cores / 16 GB. This Chrome runs in
  a Linux VM, not on the Mac host — do not report Mac-only details (no
  `navigator.userAgent` "Macintosh" token).
- Sign-in is a human step in that VM's Chrome; agent must not log in.
