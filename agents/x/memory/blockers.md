# Blockers

## about:blank iframe blocked snapshot (fixed 2026-12-20)

- where: every x.com page in the VM profile
- symptom: `browser_open` worked (URL `https://x.com/home`) but every
  `browser_snapshot` / `browser_screenshot` failed with
  `policy_denied: URL scheme is not permitted by policy`
- diagnosis: x.com injects a hidden `<iframe style="display: none;">` with no
  `src`; the frame resolves to `about:blank`, and the action/content policy
  rejected every frame URL that was not http(s)
- fix: `evaluateRequest` (subframe kind) allows `about:blank` and `about:srcdoc`
  frames when the `frames` capability is granted; they inherit the parent
  origin. Top-level navigation to those URLs stays denied.

## Login wall / captcha

- The VM profile is logged in as of 2026-12-20. If a login wall or captcha
  appears, stop and hand off the exact URL to the user for VNC; do not retry.
