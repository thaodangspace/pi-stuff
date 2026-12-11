# Blockers

None confirmed in the browser yet (seed file, 2026-12-04). Entries below are
things to expect rather than observed failures.

## Blog / docs sites behind Cloudflare

- where: an Anthropic or Langfuse page that renders a challenge card instead of
  the article
- fix: stop, report the URL, ask the user to solve it in the VM over VNC;
  never retry in a loop or fall back to curl for the same page

## 2026-12-04T11:42:58.502Z · run 20261204T114148Z-9d5b13

## 2026-12-04 smoke test — no blockers

- All four entry points rendered full content in the VM Chrome: no Cloudflare,
  captcha, login wall, or empty JS shell. Anthropic pages log 6–9 console
  errors (analytics) but the body renders; not a blocker.
- `/engineering` cards are real links in the initial DOM (no lazy-render delay
  observed), so a short snapshot means a short list, not a loading bug.
- GitHub README rendered rendered-HTML fine; `raw.githubusercontent.com`
  fallback not needed this run.
