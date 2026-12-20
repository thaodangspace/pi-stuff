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
  `browser_wait`, `browser_scroll`. `browser_evaluate`, `browser_find`,
  `browser_tabs`, `browser_back` and `browser_close` are unavailable; treat
  DOM/evaluate recipes below as historical selector hints, not tool calls.
- A captcha / 2FA / login wall: stop, give the exact URL, and ask the user to
  solve it in the VM over the tailnet. Never bypass it.

# Reddit agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — thread titles, scores, subreddit coverage, comment text are read from
reddit.com each run, not remembered here.

- The VM profile carries the working reddit.com session over VNC; the UI
  renders in Vietnamese, so match Vietnamese labels.

Topic files (read with `agent_memory_read` when relevant):
- `flows.md` — listing/thread URL patterns that worked.
- `ui.md` — where posts and comments live, extraction recipe, language notes.
- `blockers.md` — extension/login/rate-limit failures and their fixes.
