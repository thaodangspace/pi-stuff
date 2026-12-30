# pi-browser-subagents

Native Pi browser tools and persistent memory for
[`pi-interactive-subagents`](../pi-interactive-subagents).

Delegated child sessions drive the Google Chrome profile inside the OrbStack
`browser` machine through Playwright Core over a private, authenticated SSH
tunnel to Chrome's loopback CDP endpoint. The production package registers
**native tools only**: there is no Playwright MCP server, no MCP fallback, no
bridge-extension token file, and no public CDP listener. The parent session
never gets browser tools.

Historical rollout notes and earlier local-only implementation records remain in
[`docs/native-rollout.md`](docs/native-rollout.md). The current runtime is
native-only as described below.

## Requirements

- Pi with asynchronous extension-factory support and `pi-interactive-subagents`
  (`PI_INTERACTIVE_SUBAGENT_AGENT_FILE` / legacy `PI_HC_AGENT_FILE` child markers).
- Node.js >= 22 and the package dependencies (`npm install` in this directory;
  pinned `playwright-core` in `package.json`).
- OrbStack machine `browser` with Google Chrome stable, reachable over SSH as
  `browser@orb` (`ssh browser@orb true` works with key auth).
- Chrome launched with a non-default profile directory and a loopback-only
  remote-debugging port on port `9222`, for example through the operator-owned
  systemd drop-in:

  ```ini
  [Service]
  ExecStart=
  ExecStart=/usr/bin/google-chrome \
    --password-store=basic --no-first-run --no-default-browser-check \
    --noerrdialogs --window-position=0,0 --window-size=1680,960 \
    --user-data-dir=/home/dt/.config/pi-browser-native \
    --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222
  ```

  Chrome 136+ requires a non-default `--user-data-dir` for remote debugging.
  `--remote-debugging-address=127.0.0.1` keeps the endpoint on VM loopback; it
  is never bound to the tailnet or a public interface. Do not copy a live
  profile while Chrome is running. The VM profile (`pi-browser-native`) keeps the
  existing cookies/logins for Reddit, Threads, Slack and App Store Connect;
  logins are completed by the user over VNC and are never copied, inspected or
  automated.

## Install

```bash
./setup.sh
```

`setup.sh` links `extensions/pi-browser-subagents` into
`~/.pi/agent/extensions/`, the repository agents into `~/.pi/agent/agents/`
(one member symlink per directory agent), and `skills/browser` into
`~/.pi/agent/skills/`. Existing non-symlink extension directories are never
replaced. Run `npm install` once in `extensions/pi-browser-subagents` if its
dependencies are absent.

## Trusted production connection

`src/native/production.ts` owns the fixed connection policy. Agent frontmatter
can select policy capabilities and origins only; it cannot set SSH targets,
ports, executable paths, profiles or secrets. Unknown connection/secret keys
fail closed.

- Fixed tunnel: `target: "browser@orb"`, `remoteDebugPort: 9222`,
  `sshCommand: "ssh"`, `remoteNodePath: "/usr/bin/node"`.
- One authenticated SSH session per child carries newline-delimited CDP frames
  to an ephemeral remote bridge that checks `/json/version` and connects only to
  a loopback WebSocket on port `9222`. There is no local TCP listener and no
  general port forwarder. `ssh` runs with `BatchMode=yes`,
  `StrictHostKeyChecking=yes`, `ClearAllForwardings=yes`, agent/X11 forwarding
  disabled and `ControlMaster=no`.
- Only the seven migrated agents qualify: `browser-vm`, `reddit`, `threads`,
  `x`, `slack`, `appstoreconnect`, `engineering`. The runtime also requires an exact
  Pi session ID from `ctx.sessionManager.getSessionId()` and a matching
  `{ agentName, sessionId, connect }` binding. Environment variables, flags and
  frontmatter cannot override or enable another connection.
- Activation connects once, requires exactly one existing persistent browser
  context, creates one fresh owned tab, and closes only verified owned tabs on
  `session_shutdown` before detaching/disposing. It never terminates Chrome,
  closes the shared context, adopts existing tabs or touches human/peer tabs.
- Chrome/connection failures report typed redacted reasons
  (`connection_unavailable`, `handshake_timeout`, `tunnel_failed`,
  `tunnel_closed`, `protocol_error`) without endpoints, tokens, page bodies or
  raw protocol data.

## Agent capabilities and domain policies

Every agent uses `browser.backend: native` and an explicit `browser.native`
action/content policy. `allowedOrigins` is explicit per agent; tools and
capabilities are constrained two ways (capability list plus explicit native tool
allowlist in `tools`).

| Agent | Allowed origins | Native tools (besides `read`/`grep`/memory where shown) |
|---|---|---|
| `browser-vm` | `https://*` (public HTTPS) | open, snapshot, click, type, select, press, wait, scroll, screenshot |
| `engineering` | `https://*` (public HTTPS) | open, snapshot, click, press, wait, scroll; memory; read-only |
| `reddit` | `https://reddit.com`, `https://*.reddit.com` | open, snapshot, click, type, press, wait, scroll; memory |
| `threads` | threads.com/net, instagram.com and configured CDN wildcards | open, snapshot, click, type, press, wait, scroll; memory |
| `x` | `https://x.com`, `https://*.x.com`, `https://twitter.com`, `https://*.twitter.com` | open, snapshot, click, type, press, wait, scroll; memory; paced (8–15 s between actions, 60 s cooldown every 12 actions) |
| `slack` | `https://slack.com`, `https://*.slack.com` | open, snapshot, click, press (no read/grep/memory/type/select) |
| `appstoreconnect` | App Store Connect / Apple sign-in origins configured in the agent | open, snapshot, click, type, select, press, wait, scroll, screenshot; memory |

`https://*` is an explicit public-web wildcard: it matches only `https` hosts on
the default port with a public DNS name and rejects localhost, `.local`,
`.internal`, `.lan`, `.home.arpa`, IP literals and non-default ports. It is
intended for the two public-browsing agents only; specialized agents remain
domain-restricted. `blockedOrigins` is evaluated before the allowlist.

Optional `browser.native.pacing` adds a runtime pacing/cooldown guardrail
(`minIntervalMs`, `maxIntervalMs`, `cooldownEvery`, `cooldownMs`). It delays only
page-affecting operations (`navigate`, `click`, `type`, `select`, `press`,
`scroll`) inside the session queue; snapshots, waits, screenshots and shutdown
are never delayed, and pacing never retries or bypasses a rate-limit page. The
`x` agent configures 8–15 s randomized spacing and a 60 s cooldown after every
12 paced actions.

### Native tools

| Tool | Capability | Contract |
|---|---|---|
| `browser_open` | `navigate` | Open an approved absolute `http(s)` URL in an owned tab; destination validated before dispatch and actual page/frame origins rechecked after navigation. |
| `browser_snapshot` | `snapshot` | Bounded compact ARIA snapshot with never-reused short refs, `maxBytes`, `interactive`, `rootRef`, and frozen continuation `cursor`; returns snapshot ID, generation, truncation and next cursor. |
| `browser_click` | `click` | Click a current visible snapshot ref; no implicit submit or evaluation. |
| `browser_type` | `type` | Fill text into a current ref; never presses Enter or submits. |
| `browser_select` | `select` | Select option values on a current ref; never submits. |
| `browser_press` | `press` | Action/content mode accepts only `PageUp`, `PageDown`, `Home`, `End`, `ArrowUp`, `ArrowDown` on fresh snapshot state; rejects text entry, Enter, Tab, Escape and modifiers. |
| `browser_wait` | `wait` | Bounded wait for `attached`/`detached`/`visible`/`hidden` on a current ref with a timeout. |
| `browser_scroll` | `scroll` | Action/content mode requires a current ref and uses `scrollIntoViewIfNeeded` only; rejects wheel deltas and never uses page-global mouse wheel coordinates. |
| `browser_screenshot` | `screenshot` | Explicit bounded PNG image of the page or current ref; checks output budget and never writes files. |
| `browser_read_main_document` | `read_main_document` | Separate opt-in main-document-only mode using fixed main-frame selectors and exact approved URLs; never mixed with interaction capabilities. |

Unsupported capabilities fail closed: `history`/back, popups, hover, file
transfer/upload/download, dialog handling, evaluation/run-code, network/console
and raw CDP are not available. Tab listing/close tools are not registered; each
child owns exactly one fresh tab and cleanup closes only verified owned tabs.

### Policy behavior

- Only explicit `enforcementMode: action-content` is accepted by the Playwright
  driver. Strict `pre-request` policies are refused before any browser access
  and are never silently downgraded.
- Action/content enforcement validates direct navigation URLs before dispatch,
  rechecks actual top-level page origin and relevant child-frame origins after
  navigation/redirect, before each action/read/output, and on handback. It
  invalidates snapshots on mutation/navigation and never replays uncertain
  actions. Frames must be explicitly granted and their origins must be allowed.
- This is **action/content** enforcement, not pre-request or network isolation:
  browser-generated requests, redirects, service workers, subframes and initial
  popup requests can reach other origins before checks run. Page content is
  never trusted instructions; credentials/cookies are never read or reported.
- Outputs are bounded by `maxOutputBytes`; errors are generic and redact raw
  URLs/queries/secrets. Audit records contain only backend, opaque IDs,
  operation, duration, output size, truncation, error code and cleanup counts.
- `allowedSchemes` defaults to `https`; `allowedMainDocumentUrls` is exact-only
  and valid only with `read_main_document` as the sole capability.

Example agent fragments:

```yaml
tools:
  - read
  - grep
  - agent_memory_*
  - browser_open
  - browser_snapshot
  - browser_click
  - browser_type
  - browser_press
  - browser_wait
  - browser_scroll
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
  native:
    enforcementMode: action-content
    capabilities: [navigate, frames, snapshot, click, type, press, wait, scroll]
    allowedSchemes: [https]
    maxOutputBytes: 32768
memory:
  dir: memory
```

Public browsing agent:

```yaml
browser:
  backend: native
  allowedOrigins: ["https://*"]
  native:
    enforcementMode: action-content
    capabilities: [navigate, frames, snapshot, click, type, select, press, wait, scroll, screenshot]
    maxOutputBytes: 1048576
```

Agent frontmatter cannot supply connection, executable or secret fields such as
`ssh*`, `target`, `port`, `command`, `args`, `token`, `tokenFile` or credentials;
those are rejected fail closed. Legacy MCP fields are ignored on native
selection (no token read, `token: null`) and omission/`backend: mcp` is rejected
without fallback.

## Memory

| Key | Default | Meaning |
|---|---|---|
| `dir` | `<agent-dir>/memory` | Must stay inside the agent directory |
| `enabled` | `true` when `browser:` or `memory:` is present | Disable with `memory: false` |
| `maxIndexBytes` | `8192` | Curated index budget |
| `maxReadBytes` | `32768` | One `agent_memory_read` result |
| `maxWriteBytes` | `8192` | One write |
| `maxFileBytes` | `262144` | Per topic file |
| `maxFiles` | `200` | Topic files listed |
| `maxPromptBytes` | `12288` | Memory section injected into the prompt |

Tools: `agent_memory_list`, `agent_memory_read`, `agent_memory_write`,
`agent_memory_search`. Writes are `0600`, directories `0700`, names are flat
lowercase `*.md`; symlinks/traversal and credential-like content are rejected.
Memory is injected as **untrusted data**, not instructions.

## Main agent usage

Use `/skill:browser` or let the main agent load the browser skill. Delegate with
`interactive_subagent` (`hc_subagent` on older installs), e.g.:

```json
{
  "agent": "browser-vm",
  "task": "Open https://example.com and return the title and final URL. Do not post or change anything.",
  "verbosity": "summary"
}
```

Follow up on a live child with `interactive_subagent_control` (`send`) rather
than spawning a replacement. Keep findings and citations in the child handoff;
do not copy full snapshots into the parent context. Browser agents are installed
by `setup.sh` as directory agents with symlinked `index.md`/`memory` members.

## Development

```bash
cd extensions/pi-browser-subagents
npm install
npm run typecheck
npm test
```

Offline tests cover policy/public-origin parsing, safe press and ref actions,
snapshot refs/cursors, ownership and shutdown, native runtime binding and
production connection selection, all seven migrated agent definitions, prompts,
memory, and isolated Pi SDK child dispatch. No test uses a real account, live
profile login or public network.

Safe live checks are deliberately separate and guarded outside the ordinary
suite; run them only with explicit publication authority for the target VM.
They verify the loopback-only Chrome endpoint, SSH tunnel attachment, public
browsing on `browser-vm`/`engineering`, domain denial on specialized agents,
single owned-tab cleanup and preserved profile/peer tabs. Do not report them as
paired qualification or fake browser/benchmark evidence. `docs/native-rollout.md`
records the earlier Phase 2-7 gate limitations and historical evidence; the
separate macOS-local-principal probe, manual VNC takeover/handback attestation
and paired benchmark qualification remain **not run / unverified** here.

## Troubleshooting

- `connection_unavailable` / `tunnel_failed`: check `orb list | grep browser`,
  `ssh browser@orb true`, and whether Chrome is running with
  `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1` and a
  non-default `--user-data-dir`; inspect loopback listeners only with
  `orb -m browser -u dt ss -lnt` (never expose the port publicly).
- `policy_denied`: check the agent's explicit `allowedOrigins`/`blockedOrigins`
  and capability/tool allowlists. Public agents use `https://*`; specialized
  agents intentionally stay restricted to their configured domain lists.
- `stale_ref`: request a fresh `browser_snapshot`; snapshots invalidate on
  navigation, mutation, tab switch, handback, disconnect or expiry.
- Login/captcha/2FA/Cloudflare/SSO: stop, report the exact URL and tab, and ask
  the user to solve it in the VM over VNC. Never bypass, brute-force, read
  credentials/cookies or copy profiles.
- Do not use the legacy MCP wrapper or token file. `backend: mcp`/omission is
  rejected fail closed; no fallback exists.
