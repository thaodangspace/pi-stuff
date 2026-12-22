#!/usr/bin/env bash

# Quick setup for pi (a fresh VM/VPS included).
#
#   skills/*      -> symlinked into ~/.pi/agent/skills
#   agents/*      -> symlinked into ~/.pi/agent/agents (flat <name>.md, or
#                    <name>/index.md with <name>/memory linked member by
#                    member)
#   extensions/*  -> symlinked into ~/.pi/agent/extensions (one folder for
#                    every local pi extension/package)
#   NPM_PACKAGES  -> registered in ~/.pi/agent/settings.json `packages`
#
# Skills, agents, and extensions are all referenced in place through symlinks,
# so this repository is the source of truth: an edit here is live after
# /reload, and runtime writes (agent memory notes) land in the working tree.
# Extension dependencies must still be present; declare runtime deps in
# package.json `dependencies` or run `npm install` in the extension directory.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
PI_SKILLS_DIR="${PI_SKILLS_DIR:-$PI_AGENT_DIR/skills}"
PI_AGENTS_DIR="${PI_AGENTS_DIR:-$PI_AGENT_DIR/agents}"
PI_EXTENSIONS_DIR="${PI_EXTENSIONS_DIR:-$PI_AGENT_DIR/extensions}"
PI_SETTINGS_FILE="${PI_SETTINGS_FILE:-$PI_AGENT_DIR/settings.json}"

# Third-party pi packages published on npm, registered in the settings file.
# Skip one with PI_STUFF_NPM_PACKAGES="" (empty) or point it elsewhere.
NPM_PACKAGES=(
  "npm:pi-commandcode-provider"
)
if [[ -n "${PI_STUFF_NPM_PACKAGES+set}" ]]; then
  NPM_PACKAGES=()
  if [[ -n "${PI_STUFF_NPM_PACKAGES:-}" ]]; then
    IFS=' ' read -r -a NPM_PACKAGES <<<"$PI_STUFF_NPM_PACKAGES"
  fi
fi

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

mkdir -p "$PI_SKILLS_DIR" "$PI_AGENTS_DIR" "$PI_EXTENSIONS_DIR"

initialize_submodules() {
  if [[ "${PI_STUFF_SKIP_SUBMODULES:-0}" == "1" ]]; then
    warn "skipping submodule update (PI_STUFF_SKIP_SUBMODULES=1)"
    return 0
  fi
  [[ -f "$ROOT_DIR/.gitmodules" ]] || return 0

  # PI_STUFF_HTTPS=1 clones over https instead of the git@github.com: URLs in
  # .gitmodules. Useful on a VM without SSH keys (private repos still need a
  # credential helper or a token).
  local git_args=()
  if [[ "${PI_STUFF_HTTPS:-0}" == "1" ]]; then
    git_args+=(-c url."https://github.com/".insteadOf="git@github.com:")
  fi

  if ! git -C "$ROOT_DIR" ${git_args[@]+"${git_args[@]}"} submodule update --init --recursive; then
    warn "submodule update failed (missing SSH access?); continuing with local checkouts"
  fi

  # PI_STUFF_SUBMODULES_LATEST=1 moves every submodule to the tip of its
  # tracked branch instead of the commit pinned in this repository. The pin
  # stays the default so a checkout is reproducible; tracking latest leaves the
  # superproject dirty ("new commits"), on purpose.
  if [[ "${PI_STUFF_SUBMODULES_LATEST:-0}" == "1" ]]; then
    update_submodules_to_latest ${git_args[@]+"${git_args[@]}"}
  fi
}

# Move each submodule onto the newest commit of its remote branch (origin/main
# unless .gitmodules sets `branch` for it). `checkout -f` is deliberate: a stale
# branch or a local scratch checkout must not block the update, so uncommitted
# changes inside the submodule are discarded.
update_submodules_to_latest() {
  local path branch

  while read -r path; do
    [[ -n "$path" ]] || continue

    if [[ ! -d "$ROOT_DIR/$path/.git" && ! -f "$ROOT_DIR/$path/.git" ]]; then
      warn "skipping $path (submodule not initialized)"
      continue
    fi

    branch="$(git -C "$ROOT_DIR" config -f .gitmodules --get "submodule.$path.branch" 2>/dev/null || true)"
    branch="${branch:-main}"

    if ! git -C "$ROOT_DIR/$path" "$@" fetch --quiet origin "$branch"; then
      warn "cannot fetch origin/$branch for $path; keeping the pinned commit"
      continue
    fi
    if ! git -C "$ROOT_DIR/$path" checkout -f -B "$branch" "origin/$branch" >/dev/null 2>&1; then
      warn "cannot move $path to origin/$branch; keeping the pinned commit"
      continue
    fi

    info "Submodule on latest $branch: $path ($(git -C "$ROOT_DIR/$path" rev-parse --short HEAD))"
  done < <(git -C "$ROOT_DIR" config -f .gitmodules --get-regexp '^submodule\..*\.path$' | awk '{print $2}')
}

install_skill() {
  local skill_dir="$1"
  local name

  [[ -f "$skill_dir/SKILL.md" ]] || return 0

  name="$(basename "$skill_dir")"
  local target="$PI_SKILLS_DIR/$name"

  # pi follows symlinked skill directories, so link the source directory
  # instead of copying it (no stale copies, edits are live after /reload).
  rm -rf "$target"
  ln -sfn "$(cd "$skill_dir" && pwd)" "$target"
  info "Linked skill: $target -> $skill_dir"
}

install_skills() {
  local source_dir="$ROOT_DIR/skills"
  local entry skill_dir

  [[ -d "$source_dir" ]] || return 0

  # Support skills stored directly in this repository.
  for entry in "$source_dir"/*; do
    [[ -d "$entry" ]] || continue
    install_skill "$entry"

    # A CLI submodule may publish one or more agent skills here.
    for skill_dir in "$entry/skills"/*; do
      [[ -d "$skill_dir" ]] || continue
      install_skill "$skill_dir"
    done
  done
}

# pi-interactive-subagents user agents: ~/.pi/agent/agents/<name>.md
#
# pi-interactive-subagents accepts a symlinked <name>.md (it reads through the link), so
# the definition stays in this repository and is never duplicated.
install_agent() {
  local file="$1"
  local name target

  [[ -f "$file" ]] || return 0

  name="$(basename "$file")"
  target="$PI_AGENTS_DIR/$name"

  if [[ -d "$target" && ! -L "$target" ]]; then
    warn "refusing to replace directory with agent file: $target"
    return 0
  fi

  # Replace existing files or symlinks instead of following them.
  rm -f "$target"
  ln -sfn "$file" "$target"
  info "Linked agent: $target -> $file"
}

# Directory-defined agent: ~/.pi/agent/agents/<name>/index.md
#
# pi-interactive-subagents discovers directory agents with a plain directory entry
# (`Dirent.isDirectory()` on readdir), which a symlinked directory would fail,
# so the <name>/ directory itself stays real while each member (index.md,
# memory/, ...) is symlinked to this repository. Runtime memory notes therefore
# live in this repository; notes from an older copy-installed setup are merged
# in first and repository files are never overwritten.
install_agent_dir() {
  local source_dir="$1"
  local name target entry member

  [[ -f "$source_dir/index.md" ]] || return 0

  name="$(basename "$source_dir")"
  target="$PI_AGENTS_DIR/$name"

  if [[ -L "$target" ]] || [[ -e "$target" && ! -d "$target" ]]; then
    warn "replacing unexpected agent path: $target"
    rm -rf "$target"
  fi
  mkdir -p "$target"

  for entry in "$source_dir"/*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    member="$(basename "$entry")"

    # Merge a copy-installed directory (agent memory) into the repository, then
    # replace it with a symlink. Existing repository files win.
    if [[ -e "$target/$member" && ! -L "$target/$member" ]]; then
      if [[ -d "$target/$member" ]]; then
        while IFS= read -r -d '' installed; do
          rel="${installed#"$target/$member/"}"
          [[ -e "$entry/$rel" ]] && continue
          mkdir -p "$(dirname "$entry/$rel")"
          cp -p "$installed" "$entry/$rel"
          info "Migrated installed note: $entry/$rel"
        done < <(find "$target/$member" -type f -print0)
      fi
      rm -rf "$target/$member"
    fi

    ln -sfn "$(cd "$source_dir" && pwd)/$member" "$target/$member"
    info "Linked agent member: $target/$member -> $entry"
  done

  info "Installed agent: $target (symlinked into $source_dir)"
}

install_agents() {
  local source_dir="$ROOT_DIR/agents"
  local entry

  [[ -d "$source_dir" ]] || return 0

  for entry in "$source_dir"/*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    if [[ -d "$entry" ]]; then
      install_agent_dir "$entry"
    elif [[ "$entry" == *.md ]]; then
      install_agent "$entry"
    fi
  done
}

# Extensions live in this repository and are symlinked into pi's extension
# directory, so an edit here is live after /reload. Existing non-symlink paths
# are never replaced.
link_extensions() {
  local source_dir="$ROOT_DIR/extensions"
  local entry name target legacy="$PI_EXTENSIONS_DIR/pi-hc-subagents"

  [[ -d "$source_dir" ]] || return 0

  # Drop only the old link created for this checkout. User-owned installs are untouched.
  if [[ -f "$source_dir/pi-interactive-subagents/package.json" && -L "$legacy" ]]; then
    case "$(readlink "$legacy")" in
      "$source_dir/pi-hc-subagents"|"$source_dir/pi-interactive-subagents") rm "$legacy" ;;
    esac
  fi

  for entry in "$source_dir"/*; do
    [[ -e "$entry" ]] || continue
    name="$(basename "$entry")"
    # An optional local forwarding symlink keeps old absolute paths valid; don't install it twice.
    if [[ "$name" == pi-hc-subagents && -L "$entry" ]]; then continue; fi
    target="$PI_EXTENSIONS_DIR/$name"

    if [[ -e "$target" && ! -L "$target" ]]; then
      warn "refusing to replace non-symlink extension: $target"
      continue
    fi

    ln -sfn "$(cd "$entry" && pwd)" "$target"
    info "Linked extension: $target -> $entry"
  done
}

# Register NPM_PACKAGES in the user settings file and drop stale local package
# entries (the old packages/ layout, or paths under extensions/ added by hand),
# so a moved extension is never loaded twice.
register_packages() {
  local extension_dirs=() entry

  for entry in "$ROOT_DIR"/extensions/*; do
    [[ -f "$entry/package.json" ]] || continue
    extension_dirs+=("$(cd "$entry" && pwd)")
  done

  command -v node >/dev/null 2>&1 || die "node is required to update $PI_SETTINGS_FILE"

  # `--` separates repo paths from npm sources (which contain colons and
  # slashes, but no whitespace).
  node - "$PI_SETTINGS_FILE" "$ROOT_DIR/extensions" "$ROOT_DIR/packages" \
    ${extension_dirs[@]+"${extension_dirs[@]}"} -- \
    ${NPM_PACKAGES[@]+"${NPM_PACKAGES[@]}"} <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const [settingsFile, extensionsRoot, legacyPackagesRoot, ...rest] = process.argv.slice(2);
const separator = rest.indexOf("--");
const extraDirs = separator === -1 ? rest : rest.slice(0, separator);
const npmSources = separator === -1 ? [] : rest.slice(separator + 1);
let settings = {};
let existed = false;

if (fs.existsSync(settingsFile)) {
  const raw = fs.readFileSync(settingsFile, "utf8");
  if (raw.trim() !== "") {
    try {
      settings = JSON.parse(raw);
    } catch (error) {
      console.error(`error: cannot parse ${settingsFile}: ${error.message}`);
      process.exit(1);
    }
  }
  existed = true;
}

if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
  throw new Error(`Expected a JSON object in ${settingsFile}`);
}
const before = JSON.stringify(settings);
const defaults = JSON.parse(fs.readFileSync(path.join(extensionsRoot, '..', 'settings.json'), 'utf8'));
for (const [key, value] of Object.entries(defaults)) {
  if (!Object.hasOwn(settings, key)) settings[key] = value;
  else if (['terminal', 'compaction'].includes(key) && settings[key] &&
           typeof settings[key] === 'object' && !Array.isArray(settings[key])) {
    settings[key] = { ...value, ...settings[key] };
  }
}

const readName = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
};

const sourceOf = (entry) =>
  typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.source : undefined;

// Best-effort package name for a settings entry that is not one of ours.
const nameOfSource = (source) => {
  if (typeof source !== "string") return undefined;
  if (source.startsWith("npm:")) {
    return source.slice(4).replace(/@[^@/]*$/, "");
  }
  if (fs.existsSync(source)) return readName(source) ?? path.basename(source);
  const base = source.split("@")[0].replace(/\/+$/, "").split("/").pop();
  return base || undefined;
};

const staleRoots = [extensionsRoot, legacyPackagesRoot].map((root) => path.resolve(root));
const isUnder = (target, root) =>
  path.resolve(target) === root || path.resolve(target).startsWith(`${root}${path.sep}`);

// Local extensions are loaded through symlinks, never through settings.packages.
const extensionNames = new Set();
for (const dir of [extensionsRoot, ...extraDirs]) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const name = readName(path.join(dir, entry.name));
      if (name) extensionNames.add(name);
    }
  } catch {
    // Missing directory: nothing to scan.
  }
  const name = readName(dir);
  if (name) extensionNames.add(name);
}

const newNpmSources = new Set(npmSources);
const newNpmNames = new Set(npmSources.map(nameOfSource).filter(Boolean));

const current = Array.isArray(settings.packages) ? settings.packages : [];
const kept = current.filter((entry) => {
  const source = sourceOf(entry);
  if (typeof source === "string" && newNpmSources.has(source)) return false;
  if (typeof source === "string") {
    if (path.isAbsolute(source) && staleRoots.some((root) => isUnder(source, root))) return false;
    const relative = path.resolve(path.dirname(settingsFile), source);
    if (staleRoots.some((root) => isUnder(relative, root))) return false;
  }
  const name = nameOfSource(source);
  if (extensionNames.has("@thaodangspace/pi-interactive-subagents")) {
    const oldGit = typeof source === "string" && /(?:^|[/:])github\.com[/:]thaodangspace\/pi-hc-subagents(?:\.git)?(?:@[^\s]+)?$/.test(source);
    if (name === "@thaodangspace/pi-hc-subagents" || oldGit) return false;
  }
  return !(name && (extensionNames.has(name) || newNpmNames.has(name)));
});

const next = [...kept, ...npmSources];
if (existed && before === JSON.stringify(settings) && JSON.stringify(current) === JSON.stringify(next)) {
  process.exit(0);
}

settings.packages = next;
fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
for (const source of npmSources) process.stdout.write(`Registered package: ${source}\n`);
const stale = current.filter((entry) => !next.includes(entry)).length;
if (stale > 0) process.stdout.write(`Removed ${stale} stale local package entr${stale === 1 ? "y" : "ies"}.\n`);
NODE
}

check_environment() {
  if ! command -v pi >/dev/null 2>&1; then
    warn "pi is not on PATH; install it, then re-run this script"
  fi
  # The built-in herdr-core backend needs a reachable core at runtime.
  if [[ -f "$ROOT_DIR/extensions/pi-interactive-subagents/package.json" ]] && ! command -v hc >/dev/null 2>&1; then
    warn "hc (herdr-core) is not on PATH; pi-interactive-subagents uses it to spawn subagents"
  fi
  # Browser agents are native-only: Playwright Core on the Mac attaches to the
  # OrbStack browser VM through an SSH tunnel to loopback CDP. No MCP/token.
  if [[ -f "$ROOT_DIR/extensions/pi-browser-subagents/package.json" ]]; then
    if ! command -v orb >/dev/null 2>&1; then
      warn "orb (OrbStack) is not on PATH; native browser agents need the browser VM"
    fi
    if [[ ! -d "$ROOT_DIR/extensions/pi-browser-subagents/node_modules/playwright-core" ]]; then
      warn "run npm install in extensions/pi-browser-subagents for the native Playwright dependency"
    fi
  fi
}

initialize_submodules
install_skills
install_agents
link_extensions
register_packages
check_environment

info ""
info "Done. Restart pi or run /reload to pick up the changes."
