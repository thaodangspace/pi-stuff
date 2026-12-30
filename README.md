# pi-stuff

Personal pi setup: skills and the pi extensions I use daily
(`pi-interactive-subagents`, `pi-browser-subagents`, `pi-junie-provider`,
`pi-codex-pool`, `pi-commandcode-provider`). One script bootstraps a fresh machine or VM.

## What it installs

| What | Where |
|---|---|
| Skills in `skills/` | symlinked to `~/.pi/agent/skills/<name>` |
| Agents in `agents/` (flat `<name>.md` or `<name>/index.md`) | symlinked into `~/.pi/agent/agents/`: the file itself, or one link per member of `<name>/` (`index.md`, `memory/`) |
| Local pi extensions/packages in `extensions/` (incl. the `pi-interactive-subagents` git submodule) | symlinked to `~/.pi/agent/extensions/<name>` (hot-reload, source of truth stays in this repo) |
| npm packages listed in `NPM_PACKAGES` (`setup.sh`) | registered as `npm:` sources in `~/.pi/agent/settings.json` → `packages` |

Skills, agents, and extensions are all referenced in place through symlinks,
so this repository is the source of truth and an edit here is live after
`/reload`. Nothing is copied, so there are no stale duplicates. One
consequence: agent memory (`agents/<name>/memory/`) is written through the
symlink into the working tree — commit it or ignore it, but it is never lost
in `~/.pi`, and a copy-installed `memory/` from an older setup run is merged
back into the repository before the link replaces it (repository files win).

Agent directories are linked member by member (`<name>/index.md`,
`<name>/memory`) rather than as a whole-directory symlink: `pi-interactive-subagents`
discovers directory agents from a plain `readdir` directory entry, so a
symlinked agent *directory* would not be listed.

Every local extension is a pi package (`package.json` `pi` manifest) referenced
in place through a symlink, so pi loads `extensions/pi-interactive-subagents`,
`extensions/pi-browser-subagents`, and the rest directly. Third-party packages
are not vendored: they stay npm sources and pi installs them on first load
(currently `npm:pi-commandcode-provider`).

Invoke a skill with `/skill:<name>` (e.g. `/skill:spec`, `/skill:grill-me`,
`/skill:handoff`, `/skill:plan-runner`, `/skill:browser`). Arguments after the command are
appended to the skill instructions.

## Status bar

`extensions/pi-statusbar` replaces pi's built-in footer and keeps its layout,
except the left half of the stats line:

```text
~/code/pi-stuff (main)
42.3 tok/s | 45.2% CH | 12.4%/200k                 (opencode-go) deepseek-v4.1-flash • high
opencode: 5h 1% | wk 35% | m 17%
```

Line 1 (cwd, git branch) and the right column (provider, model, thinking
level) are unchanged. Line 3 appears when the session uses OpenCode Go or
Command Code and shows that account's quota windows (`5h`, week, month). The
trailing line still shows `ctx.ui.setStatus()` entries. The middle column is
the cache-hit share (`CH`) of the latest prompt. `setup.sh`
symlinks it to `~/.pi/agent/extensions/pi-statusbar`, so edits are live after
`/reload`. See
[`extensions/pi-statusbar/README.md`](extensions/pi-statusbar/README.md).

## Codex account pool

`extensions/pi-codex-pool` replaces the built-in `openai-codex` provider so
several ChatGPT logins share one provider: the account is resolved from a pool
per request (sticky active, then least-recently-used), a usage/rate limit fails
over to the next account inside the same request, and a prompt is re-sent on a
fresh account when the failure escapes mid-stream. Commands:
`/codex list|add|use|next|remove|auto|resend|refresh|reset`.

```text
codex work@corp.com (team) · 3 acct        # footer, ⏳ while an account is limited
```

The pool is keyed on `chatgpt_account_user_id` (not `chatgpt_account_id`, which
two logins of the same team workspace share) and lives outside this repo at
`~/.pi/agent/codex-pool.json` (mode 0600, contains access/refresh tokens). The
first run imports an existing `openai-codex` credential from `auth.json` into the
pool. See
[`extensions/pi-codex-pool/README.md`](extensions/pi-codex-pool/README.md).

## Requirements

- Node.js >= 22
- pi: `curl -fsSL https://pi.dev/install.sh | sh`
- `hc` (herdr-core) >= 0.1.16 — only needed by `pi-interactive-subagents`
- OrbStack `browser` machine with Chrome stable and loopback remote debugging
  on port 9222 (SSH alias `browser@orb`) — only needed by browser agents in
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

Submodules are checked out at the commit pinned in this repository. To install
the newest code instead (e.g. the latest `main` of `pi-interactive-subagents`):

```bash
PI_STUFF_SUBMODULES_LATEST=1 ./setup.sh
```

That moves every submodule onto its upstream branch, so `git status` will then
show `modified: extensions/<name> (new commits)` — commit the new gitlink when
the version is known good. Uncommitted changes inside a submodule are discarded.

Without SSH keys, clone over HTTPS (a token is needed for private repos):

```bash
PI_STUFF_HTTPS=1 ./setup.sh
```

Restart pi or run `/reload` afterwards to pick up skills/agents/extensions.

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

`extensions/pi-browser-subagents` adds native browser tools and persistent
memory to delegated pi children. Browser agents run **native-only**: there is no
Playwright MCP server, bridge extension, token file or MCP fallback. Playwright
Core runs on the Mac and connects over a private, authenticated SSH tunnel to
the loopback-only CDP endpoint of the `browser` OrbStack Chrome VM (`browser@orb`,
port `9222`, profile `/home/dt/.config/pi-browser-native`). The parent session
never gets browser tools; browser agents are spawned with
`interactive_subagent` (`hc_subagent` on older installs). See
[`extensions/pi-browser-subagents/README.md`](extensions/pi-browser-subagents/README.md)
for setup, trusted connection, policies, tools and memory.

The installed browser agents are `browser-vm`, `engineering` (public HTTPS
browsing), `reddit`, `threads`, `x`, `slack` and `appstoreconnect` (explicit
domain restrictions). Agent frontmatter configures only explicit policy (capabilities,
origins, output bounds); connection details and secrets are fixed in trusted
package code and cannot be supplied by an agent definition.

The `browser` skill (`skills/browser`) tells the main agent when to delegate to
a browser agent instead of using `curl` or web search. It is installed with the
other skills.

Then run setup; it links the agents and the browser skill into pi's
directories:

```bash
./setup.sh
# agents/reddit -> ~/.pi/agent/agents/reddit/{index.md,memory}   (one link per member)
# agents/browser-vm, slack, engineering, threads, x, appstoreconnect -> ~/.pi/agent/agents/<name>/
# skills/browser -> ~/.pi/agent/skills/browser
```

Re-running setup is idempotent: links are re-pointed, and a `memory/`
directory left by an older copy-based setup is merged into `agents/<name>/memory/`
first. To install by hand:

```bash
mkdir -p ~/.pi/agent/agents/reddit
ln -s "$PWD/agents/reddit/index.md" ~/.pi/agent/agents/reddit/index.md
ln -s "$PWD/agents/reddit/memory"   ~/.pi/agent/agents/reddit/memory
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
| `PI_EXTENSIONS_DIR` | `$PI_AGENT_DIR/extensions` | extension symlink target |
| `PI_SETTINGS_FILE` | `$PI_AGENT_DIR/settings.json` | local settings for setup and backup |
| `PI_STUFF_NPM_PACKAGES` | `npm:pi-commandcode-provider` | space-separated npm sources to register instead; empty = none |
| `PI_STUFF_HTTPS` | `0` | `1` = clone submodules over https |
| `PI_STUFF_SKIP_SUBMODULES` | `0` | `1` = do not touch submodules |
| `PI_STUFF_SUBMODULES_LATEST` | `0` | `1` = move submodules to the tip of their upstream branch (not the pinned commit) |

Re-running the script is safe: it re-links every extension and prunes package
entries that point at the old `packages/` layout (or anywhere under
`extensions/`), so nothing loads twice.

### Pi preferences

Run `node backup-settings.cjs` to refresh the repo's `settings.json` from local settings. Review the diff before committing. Only selected model, UI, compaction, telemetry and disabled built-in extension preferences are copied. Credentials, custom extension paths, runtime state and packages (managed by `NPM_PACKAGES`) are excluded.

`./setup.sh` fills missing preferences, including individual `terminal` and `compaction` fields. Existing local values win, including the entire `extensions` array.

### Developing an extension

Everything under `extensions/` is symlinked into `~/.pi/agent/extensions`, so
edit the working copy in this repo and run `/reload`; no extra setup command is
needed. To run a single extension without touching the installed list:

```bash
pi -e ./extensions/pi-browser-subagents
```

## Notes

- pi does not install dependencies for local extensions. Extensions must have
  their runtime `dependencies` present in the extension directory (`npm
  install` there, or keep them host-provided as `peerDependencies`).
- [`pi-interactive-subagents`](extensions/pi-interactive-subagents) uses the built-in
  `herdr-core` backend and needs a reachable socket. Inside an `hc` terminal
  it uses `HC_TERMINAL_*` automatically; outside, set `herdrCore.socketPath` in
  `~/.pi/agent/interactive-subagents.json` or `PI_INTERACTIVE_SUBAGENTS_SOCKET`.
  After upgrading, run `./setup.sh` to update the install symlinks, then open a new Pi
  session when your running subagents are done.
