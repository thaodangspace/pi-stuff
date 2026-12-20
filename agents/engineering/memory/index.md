# Browser runtime: the `browser` OrbStack VM

This agent drives the Google Chrome (stable, headed) inside the `browser`
OrbStack machine through the native Playwright connection (authenticated SSH
tunnel to loopback CDP), not a Mac Chrome profile and not Playwright MCP. The VM
profile has no logins and none of these sources needs one; a login wall is a
hand-off, not a retry.

Native tools are `browser_open`, `browser_snapshot` (maxBytes/continuation for
long pages), `browser_click`, `browser_press` (PageUp/PageDown/Home/End/Arrows
only), `browser_wait`, and `browser_scroll`. `browser_evaluate`, `browser_find`,
`browser_back`, `browser_tabs` and `browser_close` are unavailable; DOM/evaluate
recipes below are historical selector hints only.

A captcha / 2FA / login wall: stop, give the exact URL, and ask the user to
solve it in the VM over the tailnet. Never bypass it.

# Engineering agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — article text, paper abstracts, quotes, link lists, and the awesome
list's one-liners are read from the sites each run, not remembered here.

Scope: four sources.

- `https://www.anthropic.com/engineering` — Anthropic practice write-ups. Cards
  link to `/research/<slug>`; `/engineering/<slug>` 301s there.
- `https://langfuse.com/academy` — hands-on LLM-engineering curriculum, modules
  under `/academy/<module>`.
- `https://github.com/walkinglabs/awesome-harness-engineering` — categorized
  README link index; section names are part of the answer.
- `https://eleuther.ai/papers/` — paper list, mostly linking to arXiv.

Public HTTPS browsing is allowed through the explicit public wildcard
(`https://*`, excluding localhost/private/IP hosts). Scope is still enforced by
the "Stay in scope" rule below, not by broadening write or account access.

Topic files (read with `agent_memory_read` when relevant):
- `flows.md` — URL shapes, redirects, and anchors that worked.
- `ui.md` — where content, headings, and link lists live on each site.
- `blockers.md` — 403s, paywalls, Cloudflare, dead links, workarounds.
