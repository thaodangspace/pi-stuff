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

# X agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — handles, topics, tweet text, counts, and dates are read from X each
run, not remembered here.

- Chrome profile "Profile 22" is the one with the Playwright extension; x.com is
  currently blocked there by client-side request blocking (see `blockers.md`).
- Build searches from the URL; do not type into the search box.

Topic files (read with `agent_memory_read` when relevant):
- `flows.md` — URL/search patterns that worked.
- `ui.md` — where controls and post elements live, selector notes.
- `blockers.md` — rate limits, blocked assets, login walls, and their workarounds.
