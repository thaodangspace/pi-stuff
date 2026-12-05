# Browser runtime: the `browser` OrbStack VM

Since 2026-12-04 every browser agent drives the Google Chrome (stable, headed)
inside the `browser` VM through `~/.local/bin/pw-mcp-browser`, not a Mac Chrome
profile. Consequences for everything below:

- The VM's profile is **not** the Mac's `~/ChromePlaywright`/"Profile 22": no
  cookie or session carries over. A site is only logged in after the user signs
  in inside the VM over VNC (`ansible/browser/browser.sh open`); a login wall is
  a hand-off, not a retry.
- Notes below that mention Profile 22, `chromeUserDataDir`, or "the profile is
  logged in" describe the old Mac profile. Read them as history; the login state
  they describe no longer applies.
- A captcha / 2FA / login wall: stop, give the exact URL, and ask the user to
  solve it in the VM over the tailnet. Never bypass it.

# Threads agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — post text, handles, topic coverage, engagement counts, and dates are
read from Threads each run, not remembered here.

- Chrome profile "Profile 22" has the Playwright extension. As of 2026-12-04
  (run 20261204T065747Z-af74cc) it is **logged in**: `/` is a real "For you"
  feed with the full left nav. Test with `a[href^="/login"]` — if that node
  exists, the session dropped and pages fall back to the logged-out teaser that
  ends in a "Log in for more threads" panel.
- `https://*.cdninstagram.com` and `https://*.fbcdn.net` must stay in
  `allowedOrigins` or pages render unstyled and unhydrated.
- Feed rows are virtualized; accumulate post hrefs while scrolling instead of
  reading the DOM once.

Topic files:
- `flows.md` — search/tag/profile/permalink URL patterns, feed scrolling.
- `ui.md` — where filters, posts, replies, and counts live; extraction notes.
- `blockers.md` — login walls, rate limits, blocked assets, workarounds.
