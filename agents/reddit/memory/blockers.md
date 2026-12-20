# Blockers

> Native runtime note (2026-12-20): the extension/MCP failure below is
> historical; native browser runtime failures are connection, origin, policy,
> stale-ref, or login/challenge handoffs.

## Historical: "Playwright Extension not found"

- where: every `browser_*` call, before any navigation (also `browser_close` and
  `browser_tabs`, so there is no tab-level fallback)
- seen: 2026-12-04 · run 20261204T052436Z (profile "Default")
- cause: the Chrome profile the agent points at does not have the Playwright
  extension installed
- fix: use the profile that has it (this agent is pinned to "Profile 22"), or
  install the extension into the target profile and restart the run
