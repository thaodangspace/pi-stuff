# Flows

Procedures that worked end to end. Entry URL, clicks in order, what to wait for,
where the result appears. No app data.

## Open an app and read its review submissions

- entry: `https://appstoreconnect.apple.com/apps`
- steps: 1) open the app row (URL becomes `/apps/<appId>/distribution/...`)
  2) go to `/apps/<appId>/distribution/reviewsubmissions`
- wait for: the submissions table to render (spinner inside the content pane)
- result appears: table "Date Submitted / Versions / Submitted By / Items /
  Status / Actions"; `Unresolved Issues` in Status is what draws the red badge
  on the apps list
- note: app id must be read off the URL each run, never reused from memory

## Read version/build state

- entry: `https://appstoreconnect.apple.com/apps/<appId>/distribution/ios/version/inflight`
- `/distribution/overview` redirects here when the app has a single platform
