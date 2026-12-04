# pi-browser-subagents

Browser and persistent-memory capability for [`pi-hc-subagents`](../pi-hc-subagents).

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
token. It delegates to the browser agent through the normal `hc_subagent` tools.

The pi-stuff `browser` skill (`skills/browser/SKILL.md`) is the routing layer:
it tells the main agent when to use a browser agent instead of `curl`, webfetch,
or web search, and how to brief and follow up with the child.

## Requirements

- pi with MCP support (`pi.registerMcpServer`); tested with pi 1.8.
- `pi-hc-subagents` with directory-agent support and the
  `PI_HC_AGENT_FILE` / `PI_HC_RUN_DIR` child markers.
- Chrome or Edge running with the Playwright extension installed.
- The token from that profile's extension UI, stored in a `0600` file.
- Node.js >= 22 and `npx` (or a pinned global `playwright-mcp` binary).

## Install

The package lives in `packages/pi-browser-subagents` and is picked up by
`setup.sh` like every other local package. The same script installs the
repository's example browser agent from `agents/reddit/` to
`~/.pi/agent/agents/reddit/`:

```bash
./setup.sh
```

Re-running setup replaces `index.md` but never overwrites an existing
`memory/` directory, so accumulated notes survive upgrades.

It is also safe to register it globally:

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["/absolute/path/to/pi-stuff/packages/pi-browser-subagents"]
}
```

The extension loads in every pi process but only activates in a
`pi-hc-subagents` child (`PI_HC_SUBAGENT=1`) whose agent definition opts in with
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

## Agent definition

The repository example is [`agents/reddit`](../../agents/reddit); `setup.sh`
installs it as a user agent. To install it by hand:

```bash
mkdir -p ~/.pi/agent/agents
cp -R agents/reddit ~/.pi/agent/agents/reddit
```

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
  - mcp__browser__*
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
can still click, type, and submit through `mcp__browser__*`. It also keeps
the scheduler free to run several browser agents in parallel. Memory writes are
separate and locked.

## Browser options

| Key | Default | Meaning |
|---|---|---|
| `tokenFile` | required | `0600` file containing `PLAYWRIGHT_MCP_EXTENSION_TOKEN` |
| `profileDirName` | extension default | Chrome profile directory, e.g. `"Profile 1"` |
| `sessionName` | `pi-hc-<agent>-<child>` | Playwright extension tab-group name |
| `sessionColor` | extension choice | `blue`, `red`, `yellow`, `green`, `pink`, `purple`, `cyan`, `orange` |
| `background` | `true` | Keep Chrome behind the terminal |
| `resumeSession` | `false` | Reuse a free tab group with the same stable name |
| `allowedOrigins` | none | Semicolon-separated origin guardrail passed to Playwright MCP |
| `blockedOrigins` | none | Origins to block before the allowlist is evaluated |
| `outputSubdir` | `browser` | Screenshot/PDF output under the run directory |
| `serverName` | `browser` | MCP server name; tools are `mcp__<name>__*`. Change it if `browser` collides |
| `command` | `npx` | MCP server executable; pin a global binary if you prefer |
| `args` | `["-y", "@playwright/mcp@latest"]` | Base MCP server arguments |
| `timeoutSeconds` | `120` | Per-request MCP timeout |

Changing `serverName` changes the tool prefix: with `serverName: foo`, the agent
needs `mcp__foo__*` in its `tools` list. The default `browser` avoids the common
`playwright` server name that users often already have in `mcp.json`.

The extension always adds `--extension` and the token env. The token is never
placed in argv, run metadata, the system prompt, or tool results.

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
- Use `tasks` for parallel browser work and `hc_subagent_control send` to
  follow up with a live browser child.
- The main agent keeps a compact handoff; browser snapshots stay in the child.

## Development

```bash
cd packages/pi-browser-subagents
npm install
npm run typecheck
npm test
```

The tests use no real Chrome, token, or network. They cover config/token
validation, Playwright argv construction, memory locking/bounds/redaction, tool
registration, and prompt injection.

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
