#!/usr/bin/env bash

# Quick setup for pi (a fresh VM/VPS included).
#
#   skills/*      -> ~/.pi/agent/skills
#   agents/*      -> ~/.pi/agent/agents (flat <name>.md or <name>/index.md)
#   extensions/*  -> symlinked into ~/.pi/agent/extensions (one folder for
#                    every local pi extension/package)
#   NPM_PACKAGES  -> registered in ~/.pi/agent/settings.json `packages`
#
# Every local extension is a pi package (package.json `pi` manifest) referenced
# by symlink, so its own dependencies must be present; declare runtime deps in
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

  if ! git -C "$ROOT_DIR" "${git_args[@]}" submodule update --init --recursive; then
    warn "submodule update failed (missing SSH access?); continuing with local checkouts"
  fi
}

install_skill() {
  local skill_dir="$1"
  local name

  [[ -f "$skill_dir/SKILL.md" ]] || return 0

  name="$(basename "$skill_dir")"
  rm -rf "$PI_SKILLS_DIR/$name"
  cp -R "$skill_dir" "$PI_SKILLS_DIR/$name"
  info "Installed skill: $PI_SKILLS_DIR/$name"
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
install_agent() {
  local file="$1"
  local name

  [[ -f "$file" ]] || return 0

  name="$(basename "$file")"
  # Replace existing files or symlinks instead of following them.
  rm -f "$PI_AGENTS_DIR/$name"
  cp "$file" "$PI_AGENTS_DIR/$name"
  info "Installed agent: $PI_AGENTS_DIR/$name"
}

# Directory-defined agent: ~/.pi/agent/agents/<name>/index.md
#
# The definition is replaced on every setup run, but an existing memory/
# directory is never overwritten: accumulated notes belong to the user. The
# seed memory is copied only when the target does not have one yet.
install_agent_dir() {
  local source_dir="$1"
  local name target

  [[ -f "$source_dir/index.md" ]] || return 0

  name="$(basename "$source_dir")"
  target="$PI_AGENTS_DIR/$name"

  if [[ -L "$target" ]]; then
    warn "refusing to install agent into symlink: $target"
    return 0
  fi
  if [[ -e "$target" && ! -d "$target" ]]; then
    warn "refusing to replace non-directory agent path: $target"
    return 0
  fi

  mkdir -p "$target"
  rm -f "$target/index.md"
  cp "$source_dir/index.md" "$target/index.md"

  if [[ -d "$source_dir/memory" && ! -e "$target/memory" ]]; then
    cp -R "$source_dir/memory" "$target/memory"
    info "Seeded agent memory: $target/memory"
  fi

  info "Installed agent: $target/index.md"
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
if (existed && JSON.stringify(current) === JSON.stringify(next)) {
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
}

initialize_submodules
install_skills
install_agents
link_extensions
register_packages
check_environment

info ""
info "Done. Restart pi or run /reload to pick up the changes."
