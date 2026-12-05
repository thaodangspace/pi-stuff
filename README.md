# pi-stuff

Personal pi setup: skills and the pi extensions I use daily
(`pi-hc-subagents`, `pi-browser-subagents`, `pi-junie-provider`,
`pi-commandcode-provider`). One script bootstraps a fresh machine or VM.

## What it installs

| What | Where |
|---|---|
| Skills in `skills/` | `~/.pi/agent/skills/<name>` |
| Agents in `agents/` (flat `<name>.md` or `<name>/index.md`) | `~/.pi/agent/agents/<name>.md` or `.../<name>/index.md` |
| pi packages in `packages/` (git submodules and local packages) | registered as local paths in `~/.pi/agent/settings.json` → `packages` |
| npm packages listed in `NPM_PACKAGES` (`setup.sh`) | registered as `npm:` sources in the same `packages` list |

Packages are listed in place, so pi loads `packages/pi-hc-subagents` and
`packages/pi-browser-subagents` directly, including the skills/agents they
bundle. Third-party packages are not
vendored: they stay npm sources and pi installs them on first load
(currently `npm:@commandcode/pi-commandcode-provider`).

Invoke a skill with `/skill:<name>` (e.g. `/skill:spec`, `/skill:grill-me`,
`/skill:handoff`, `/skill:plan-runner`, `/skill:browser`). Arguments after the command are
appended to the skill instructions.

## Requirements

- Node.js >= 22
- pi: `curl -fsSL https://pi.dev/install.sh | sh`
- `hc` (herdr-core) >= 0.1.16 — only needed by `pi-hc-subagents`
- Chrome/Edge with the Playwright extension — only needed by browser agents in
  `pi-browser-subagents`
- `junie` (Junie CLI) — only needed by `pi-junie-provider`; it reuses whatever
  auth the CLI already has
- a Command Code API key — only needed by `pi-commandcode-provider`

## Quick setup (fresh VM/VPS)

```bash
git clone --recurse-submodules git@github.com:<you>/pi-stuff.git
cd pi-stuff
./setup.sh
```

Already cloned? `./setup.sh` initializes submodules itself.

Without SSH keys, clone over HTTPS (a token is needed for private repos):

```bash
PI_STUFF_HTTPS=1 ./setup.sh
```

Restart pi or run `/reload` afterwards to pick up skills/agents/packages.

## Claude Code

The same skills run in Claude Code (`plan-runner` picks its harness at run time,
see `skills/plan-runner/references/`). Install them with:

```bash
./setup-claude.sh                   # link every skill into ~/.claude/skills
./setup-claude.sh spec plan-runner  # only these skills
./setup-claude.sh --copy            # copy instead of link (repo not kept on the machine)
./setup-claude.sh --prune-commands  # also move ~/.claude/commands/<name>.md that a skill shadows
./setup-claude.sh --uninstall       # remove what this script installed
```

Links are the default, so an edit in `skills/` is live after `/reload-skills`.
The script only replaces or removes entries it installed itself; an existing
skill with the same name is skipped with a warning. `CLAUDE_CONFIG_DIR` or
`CLAUDE_SKILLS_DIR` changes the target.

Only skills are installed: `agents/` uses pi's agent format (pi model ids and
tool names), so Claude Code keeps its own copies in `~/.claude/agents/`.

## Browser subagents

`packages/pi-browser-subagents` adds two things to delegated pi children:

- a Playwright MCP server attached to a **real Chrome profile** through the
  Playwright extension and `PLAYWRIGHT_MCP_EXTENSION_TOKEN`;
- per-agent persistent memory under `~/.pi/agent/agents/<name>/memory/`.

The token is read from a `0600` file (never inherited through the child
environment), the parent session does not get Playwright tools, and browser
agents are still spawned with the normal `hc_subagent` tools. See
[`packages/pi-browser-subagents/README.md`](packages/pi-browser-subagents/README.md)
for the agent layout, token setup, browser options, and memory tools.

```bash
mkdir -p ~/.pi/agent/secrets
umask 077
printf '%s\n' '<token-from-playwright-extension>' \
  > ~/.pi/agent/secrets/playwright-browser.token
chmod 600 ~/.pi/agent/secrets/playwright-browser.token
```

The installed browser agents (`browser-vm`, `reddit`, `x`, `threads`,
`appstoreconnect`) point at that token and run Playwright MCP **inside the
`browser` OrbStack machine** (`~/code/ansible/browser`), not in a Mac profile:

```yaml
browser:
  tokenFile: ~/.pi/agent/secrets/playwright-browser.token
  command: /Users/dt/.local/bin/pw-mcp-browser   # orb -m browser … pw-mcp "$@"
  args: []
  profileDirName: "Default"
```

`browser.sh token` writes that file from the extension's own storage and
`browser.sh wrapper` writes the wrapper. To use a Mac profile again, put back a
`tokenFile`/`profileDirName` (and `chromeUserDataDir` for a dedicated profile)
and drop `command`/`args`.

The `browser` skill (`skills/browser`) tells the main agent when to delegate to a browser
agent instead of using `curl` or web search. It is installed with the other skills.

Then run setup; it installs the example agent to the user agent directory:

```bash
./setup.sh
# agents/reddit -> ~/.pi/agent/agents/reddit/
# agents/x      -> ~/.pi/agent/agents/x          (X.com / Twitter scout)
# agents/threads -> ~/.pi/agent/agents/threads/  (Threads / Meta scout)
# agents/appstoreconnect -> ~/.pi/agent/agents/appstoreconnect/  (App Store Connect operator)
# skills/browser -> ~/.pi/agent/skills/browser
```

Re-running setup replaces `index.md` but preserves an existing `memory/`
directory. To install by hand:

```bash
mkdir -p ~/.pi/agent/agents
cp -R agents/reddit ~/.pi/agent/agents/reddit
```

## Tools

`tools/junie-openai` is an optional Go proxy that serves the Junie CLI behind
an OpenAI-compatible API (`/v1/chat/completions`, `/v1/models`). `setup.sh` does
not touch it — build it when you want Junie in clients that only speak the
OpenAI API:

```bash
cd tools/junie-openai && make build && ./junie-openai -debug
curl -s localhost:8788/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"junie-lite","messages":[{"role":"user","content":"hi"}]}'
```

It drives the same ACP surface as `pi-junie-provider`, one Junie session per
request, `--allowed-tools=` so Junie cannot touch the repository. See
[`tools/junie-openai/README.md`](tools/junie-openai/README.md).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PI_AGENT_DIR` | `~/.pi/agent` | pi user config dir |
| `PI_SKILLS_DIR` | `$PI_AGENT_DIR/skills` | skill install target |
| `PI_AGENTS_DIR` | `$PI_AGENT_DIR/agents` | agent install target |
| `PI_SETTINGS_FILE` | `$PI_AGENT_DIR/settings.json` | settings file edited for `packages` |
| `PACKAGES_DIR` | `./packages` | directory scanned for pi packages |
| `PI_STUFF_PACKAGE_PATHS` | unset | colon-separated package dirs to register instead of `packages/*` |
| `PI_STUFF_NPM_PACKAGES` | `npm:@commandcode/pi-commandcode-provider` | space-separated npm sources to register instead; empty = none |
| `PI_STUFF_HTTPS` | `0` | `1` = clone submodules over https |
| `PI_STUFF_SKIP_SUBMODULES` | `0` | `1` = do not touch submodules |

Re-running the script is safe: same-name package entries are replaced instead of
duplicated, so an entry added by `pi install` never double-loads.

### Developing an extension

To run pi against working copies instead of the submodule checkouts:

```bash
PI_STUFF_PACKAGE_PATHS="$HOME/code/github.com/pi-hc-subagents" ./setup.sh
```

## Notes

- pi does not install dependencies for local packages. Extensions must have their
  runtime `dependencies` present in the package directory (`npm install` there,
  or keep them host-provided as `peerDependencies`).
- `pi-hc-subagents` needs a reachable herdr-core socket. Inside an `hc` terminal
  it uses `HC_TERMINAL_*` automatically; outside, set `hc.socketPath` in
  `~/.pi/agent/hc-subagents.json` or `PI_HC_SUBAGENTS_SOCKET`.
