# Blockers

## x.com pages render "Something went wrong" (client-side asset blocking)

- where: every x.com page (status, search, home) in Chrome profile "Profile 22"
- seen: 2026-12-04 · run 20261204T054142Z-29e316
- symptom: page shows "Something went wrong, but don't fret — let's give it
  another shot."; all `abs.twimg.com` assets fail with
  `net::ERR_BLOCKED_BY_CLIENT.Inspector` (vendor.js, main.js, i18n, fonts)
- diagnosis: client-side request blocking (DevTools "block request URL" rule or
  a privacy/blocker extension), not server rate limiting; "Try again" and URL
  reloads reproduce it
- not available here: `newCDPSession`/`Target.attachToBrowserTarget` and
  `browser_tabs new` with `isolatedContext` are both "Not allowed";
  `cdn.syndication.twimg.com` fetches from the page fail the same way
- workaround: none from the agent — ask the user to disable the blocking
  extension or remove the DevTools request-block rule for this profile, then
  re-run
