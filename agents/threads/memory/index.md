# Browser runtime: the `browser` OrbStack VM

The browser agents drive Google Chrome (stable, headed) inside the `browser` VM
through the native Playwright connection (authenticated SSH tunnel to the
loopback CDP port), not a Mac Chrome profile and not Playwright MCP. The active
VM profile is `/home/dt/.config/pi-browser-native`; its own cookies/logins are
as described below.

- The VM's profile is **not** the Mac's `~/ChromePlaywright`/"Profile 22": no
  cookie or session carries over. A site is only logged in after the user signs
  in inside the VM over VNC (`ansible/browser/browser.sh open`); a login wall is
  a hand-off, not a retry.
- Native tools are `browser_open`, `browser_snapshot`, `browser_click`,
  `browser_type`, `browser_press` (PageUp/PageDown/Home/End/Arrows only),
  `browser_wait`, `browser_scroll`. `browser_evaluate`, `browser_run_code_unsafe`,
  `browser_find`, `browser_tabs`, `browser_back` and `browser_close` are
  unavailable; treat DOM/evaluate recipes below as historical selector hints,
  not tool calls.
- A captcha / 2FA / login wall: stop, give the exact URL, and ask the user to
  solve it in the VM over the tailnet. Never bypass it.

# Threads agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — post text, handles, topic coverage, engagement counts, and dates are
read from Threads each run, not remembered here.

- The VM profile is **logged in** to Threads/Instagram when `/` renders the
  full left nav. In native snapshots, a "Log in" link means the session dropped
  and pages fall back to the logged-out teaser; report it instead of guessing.
- `https://*.cdninstagram.com` and `https://*.fbcdn.net` remain in
  `allowedOrigins` for the native content/frame policy.
- Feed rows are virtualized; accumulate post hrefs while scrolling instead of
  reading the DOM once.

Topic files:
- `flows.md` — search/tag/profile/permalink URL patterns, feed scrolling.
- `ui.md` — where filters, posts, replies, and counts live; extraction notes.
- `blockers.md` — login walls, rate limits, blocked assets, workarounds.
