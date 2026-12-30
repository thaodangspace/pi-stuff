# X agent memory

Automation knowledge only: flows, control locations, blockers. Never page
content — handles, topics, post text, counts, and dates are read from X each
run, not remembered here.

- Native browser runtime: Google Chrome (stable, headed) in the `browser`
  OrbStack VM, profile `/home/dt/.config/pi-browser-native`, driven through the
  native Playwright connection. Logged in to x.com as of 2026-12-20 (lands on
  `/home`, title `Trang chủ / X`).
- Build searches from the URL; do not type into the search box.
- Human pacing is enforced by frontmatter `browser.native.pacing`: 8–15 s between
  page-affecting actions, 60 s cooldown after every 12 actions. Snapshots/waits
  are not delayed. A slow tool call during a paced action is expected; do not
  retry it in parallel.
- x.com injects a hidden `<iframe style="display: none;">` (about:blank). The
  policy allows inherited-origin subframes (`about:blank`, `about:srcdoc`) as of
  2026-12-20; top-level `about:blank` stays denied.

Topic files (read with `agent_memory_read` when relevant):
- `flows.md` — URL/search patterns that worked.
- `ui.md` — where controls and post elements live, selector notes.
- `blockers.md` — rate limits, blocked assets, login walls, and their workarounds.
