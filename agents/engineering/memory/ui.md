# UI map

> Native runtime note (2026-12-20): `browser_find` and `browser_evaluate` are
> unavailable. Use `browser_snapshot` (set `maxBytes`/continue the cursor) and
> `browser_scroll`/`browser_press`; selector/DOM notes below are historical hints.

## Anthropic engineering (`/engineering`)

- one card per post; the title is an `<a>` whose `href` is `/research/<slug>`
- cards ship as `js-stagger-item` with inline `visibility:hidden` in the HTML
  (unverified in the browser) — if a snapshot looks short, wait and re-snapshot
  before concluding the list is short
- the page also carries carousels of `/research/...` links, so do not treat
  every `/research/` link on it as an engineering post

## Langfuse Academy (`/academy`)

- checklist/module index; each module is a card linking to `/academy/<module>`
- module pages are docs-style: heading per section, code blocks, and a
  side/next nav — the URL path plus the section heading is the precise citation

## GitHub awesome list

- rendered README: headings, anchor list, then bullet entries; long page
- search snapshot text for a section name (e.g. "Evals & Observability") or
  scroll to the heading instead of blind scrolling
- for links, read the snapshot output and continuation chunks; `browser_evaluate`
  is not available in native mode

## EleutherAI papers (`/papers/`)

- single long list: title, author line, links (arXiv / PDF / site)
- pattern `a[href*="arxiv.org"]` collects the paper links; pair them with the
  nearest heading/title text rather than parsing the whole page

## 2026-12-04T11:42:55.809Z · run 20261204T114148Z-9d5b13

## Extraction notes (2026-12-04)

- Anthropic index: `a[href*="/research/"]` with non-empty innerText; filter out
  `/research/team/` noise; title is the anchor text
- Anthropic post: `main h1` = title, `main h2` = sections, `main` innerText
  contains a TOC block before the body (first ~80 words are nav, not prose)
- Langfuse module: `main h1`, `main h2/h3`; body ~1k words on `/academy/tracing`
- awesome README container selector: `article.markdown-body` (or `#readme`);
  README cards are `##`/`###` plus plain `<li>`
- EleutherAI: each paper is `a.library-entry` (3 children: title, authors,
  venue); `.library-entry` also matches 3 unlinked entries — use
  `a.library-entry` for links, `.library-entry` for the total. Year headings are
  `section.library-year-group`. Header reads "209 publications / Newest first".
