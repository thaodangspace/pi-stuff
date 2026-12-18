# pi-browser-subagents

Browser and persistent-memory capability for [`pi-interactive-subagents`](../pi-interactive-subagents).

A delegated pi child can drive the user's **real Chrome profile** through the
[Playwright MCP browser extension](https://playwright.dev/mcp/configuration/browser-extension),
and keep reusable notes under its own agent directory:

```text
~/.pi/agent/agents/reddit/
  index.md                 # agent definition + browser/memory config
  memory/
    index.md               # curated, always loaded
    accounts.md            # topic file, read on demand
```

This is a user agent, so the main session can use it from any project without
project trust or the project-agent confirmation prompt.

The parent session does not get Playwright tools and never sees the Chrome
token. It delegates to the browser agent through `interactive_subagent` (`hc_subagent` on older installs).

The pi-stuff `browser` skill (`skills/browser/SKILL.md`) is the routing layer:
it tells the main agent when to use a browser agent instead of `curl`, webfetch,
or web search, and how to brief and follow up with the child.

## Requirements

- pi with MCP support (`pi.registerMcpServer`); tested with pi 1.8.
- `pi-interactive-subagents` with directory-agent support and the
  `PI_INTERACTIVE_SUBAGENT_AGENT_FILE` / `PI_INTERACTIVE_SUBAGENT_RUN_DIR` child markers.
  The older `PI_HC_*` child markers are also accepted.
- Chrome or Edge running with the Playwright extension installed.
- The token from that profile's extension UI, stored in a `0600` file.
- Node.js >= 22 and `npx` (or a pinned global `playwright-mcp` binary).

## Install

The package lives in `extensions/pi-browser-subagents` and is picked up by
`setup.sh` like every other local extension. The same script installs the
repository's example browser agent from `agents/reddit/` to
`~/.pi/agent/agents/reddit/`:

```bash
./setup.sh
```

Re-running setup replaces `index.md` but never overwrites an existing
`memory/` directory, so accumulated notes survive upgrades.

It is also safe to link it globally by hand:

```bash
ln -sfn "$PWD/extensions/pi-browser-subagents" \
  ~/.pi/agent/extensions/pi-browser-subagents
```

The extension loads in every pi process but only activates in a
`pi-interactive-subagents` child (`PI_INTERACTIVE_SUBAGENT=1`) whose agent definition opts in with
`browser:` or `memory:`.

## Token setup

1. Open Chrome, click the Playwright extension icon, and copy
   `PLAYWRIGHT_MCP_EXTENSION_TOKEN` for the profile you want.
2. Store it in a private file:

```bash
mkdir -p ~/.pi/agent/secrets
umask 077
printf '%s\n' '<token-from-extension>' > ~/.pi/agent/secrets/playwright-default.token
chmod 600 ~/.pi/agent/secrets/playwright-default.token
```

The extension refuses group/world-readable token files and gives the agent a
`blocked` handoff instead of silently starting without a browser.

With a token, the client connects automatically and starts with a **new blank
tab**. It shares the profile's cookies and logins; it does not take over the
tabs you already have open. Drag a tab into the agent's tab group if you want it
to work on that existing tab. Each client gets its own tab group, so parallel
browser agents do not share tabs.

## Running the MCP server somewhere else

`browser.command` and `browser.args` replace the default `npx -y
@playwright/mcp@latest`, so the server can live in another machine and still be
spoken to over stdio — extension mode's relay must sit next to the browser,
because it hands the extension a `localhost` URL:

```yaml
browser:
  tokenFile: ~/.pi/agent/secrets/playwright-browser.token
  command: /Users/dt/.local/bin/pw-mcp-browser   # exec env ORBENV=… orb -m browser -u dt /usr/local/bin/pw-mcp "$@"
  args: []                                      # the wrapper already names the pinned package
  profileDirName: "Default"
```

`args: []` is required in that layout: the default `["-y",
"@playwright/mcp@latest"]` are `npx` flags, not `cli.js` flags. Everything else
(`--extension`, `--session-color`, `--allowed-origins`, `--output-dir`, …) is
appended to `args` exactly as before. The Playwright Extension token still
travels in the MCP server's environment; the wrapper forwards it across the
`orb`/`ssh` boundary (`ORBENV=PLAYWRIGHT_MCP_EXTENSION_TOKEN`).

## Agent definition

The repository example is [`agents/reddit`](../../agents/reddit); `setup.sh`
links it into the user agent directory. To install it by hand:

```bash
mkdir -p ~/.pi/agent/agents/reddit
ln -s "$PWD/agents/reddit/index.md" ~/.pi/agent/agents/reddit/index.md
ln -s "$PWD/agents/reddit/memory"   ~/.pi/agent/agents/reddit/memory
```

`index.md` and `memory/` are linked instead of copied so the definitions and
accumulated notes stay in the repository; the agent directory itself must stay
a real directory for pi to discover it.

Adjust the profile and origins in `~/.pi/agent/agents/reddit/index.md`, and keep
the memory directory next to `index.md`.

```markdown
---
name: reddit
description: Research Reddit through the user's real Chrome profile.
tools:
  - read
  - grep
  - agent_memory_*
  - mcp__browser__browser_navigate
  - mcp__browser__browser_snapshot
  - mcp__browser__browser_click
  - mcp__browser__browser_type
access: read-only

browser:
  tokenFile: ~/.pi/agent/secrets/playwright-default.token
  profileDirName: "Default"
  sessionColor: orange
  background: true
  resumeSession: false
  allowedOrigins:
    - "https://*.reddit.com"
  outputSubdir: browser

memory:
  dir: memory
---

You are the Reddit research agent...
```

`access: read-only` is about repository write tools, not the browser. The agent
can still click, type, and submit through its `mcp__browser__*` tools. It also
keeps the scheduler free to run several browser agents in parallel. Memory
writes are separate and locked.

### List browser tools, do not glob them

`mcp__browser__*` declares all 25 Playwright MCP tools to the model, which is
~4.7k tokens of schema in **every** browser child — three times the agent's own
instructions. pi filters MCP tools as soon as one `tools:` entry starts with
`mcp__`, so naming the handful a task needs is free context:

```yaml
  - mcp__browser__browser_navigate
  - mcp__browser__browser_navigate_back
  - mcp__browser__browser_snapshot
  - mcp__browser__browser_find
  - mcp__browser__browser_click
  - mcp__browser__browser_type
  - mcp__browser__browser_press_key
  - mcp__browser__browser_hover
  - mcp__browser__browser_wait_for
  - mcp__browser__browser_evaluate
  - mcp__browser__browser_tabs
  - mcp__browser__browser_close
```

That list costs ~1.9k tokens instead of 4.7k. Add `browser_select_option`,
`browser_fill_form`, `browser_file_upload`, `browser_handle_dialog` and
`browser_take_screenshot` only for agents that fill real forms or hand a page
back to a human (`agents/appstoreconnect`, `agents/browser-vm`).
`browser_network_requests`, `browser_console_messages`, `browser_drag`,
`browser_drop`, `browser_emulate_media`, `browser_resize` and
`browser_run_code_unsafe` are dead weight for research agents. Measure the
result with the [init-context bench](#bench-init-context).

## Browser options

| Key | Default | Meaning |
|---|---|---|
| `backend` | `mcp` | `mcp` or `native`; omission means `mcp`. Invalid values are rejected and never fall back. Native selection is currently blocked locally before registration/connection and does not read tokens or enable legacy MCP cleanup |
| `tokenFile` | required for `mcp` | `0600` file containing `PLAYWRIGHT_MCP_EXTENSION_TOKEN`; ignored for native selection (no token read) |
| `profileDirName` | extension default | Chrome profile directory, e.g. `"Profile 1"` |
| `sessionName` | `pi-ia-<agent>-<child>` | Playwright extension tab-group name |
| `sessionColor` | extension choice | `blue`, `red`, `yellow`, `green`, `pink`, `purple`, `cyan`, `orange` |
| `background` | `true` | Keep Chrome behind the terminal |
| `resumeSession` | `false` | Reuse a free tab group with the same stable name (the flag exists in newer `@playwright/mcp` only; 0.0.86 rejects it) |
| `allowedOrigins` | none | Semicolon-separated origin guardrail passed to Playwright MCP |
| `blockedOrigins` | none | Origins to block before the allowlist is evaluated |
| `outputSubdir` | `browser` | Screenshot/PDF output under the run directory |
| `closeOnSettle` | `true` | Close the Chrome tabs opened by the run when the turn settles (needs `PI_INTERACTIVE_SUBAGENT_RUN_DIR`) |
| `serverName` | `browser` | MCP server name; tools are `mcp__<name>__*`. Change it if `browser` collides |
| `command` | `npx` | MCP server executable; pin a global binary if you prefer |
| `args` | `["-y", "@playwright/mcp@latest"]` | Base MCP server arguments |
| `timeoutSeconds` | `120` | Per-request MCP timeout |

Changing `serverName` changes the tool prefix: with `serverName: foo`, the agent
needs `mcp__foo__*` in its `tools` list. The default `browser` avoids the common
`playwright` server name that users often already have in `mcp.json`.

The extension always adds `--extension` and the token env. The token is never
placed in argv, run metadata, the system prompt, or tool results.

## Native action/content Playwright driver (Phase 3 remediation, local only)

The approved FR5 revision adds an explicit trusted `action-content` enforcement
mode distinct from the strict default. Strict `pre-request` policies are
unchanged and still refused by the per-page Playwright driver before any
browser/context/page/detach access; `action-content` must be opted into
explicitly in the trusted policy and never silently downgrades a strict policy.
`src/native/playwright-driver.ts` provides a concrete `PlaywrightSessionDriver`
(behind `openPlaywrightDriverSession`) for verified owned pages and bounded
public Playwright operations: direct navigation (`page.goto`, 15 s
timeout/abort), read-only snapshots, individually granted current-ref
`browser_click` (`locator.click`), `browser_type` (`locator.fill`, never presses
Enter or submits), `browser_select` (`locator.selectOption`, never submits),
bounded `browser_wait` (`locator.waitFor` with a declared state and bounded
timeout, no arbitrary script), bounded ref-targeted `browser_scroll`
(`locator.scrollIntoViewIfNeeded` only; never page-global `mouse.wheel`
coordinates that could target an unknown frame) and explicit bounded
`browser_screenshot` (public page/locator PNG screenshot, no path). The
action/content capability allowlist is exactly `navigate`, `frames`, `snapshot`,
`click`, `type`, `select`, `wait`, `scroll`, `screenshot`; history, popups,
keyboard `press` (Playwright locator press focuses the target and global
keyboard can reach a composer or submit; no non-focusing safe public key
dispatch is available), tabs, close, evaluation, upload/download/file transfer,
dialog/hover and unknown capabilities remain excluded and fail closed. No
capability is granted by default: the policy must list each capability
individually, and actions/waits/scrolls require a current snapshot ref from a
session that also granted `snapshot`.

Action/content requires the trusted driver guarantees
`directNavigationPreDispatch`, `postNavigationOriginRevalidation`,
`frameOriginRevalidation`, `contentReadOriginRevalidation`,
`outputOriginRevalidation`, `refActionPreDispatch`, `refActionPostDispatch`,
`rejectsHistoryDestinations`, `rejectsPopupAdoption` and
`rejectsUnsupportedActions`; every pre-request flag remains honestly `false`.
Before a ref action, wait or ref-targeted scroll dispatches, the engine
re-verifies the current owned tab/page identity, the public `getByRef` target
resolves uniquely (`count() === 1`, else `stale_ref`), the snapshot-bound
page/frame URL fingerprint still matches, and actual page plus relevant
child-frame origins are allowed. The checks repeat immediately before dispatch
and after dispatch/read/output; mutation/navigation invalidates refs, wait/scroll
timeouts or disconnects never replay, and a paused session denies both.
A denied origin/frame/page race returns a generic error with no content/secret
leakage; post-action navigation to an allowed origin invalidates snapshots and
bumps generation, while post-action denied/unverifiable changes invalidate and
mark the tab `uncertain` without replay. Mutations invalidate snapshots before
dispatch; screenshots revalidate before capture and before returning an image,
and both raw PNG bytes and encoded base64 UTF-8 length must fit
`policy.maxOutputBytes` (over-budget returns `policy_denied`, no image).
Paused, disconnected, lost-identity and uncertain states fail closed; ownership,
disconnect/detach lifecycle and peer isolation stay unchanged. The driver keeps
no shared-context hooks, raw CDP, evaluation, guessed locators, popup adoption,
transfers, `browser.close()` or `context.close()`.

**This is action/content enforcement, not network isolation.** Explicit
navigation URLs are validated before dispatch, and actual page plus relevant
child-frame origins are rechecked after navigation/redirect, before action/
content reads, before screenshot/action output, and on handback; however
browser-generated requests (redirects, service workers, subframes and popup
initial requests) can reach other origins before checks run. Popup initial
requests are handled as potentially already sent and are never adopted or
closed. DOM mutations and history entries that keep the same page/frame URL are
not observable without excluded hooks/evaluation; ref resolution still requires
a unique `getByRef` match and never guesses a replacement.

Local synthetic tests live in `test/{playwright-driver,policy,session,snapshot,tools}.test.ts`
(fake browser/context/page/locator objects only; no real browser, VM, network,
profile or token). **Live status is unverified**: all Phase 2-7 live gates
remain blocked, separate macOS principal and VNC takeover/handback remain NOT
RUN / UNVERIFIED, all agents remain unqualified (0/6), and no activation,
registration, config/agent edit, deployment or push was made.
`npm run test:vm -- --child` still refuses with exit `2` when prerequisites are
absent. See [`docs/native-rollout.md`](docs/native-rollout.md) for exact API
fields, limits, test commands and results.

## Native backend selection and rollback (Phases 5 and 7 local only)

`browser.backend` is validated before any token read, MCP registration or
browser connection. Omission resolves to `mcp`; explicit `mcp` behaves exactly
as before. Any other value is rejected with a redacted blocked prompt and no
fallback to MCP. Selecting `backend: native` does not require a token file,
Playwright extension bridge or MCP server, and does not register native tools,
connect to the VM, install legacy control-file tabs-close hooks, or read the
token. The native runtime remains **blocked** in this local-only phase: there
is no environment variable, config value, flag or permission that activates
registration or connection. `session_shutdown` cleanup remains isolated to the
MCP backend; memory-only, parent, invalid-backend and blocked native children
never install legacy control-file hooks.

Local synthetic lifecycle tests live in `test/{index,config,prompt}.test.ts` and
use isolated fake pi/agent/session dependencies; they are not live browser
evidence. The fail-closed Phase 5 gate is:

```bash
env -i PATH="$PATH" HOME="$HOME" npm run test:vm -- --child
```

It exits `2` with `status=blocked`, lists missing operator prerequisites when
absent, and keeps all live child evidence `pending`; it never accesses the VM,
SSH, browser, MCP bridge or token. Live qualification gates (Phases 2-4 plus
parent/memory/MCP exclusivity and child shutdown) remain unpassed; separate
macOS-principal and manual VNC takeover/handback remain NOT RUN / UNVERIFIED.
See [`docs/native-rollout.md`](docs/native-rollout.md) for the redacted Phase 5
record.

### Native child extension integration (isolated tests only; runtime still blocked)

`src/native/child.ts` provides the reusable typed native child integration
(reusing the existing `createNativeChildLifecycle` from `index.ts`). It is
**not imported by `index.ts`** and does not activate production registration;
ordinary native runtime remains blocked before MCP/token/connection and no
override/fallback exists. The module uses only Pi public extension APIs and
existing session/driver primitives, with no MCP server, token, bridge, launch,
shared-context hook or implicit permissions.

- `validateNativeChildPolicy(input)` accepts only an explicit
  `action-content` policy supported by `preflightPlaywrightDriver`; strict
  `pre-request`/omitted enforcement and unsupported/unknown capabilities fail
  closed before connection/session access.
- `NATIVE_CHILD_TOOL_CAPABILITIES` maps each permitted tool to one explicit
  capability: `browser_open -> navigate`, `browser_snapshot -> snapshot`,
  `browser_click -> click`, `browser_type -> type`, `browser_select -> select`,
  `browser_wait -> wait`, `browser_scroll -> scroll`,
  `browser_screenshot -> screenshot`. Back/press/tabs/close and
  unknown/unsupported operations are never registered implicitly; keyboard
  `browser_press` remains excluded in action/content mode rather than granted
  for parity.
  `permittedNativeChildToolNames`, `createPermittedNativeChildToolDefinitions`
  and `registerNativeChildTools` expose/register only that subset; tool
  execution has a safe redacted catch-all for unexpected throws.
- `createNativeChildSessionHandle(resources, options)` wraps activated
  resources with idempotent bounded shutdown: verified owned cleanup at most
  once, then detach and dispose; paused sessions preserve owned tabs (no close)
  and still detach/dispose; repeated/concurrent shutdown never replays; errors
  and unsafe reasons are redacted into a `NativeChildShutdownReport`.
  Defaults: `shutdownTimeoutMs: 10000`, `detachTimeoutMs: 5000`.
- `createNativeChildResourceDependencies({ policy, open, ... })` adapts the
  existing `NativeChildDependencies`/lifecycle; policy validation precedes
  `open`, and activation failures are redacted blocked results.
- `openPlaywrightNativeChildResources(policy, { connect, ... })` connects only
  via the caller's already-guarded callback, requires one existing persistent
  context, and opens the existing action/content driver + `NativeSessionEngine`
  session with one fresh owned tab; failed activation performs bounded partial
  cleanup (close/detach/dispose) without fallback.
- `createNativeChildExtension({ agent, policy, openResources, ... })` is a Pi
  `ExtensionFactory`: validates policy, activates once on `session_start` via
  `createNativeChildLifecycle`, registers only permitted tools with
  `pi.registerTool`, leaks no raw activation/tool errors, and drains once on
  `session_shutdown`. `createNativeChildPlaywrightExtension(...)` is the
  convenience wiring for the real driver.

Deterministic offline tests live in `test/native-child.test.ts` (including
separate-process isolated Pi SDK sessions with temp cwd/agentDir, in-memory
session/settings/credential managers, local faux provider driving real Pi tool
dispatch, no normal extensions or built-in shell/file tools, and frozen
paused/invalid/failed-init/shutdown cases). A narrow live smoke against the
existing approved VM Chrome was executed with temporary harnesses outside the
repo (`/tmp/pi-browser-native-child-smoke/run.mjs` +
`child-runner.mjs`), passed navigation/snapshot/click via the isolated Pi child
with one owned tab closed/detached and peers intact, and remains **not full
qualification**: action/content not network isolation, no VNC/separate-principal
evidence, all agents unqualified (`0/6`), and `npm run test:vm -- --child`
still exits `2` blocked. See
[`docs/native-rollout.md`](docs/native-rollout.md) for exact API fields, test
counts, rerunnable command and redacted results.

### Native main-document-only read mode (local only, unregistered)

This slice adds an explicit opt-in read-only **main-document-only** mode through
the real Playwright driver, session, tool and isolated Pi child extension path.
It is not a standalone bypass and is not registered by `index.ts`; strict
`pre-request` policies, normal `action-content` policies and the legacy MCP path
are unchanged. Existing agent definitions, setup scripts, production config and
the untracked `agents/slack/index.md` are untouched.

**Policy (trusted input).** Request it with `capabilities: ["read_main_document"]`
plus `enforcementMode: "action-content"` and exact
`allowedMainDocumentUrls: [...]`. `read_main_document` must be the only granted
capability: mixing it with `navigate`, `snapshot`, `click`, `screenshot`, etc.
is rejected as `unsupported_capability`; supplying
`allowedMainDocumentUrls` without the capability, omitting it with the
capability, a non-`action-content` mode, credentials, query strings, fragments,
non-normalized URLs, non-allowed/blocked origins or more than 8 URLs are rejected
as `invalid_configuration`. Each document URL must be an exact normalized
`http(s)` URL (max 2048 chars) already allowed by `allowedOrigins`,
`allowedSchemes` and not `blockedOrigins`. Normalized policies expose
`mainDocumentOnly: true` and `allowedMainDocumentUrls`. No existing policy is
silently downgraded.

**API and defaults.**

- `src/native/main-document.ts`: `MAIN_DOCUMENT_READ_DEFAULTS` (`navigationTimeoutMs: 15000`,
  `locatorTimeoutMs: 3000`, `maxElements: 80`, `maxTextChars: 8192`, `maxLinks: 32`,
  `maxLinkTextChars: 200`, `maxUrlLength: 2048`), fixed selectors
  `MAIN_DOCUMENT_TEXT_SELECTOR` (headings/paragraphs/list items/quotes/captions)
  and `MAIN_DOCUMENT_LINK_SELECTOR` (`a[href]`), plus
  `readMainDocumentFrame`, `canonicalizeMainDocumentLink`,
  `boundMainDocumentExtraction`, `sanitizeMainDocumentText`,
  `serializeMainDocumentPayload` and `MainDocumentReadError`.
- `src/native/policy.ts`: `NATIVE_MAIN_DOCUMENT_CAPABILITIES` (`["read_main_document"]`),
  `evaluateMainDocumentUrl`, new error code `main_document_changed`.
- `src/native/playwright-driver.ts`: `PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES`,
  `PLAYWRIGHT_MAIN_DOCUMENT_DEFAULTS` and `PLAYWRIGHT_MAIN_DOCUMENT_LIMITATION`;
  `PlaywrightSessionDriver` exposes `mainDocumentCapabilities`,
  `verifyMainDocument(page, { allowBlank? })` and
  `readMainDocument(page, { url?, signal? })`.
- `src/native/session.ts`: `NativeSession.readMainDocument({ tabId?, url?, signal? })`
  returning `{ tabId, generation, source, text, links, truncated, bytes }`.
- `src/native/tools.ts`: `MAIN_DOCUMENT_TOOL_NAME = "browser_read_main_document"`
  with params `{ tabId?, url? }` (no selector/ref/cursor/action params). Its
  content is a bounded JSON payload `{ status, scope: "main-document-only",
  source, text, links: [{ text, url }], truncated }` and details report
  `operation`, `tabId`, `generation`, `scope`, `text`, `links`, `bytes`,
  `truncated`; no refs, snapshot IDs or continuation cursors are emitted.
  `createNativeToolDefinitions, registerNativeTools` on a main-document session
  register only this tool; normal sessions keep the existing 12 tools unchanged.
- `src/native/child.ts`: `NATIVE_CHILD_TOOL_CAPABILITIES` maps
  `browser_read_main_document -> read_main_document`; a main-document child policy
  registers only that tool. Incompatible grants fail closed before `open`/connect.

**Security behavior.** Reads use only public `page.mainFrame()` CSS locators with
the two fixed selectors above; full AI snapshots (which include iframe content)
are never used, child frames are never enumerated or read, and no
evaluation/raw CDP/screenshot/click/type/select is invoked. The owned main-frame
identity and exact approved URL are validated before and after navigation and
before/after each locator step, and within the bounded read; main-frame navigation
(including the same URL) invalidates with `main_document_changed`, unknown or
replaced frame identity/closed page fails with `ownership_lost`, denied targets
and origins fail with `policy_denied`, and paused sessions reject reads until
explicit resume revalidates the main URL. Links are checked against scheme,
allowed/blocked origin policy, reject credentials/fragments/unsupported schemes
and relative protocol tricks, and strip sensitive query parameters (`token`,
`secret`, `password`, `auth`, `session`, `key`, `sig`, `code`, `state`, `email`,
etc.). Readable text and link text normalize controls/whitespace, redact URLs
outside policy and sensitive `key=value` assignments, and outputs are bounded by
`policy.maxOutputBytes` (payload JSON guaranteed <= the budget, truncated flag
set when text/links are cut). Raw driver/frame errors and URLs/query strings are
never echoed to tool results or audit records.

**Limitations.** This is action/content enforcement, not pre-request/network
isolation: browser-generated requests and third-party frames may load before
checks (frame content is still never read). Generic extraction is intentionally
limited to the fixed heading/paragraph/list/quote/caption/text-link selectors and
does not expose model-supplied selectors, tables/layout structure, images,
interactions, screenshots, snapshots, other documents with queries/fragments, or
links outside the approved schemes/origins. Live qualification remains blocked.

**Exercising through a Pi child (isolated/local development only).** Use the
existing isolated child extension factory `createNativeChildPlaywrightExtension`
(or `createNativeChildExtension` with a guarded opener) with a trusted policy
such as:

```js
{
  enforcementMode: "action-content",
  capabilities: ["read_main_document"],
  allowedOrigins: ["https://www.reddit.com"],
  allowedMainDocumentUrls: ["https://www.reddit.com/r/programming/"],
  allowedSchemes: ["https"],
  maxOutputBytes: 16384,
}
```

The child then has only `browser_read_main_document`. Call it with
`{"url":"https://www.reddit.com/r/programming/"}` to navigate from the fresh
blank owned tab and read the approved main document, or `{}` to re-read the
current approved main document; all other tools are absent, and other URLs or
invalid arguments are denied. Keep any live VM/Reddit smoke in a temporary
harness outside the repository with explicit target/profile guards (the existing
`/tmp` harnesses remain untouched and no live smoke was run in this slice).

### Native config-to-child runtime binding (local only; production fail-closed)

`src/native/runtime.ts` provides the single shared Pi extension factory used by
the production entry and isolated canaries. Production `index.ts` calls it for
`browser.backend: native` with **no trusted binding**, so native selection stays
fail-closed: no native tools, no MCP server, no legacy control hooks, no
connection, no env/flag bypass. Isolated canaries inject a trusted binding with a
typed connection dependency and exercise the same runtime path without real
accounts. All six agents remain unqualified (0/6); live gates remain
blocked/pending and separate macOS principal/VNC checks remain NOT RUN /
UNVERIFIED.

**Per-agent config.** Explicit native selection requires an explicit
`browser.native` block (only policy fields) plus an explicit non-empty
`allowedOrigins` and explicit native tool names in `tools`. No capability,
tool, or origin is granted implicitly or silently downgraded:

```yaml
tools:
  - read
  - agent_memory_*
  - browser_open          # explicit native tool allowlist
  - browser_snapshot
  - browser_click
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
  blockedOrigins:
    - "https://ads.reddit.com"
  native:
    enforcementMode: action-content   # explicit; pre-request is refused
    capabilities:                     # explicit; each mapped tool must be allowed
      - navigate
      - frames
      - snapshot
      - click
    # optional: allowedSchemes, maxOutputBytes, allowedMainDocumentUrls
```

- Capabilities must be listed in `browser.native.capabilities` AND backed by
  the existing `NATIVE_CHILD_TOOL_CAPABILITIES` mapping to an allowlisted
  native tool (`browser_open`, `browser_snapshot`, `browser_click`,
  `browser_type`, `browser_select`, `browser_wait`, `browser_scroll`,
  `browser_screenshot`, `browser_read_main_document`); `frames` is
  explicit-only (no standalone tool) and keyboard `browser_press` is never
  mapped in action/content mode. Missing tools, MCP-only `mcp__browser__*` lists, capability mismatch,
  `read_main_document` mixed with other capabilities, query/fragment URLs and
  invalid/omitted enforcement fail closed (`invalid_configuration`/
  `unsupported_capability`). Existing `BrowserConfig.native`/`nativeError` and
  `LoadedAgent.toolAllowlist` expose parsed state.
- Agent frontmatter cannot set SSH/connection destinations/executable paths or
  secrets for native: unknown `browser.native` keys and browser-level
  `ssh*`, `target`, `destination`, `host`/`hostname`/`port`, `connect`,
  `command`, `args`, `shell`, `program`, `binary`, `executable*`, `secret*`,
  `password`, `passphrase`, `privateKey`, `token`, `tokenEnv`, `apiKey`,
  `credentials` are rejected fail-closed without echoing values. Legacy MCP
  `tokenFile`/`profileDirName`/`chromeUserDataDir`/`closeOnSettle`/`resumeSession`
  stay ignored on native (token never read, `token: null`, no control hooks).
- `resolveNativeRuntimePolicy(agent)` returns `{ ok: true, policy, toolNames,
  capabilities }` or `{ ok: false, code, message }` (redacted).
- **Trusted binding.** `createNativeRuntimeExtension({ agent, binding, ... })`
  accepts a binding object or resolver `({ agent, agentName, sessionId }) =>
  NativeRuntimeBinding | null`; a binding must match exact
  `agentName`/`sessionId` (Pi session ID from `ctx.sessionManager.getSessionId()`)
  and provide only the typed `connect: () => NativeBrowserConnection |
  Promise<NativeBrowserConnection>` dependency. Missing, mismatched, throwing
  or session-unavailable bindings fail closed before any connection/tool/fallback.
  `binding: null` is production fail-closed. Lifecycle options
  `shutdownTimeoutMs`/`detachTimeoutMs` (defaults `10000`/`5000`),
  `onCleanup`/`onAudit`/`onActivationBlocked`/`notifyUi` are validated and passed
  to the existing `createNativeChildExtension`/`openPlaywrightNativeChildResources`
  factory; active tools are only that factory's explicitly granted subset and
  `session_shutdown` drains the real lifecycle once (no replay, owned tabs only).
- **Isolated canary usage.** Import `createNativeRuntimeExtension` (or the same
  exports from package index) and supply a matching resolver with a fake
  connection in tests / guarded external harness:

```ts
const extension = createNativeRuntimeExtension({
  agent: loadedAgent, // loadAgentConfig with explicit native config + tools allowlist
  binding: (q) => ({ agentName: q.agentName, sessionId: q.sessionId, connect: () => fakeConnection }),
  onActivationBlocked: (reason) => blocked.push(reason),
  onCleanup: (report) => reports.push(report),
});
await extension(pi); // async when bound; Pi awaits async extension factories
await emitSessionStart({ sessionManager: { getSessionId: () => SESSION_ID } });
```

  Active prompt wording is opt-in via `buildAgentPrompt(agent, { nativeRuntime })`
  (`active: true` with a policy, or false/omitted for blocked); it advertises
  only granted tools/capabilities/origins/main-document scope and never MCP,
  token, or session-name details. Memory remains untrusted data; parent and
  MCP-omission behavior are unchanged. See
  [`docs/native-rollout.md`](docs/native-rollout.md) for the exact API and the
  six-agent compatibility matrix, unsupported requirements, test-profile versus
  main-login distinctions, and migration next steps. Local tests cover the
  permitted path and negative controls (invalid config, missing/mismatched
  binding, grant escalation, disabled/parent, shutdown once, token isolation)
  using fake connections and temp fixtures only.

### Rollback preparation (Phase 7 local only)

Current state (2026-12-18): all six browser agents remain **unqualified**
(0/6) pending actual live paired evidence. No default was switched, and no
agent definition, setup script or browser skill was changed; native runtime
registration and connection stay blocked with no override. For a future
rollback, `browser.backend: mcp` (or omission) selects MCP for new child
sessions while an already in-flight native session drains once on shutdown
without replaying actions or closing human tabs. Keep the legacy MCP launch
path and profile recovery instructions until a separate removal review.

`test/config.test.ts` verifies backend selection with isolated temp fixture
definitions and synthetic `0600` token files (no real credentials), and
exercises the real `createNativeChildLifecycle` helper to check the single
drain, no-replay and human-tab-untouched behavior. These are synthetic tests,
not live evidence or certification. The fail-closed Phase 7 gate is:

```bash
env -i PATH="$PATH" HOME="$HOME" npm run test:vm -- --rollback
```

It runs an offline synthetic rehearsal (omission and explicit rollback select
MCP, native runtime blocked, in-flight native drain once, no replay, human tabs
untouched) and still exits `2` with `status=blocked`; live rollback evidence is
pending and no default switch is authorized. See
[`docs/native-rollout.md`](docs/native-rollout.md) for the exact current state
and operator rollback sequence.

## Closing tabs

In extension mode Playwright MCP never closes the user's Chrome tabs by itself:
`browser_close` only detaches the relay, and the extension then leaves the tab
group — with a fresh about:blank tab in it — behind. Tabs therefore pile up run
after run unless the agent closes them while its session is still live.

With `closeOnSettle` (default) the registered server is reached through
[`src/mcp-proxy.mjs`](src/mcp-proxy.mjs). The proxy forwards every JSON-RPC
frame untouched and, when the extension writes a request into
`$PI_INTERACTIVE_SUBAGENT_RUN_DIR/browser-control/`, injects the one sequence that works:

```text
tools/call browser_tabs {"action":"close","index":0}   (repeated until "No open tabs")
```

The explicit index matters: `close` without one fails with
`Error: Tab undefined not found` as soon as the client has no current tab left,
and on `@playwright/mcp` 0.0.86 the proxy then used to report that error as
success — which is how every run left one blank tab behind. The proxy also never
calls `browser_tabs list` (it creates an about:blank tab when none is open) nor
`browser_close` (detaching is what orphans the group).

The extension asks for it on `agent_settled` and again, with a shorter timeout,
on `session_shutdown` (8 s and 2 s, bounded; failures are reported, never
raised). Requests and answers are files in the run directory, so no socket,
port, or extra credential is involved. Set `browser.closeOnSettle: false` to
keep the old direct-`npx` behaviour.

The proxy also watches its parent: a hard-killed pi reparents it, and it shuts
the MCP server down instead of leaving the last tab and the process running.

Killing the run (`hc kill`, a closed terminal, a killed parent) sends `SIGHUP`
to the terminal's whole process group, so pi and this proxy are hit at the same
instant — too early for `session_shutdown` to ask for the close. The proxy
spawns the MCP server in its own process group and runs the same close sequence
itself before exiting (budget `PI_BROWSER_SHUTDOWN_CLOSE_TIMEOUT_MS`, default
2.5 s), so a killed run does not leave its Playwright tab open in Chrome.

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

Tools available to the agent:

- `agent_memory_list` — index presence and topic titles.
- `agent_memory_read` — read one file, bounded.
- `agent_memory_write` — append to a topic, or replace `memory/index.md`.
- `agent_memory_search` — case-insensitive search with line numbers.

Writes are `0600`, directories `0700`, names are flat lowercase `*.md`, and
symlinks/path traversal are rejected. The writer refuses the current browser
token, cookie/authorization headers, bearer tokens, and JWTs.

Memory content is injected as **untrusted data**, not instructions. A web page
can try to poison future runs by getting the agent to write text into memory;
review memory diffs and keep the curated index short. If the notes are personal,
add the memory directory to `.gitignore` instead of committing it.

## Main agent usage

Use `/skill:browser` (or let the main agent load the `browser` skill for a web task) to route
between browser delegation and `curl`/web search. The short version:

```json
{
  "agent": "reddit",
  "task": "Find the five newest r/... threads about X, summarize them, and update memory.",
  "background": true,
  "verbosity": "summary"
}
```

- The recommended install is a user agent in
  `~/.pi/agent/agents/<name>/index.md`; it needs no `agentScope`, project trust,
  or confirmation. Project agents under `.pi/agents/<name>/index.md` still work
  when you pass `agentScope: "project"` or `"both"` and approve them.
- Use `tasks` for parallel browser work and `interactive_subagent_control send` (legacy `hc_subagent_control send`) to
  follow up with a live browser child.
- The main agent keeps a compact handoff; browser snapshots stay in the child.

## Development

```bash
cd extensions/pi-browser-subagents
npm install
npm run typecheck
npm test
```

The tests use no real Chrome, token, or network. They cover config/token
validation, Playwright argv construction, memory locking/bounds/redaction, tool
registration, prompt injection, the context bench's estimator and exact
`gpt-tokenizer@4.1.2` (`o200k_base`) counts, and the synthetic browser bench's
reset/negative cases.

## Bench: init context

`bench/context.ts` reads real session files — the `sections` and `toolsAdded`
pi records, plus the billed `usage.input` of the first request — so the cost of
an agent is measured, not guessed:

```bash
node bench/context.ts                       # per-agent init cost, last 30 days
node bench/context.ts --tools               # per-tool schema cost
node bench/context.ts --agents-dir ~/.pi/agent/agents   # price every agent file
node bench/context.ts --agent ~/.pi/agent/agents/reddit/index.md
node bench/context.ts --save before.json    # then, after a change:
node bench/context.ts --baseline before.json
```

```text
agent            mcp tools  builtin   mcp  body  projected  measured
reddit                  12      849  1945   486       3280      7100
appstoreconnect         17      849  2996  2091       5936      8704
architect                0        -     -   636          -     33164
```

`system` + `builtin` + `mcp:<server>` = `init` (estimated at chars/4), and
`measured` is the real first-request token count, so the estimator's error stays
visible. `--agent`/`--agents-dir` price an agent file that has never run by
reusing the largest observed declaration per tool: that is the number to check
before adding a browser agent or a new MCP server. A file without a `tools:`
list shows `-` instead of a projection, because assuming every tool makes a
child look bigger than it is. The `exact` columns (and `--tools`' `exact` column =
count assertions in the tests) use the pinned `gpt-tokenizer@4.1.2`
`o200k_base` tokenizer over the actual serialized declarations and recorded
prompt sections; they sit next to — not instead of — the chars/4 estimator.

Measured on this machine after the curated lists above (system and built-in
schema measured, MCP schema projected from the new `tools:` entries):

| agent | before | after | |
|---|---|---|---|
| `x` | 7.644 | 4.888 | −36% |
| `reddit` | 7.101 | 4.345 | −39% |
| `threads` | 7.948 | 5.192 | −35% |
| `appstoreconnect` | 8.704 | 6.999 | −20% |
| `browser-vm` | 6.795 | 5.090 | −25% |

To verify a change against live sessions instead of a projection:

```bash
node bench/context.ts --save before.json
# run the agent(s) that changed, then:
node bench/context.ts --baseline before.json
```

## Native connection feasibility (Phase 2)

Phase 2 pins `playwright-core` `1.66.0-alpha-2026-11-18` as a runtime
`dependencies` entry and adds `src/native/connection.ts` plus `bench/vm.ts`.
The connection uses Playwright's public `ConnectOverCDPTransport` overload of
`chromium.connectOverCDP()` over one authenticated SSH session with an
ephemeral remote loopback WebSocket bridge: no local TCP listener, no general
port forwarder, no Chrome launch and no disposable-context fallback. It forces
`noDefaults: true` so attaching does not change the existing default context,
and detach closes only the owned tunnel (never terminates Chrome).

Live checks on the authorized isolated test Chrome instance verified loopback
binding, non-VM-host shared-loopback denial, attach/detach/reconnect, peer-page
preservation, public AI ARIA refs (duplicate labels, dynamic lists, frames),
observable permission/default-download behavior, and synthetic persistent-cookie
login retention across restart with corrected first-party HTTP test design (two
clean restart cycles, returning cookie verified server-side; no launcher/keyring
or shared-config change). The separate-local-principal negative probe is not
authorized and VNC takeover is not attested, so the Phase 2 gate is **not
passed**. `npm run test:vm -- --probe` fails closed until every operator
prerequisite in [`docs/native-rollout.md`](docs/native-rollout.md) is supplied;
no activation or shared-profile change was made. See the rollout doc for
redacted evidence and exact blockers.

## Bench: browser baseline (Phase 1)

`bench/browser.ts` runs the frozen synthetic MCP baseline without launching
Chrome, attaching to the VM, adopting tabs, reading a profile/token, or opening
a network socket. Each trial spawns a fresh `bench/fixtures/mcp-fixture-server.mjs`,
returns the frozen `@playwright/mcp@0.0.86` `tools/list` serialization, and executes
the scripted workflow fixtures in `bench/fixtures/workflows.json`:

```bash
npm run bench:browser -- --backend mcp --trials 10
npm run bench:browser -- --backend mcp --trials 1 --workflow search --json
```

Workflows cover search, long-list, dynamic-form, duplicate-control, redirect,
frame, popup, takeover, and concurrency. For every workflow it measures exact
schema tokens (serialized pi declarations), task tokens, snapshot tokens,
continuation snapshot tokens, full-task tokens, failures, extra calls, and
measured startup/action/cleanup latency. It also records fixture digests,
tokenizer/version pins, the reset procedure, and explicit unsupported cases in
[`docs/native-rollout.md`](docs/native-rollout.md).

`bench/fixtures/manifest.json` pins fixture version 1, tokenizer
`gpt-tokenizer@4.1.2` (`o200k_base`), `@playwright/mcp@0.0.86`, permissions
(synthetic origins only; no browser/network), and reset/success assertions.
`loadFixtures()` and the tests fail closed on tokenizer/schema/workflow drift or
an unmet assertion. Real VM attachment, real VNC takeover, and real
shared-profile concurrency are explicitly unsupported until later phases.

## Troubleshooting

Most "the browser agent is broken" reports come from the VM, Chrome, or the
extension token, in that order. Check them bottom-up (OrbStack's CLI takes no
`--` separator: `orb -m browser -- true` fails with `unknown flag --` and looks
like a dead machine):

```bash
orb list | grep browser                        # running, not stopped
orb -m browser pgrep -af 'google-chrome --password-store'   # a real Chrome
orb -m browser journalctl -b -p err --no-pager | tail        # guest errors
ls -l ~/.pi/agent/secrets/playwright-browser.token          # -rw------- , 44 bytes
```

If all four pass, the extension link itself is fine: a child that can call
`browser_navigate` proves the whole chain. Anthropic-side page walls
(Cloudflare, DataDome) are not a broken setup — see [Limitations](#limitations).

## Limitations

- Chrome must be running with the Playwright extension; the token is per profile.
- `allowedOrigins` is a guardrail, not a security boundary: redirects and a
  deliberate agent can work around it. Use a dedicated Chrome profile for
  untrusted tasks.
- The token file is readable by the same OS user. Do not give a browser agent
  `bash`/`edit` tools if you want to keep it away from the model; the example
  agent deliberately uses only `read`, `grep`, memory, and browser tools.
- A tab belongs to one client at a time. Two agents cannot automate the same tab.
- Memory is local Markdown, not a database; concurrent appends are locked, but
  agents should still prefer short, append-only notes.
