# Blockers

Crashes, timeouts, permission walls, and Apple-side bugs that stop automation,
plus the workaround or the decision to hand it back to the user. No page data.

## Account menu click times out at narrow viewport

- where: any ASC page, top-right account menu
- seen: 2026-12-04 · run 20261204T055110Z-187bb9
- symptom: element reports 0x0 size at ~1060 px width, click times out
- workaround: resize to 1440x900 before clicking, read via shadowRoot traversal

## Apple sign-in / 2FA prompt

- where: `idmsa.apple.com` or `appleid.apple.com` interstitial
- workaround: do not type passwords or codes; stop, report which prompt is shown,
  and let the user finish it in the tab
