# Flows

> Native runtime note (2026-12-20): use `browser_snapshot` continuations/
> `browser_scroll` instead of `browser_find`/`browser_evaluate`; DOM/evaluate
> references below are historical selector hints only.

## Entry points (verified 2026-12-04, HTTP 200)

- `https://www.anthropic.com/engineering` — post index (card per post)
- `https://langfuse.com/academy` — curriculum index
- `https://github.com/walkinglabs/awesome-harness-engineering` — README list
- `https://eleuther.ai/papers/` — paper list

## Anthropic engineering

- article: `https://www.anthropic.com/engineering/<slug>` → **301** →
  `https://www.anthropic.com/research/<slug>`; cite the `/research/` URL
- the index page's cards link straight to `/research/<slug>`, so the redirect
  only shows up when a slug is handed to you in `/engineering/` form
- slugs are the title slugified (`building-effective-agents`,
  `effective-harnesses-for-long-running-agents`,
  `harness-design-long-running-apps`,
  `effective-context-engineering-for-ai-agents`) — never guess a slug, take it
  from the index or a link

## Langfuse Academy

- `https://langfuse.com/academy` links modules as absolute paths; confirmed
  present: `/academy/ai-engineering-loop`, `/academy/tracing`,
  `/academy/evaluate`, `/academy/datasets`, `/academy/experiments`,
  `/academy/monitoring`, `/academy/examples`, `/academy/library`,
  `/academy/japan`, `/academy/examples`
- module pages are long docs pages; use snapshot continuations/scroll and search the snapshot text for the heading

## awesome-harness-engineering

- README raw fallback:
  `https://raw.githubusercontent.com/walkinglabs/awesome-harness-engineering/main/README.md`
  (52 KB on 2026-12-04)
- README sections are `##` headings with an anchor-based contents list; entry
  format is `- [title](url) - one-line curator take`
- a commented-out `FIXME: 403 Forbidden` line already exists in the README:
  dead links are normal, report the URL and status

## EleutherAI papers

- `https://eleuther.ai/papers/` links papers mostly to `https://arxiv.org/abs/…`
- abstract page is enough for "what is this"; PDF/HTML only for a specific
  method or number

## 2026-12-04T11:42:55.809Z · run 20261204T114148Z-9d5b13

## Verified in-browser 2026-12-04 (all four entry points render, no redirects)

- `/engineering` index: 24 post cards + 5 `/research/team/<name>` links; cards
  carry `href="/research/<slug>"` directly
- post page emits `Published <Mon DD, YYYY>` near the top; section headings are
  `main h2` (skip the TOC list at the top of `main`)
- `/academy`: 9 modules (plus a self `/academy` link and `/academy/japan`) —
  ai-engineering-loop, tracing, monitoring, datasets, experiments, evaluate,
  examples, library
- EleutherAI `/papers/`: 209 `.library-entry` nodes across 8 year groups
  (2019–2026); 178 link out, dominant host `arxiv.org/abs/*`, then
  openreview.net (9), aclanthology (5), neurips (2), pubmed (2); ~3 entries
  have no outbound link, so the anchor count is lower than the entry count
- awesome README: 11 `##` sections, 22 `###` subsections, 218 `li`, 189
  external links
