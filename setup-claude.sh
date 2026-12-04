#!/usr/bin/env bash

# Install the skills in skills/ into Claude Code (~/.claude/skills).
#
# Symlinks are the default: edit a skill in this repo, then run /reload-skills in
# Claude Code. The script only replaces or removes entries it installed itself (a
# symlink into this repo's skills/, or a copy that carries the marker file).
# Anything else with the same name is left alone and reported.

set -euo pipefail

ROOT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SOURCE_DIR="$ROOT_DIR/skills"
CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CLAUDE_SKILLS_DIR="${CLAUDE_SKILLS_DIR:-$CLAUDE_HOME/skills}"
CLAUDE_COMMANDS_DIR="${CLAUDE_COMMANDS_DIR:-$CLAUDE_HOME/commands}"
CLAUDE_BACKUP_DIR="${CLAUDE_BACKUP_DIR:-$CLAUDE_HOME/pi-stuff-backup}"
MARKER=".pi-stuff-source"

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: ./setup-claude.sh [options] [skill-name ...]

Install the skills in skills/ into $CLAUDE_SKILLS_DIR.
With skill names, act only on those skills.

Options:
  --copy            copy the skills instead of linking them (use when this repo
                    is not kept on the machine)
  --link            link the skills (default)
  --uninstall       remove the skills this script installed
  --prune-commands  move a command file that an installed skill shadows
                    ($CLAUDE_COMMANDS_DIR/<name>.md) to $CLAUDE_BACKUP_DIR
  -h, --help        show this help

Environment:
  CLAUDE_CONFIG_DIR    Claude config dir (default: ~/.claude)
  CLAUDE_SKILLS_DIR    skill install target (default: \$CLAUDE_CONFIG_DIR/skills)
  CLAUDE_COMMANDS_DIR  commands dir checked for shadowed commands
  CLAUDE_BACKUP_DIR    where --prune-commands moves shadowed commands
EOF
}

mode=link
action=install
prune_commands=0
selected=()
installed_names=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --copy) mode=copy ;;
    --link) mode=link ;;
    --uninstall) action=uninstall ;;
    --prune-commands) prune_commands=1 ;;
    -h | --help) usage; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) selected+=("$1") ;;
  esac
  shift
done

contains() {
  local needle="$1" item
  shift
  for item in "$@"; do
    [[ "$item" == "$needle" ]] && return 0
  done
  return 1
}

is_selected() {
  [[ ${#selected[@]} -eq 0 ]] || contains "$1" "${selected[@]}"
}

# Print the directory of every skill: skills/<name>/SKILL.md, plus
# skills/<cli>/skills/<name>/SKILL.md published by a CLI submodule (same as setup.sh).
discover_skills() {
  local entry dir
  [[ -d "$SOURCE_DIR" ]] || return 0
  for entry in "$SOURCE_DIR"/*; do
    [[ -d "$entry" ]] || continue
    if [[ -f "$entry/SKILL.md" ]]; then
      printf '%s\n' "$entry"
    fi
    for dir in "$entry/skills"/*; do
      if [[ -f "$dir/SKILL.md" ]]; then
        printf '%s\n' "$dir"
      fi
    done
  done
  return 0
}

# True when $1 was installed by this script.
is_ours() {
  local target="$1"
  if [[ -L "$target" ]]; then
    case "$(readlink "$target")" in
      "$SOURCE_DIR"/*) return 0 ;;
    esac
    return 1
  fi
  [[ -d "$target" && -f "$target/$MARKER" ]]
}

# Only called on entries that is_ours accepted.
remove_entry() {
  local target="$1"
  if [[ -L "$target" ]]; then
    rm -f "$target"
  else
    rm -rf "$target"
  fi
}

install_skill() {
  local src="$1" name target
  name="$(basename "$src")"
  target="$CLAUDE_SKILLS_DIR/$name"

  if [[ -e "$target" || -L "$target" ]]; then
    if ! is_ours "$target"; then
      warn "skipped $name: $target exists and was not installed by this script (remove it, then re-run)"
      return 0
    fi
    if [[ "$mode" == link && -L "$target" && "$(readlink "$target")" == "$src" ]]; then
      info "Up to date: $target"
      installed_names+=("$name")
      return 0
    fi
    remove_entry "$target"
  fi

  if [[ "$mode" == copy ]]; then
    cp -R "$src" "$target"
    printf '%s\n' "$src" >"$target/$MARKER"
    info "Copied skill: $target"
  else
    ln -s "$src" "$target"
    info "Linked skill: $target -> $src"
  fi
  installed_names+=("$name")
}

# Remove entries this script installed whose source is gone (skill renamed or
# deleted in the repo).
prune_stale() {
  local target src
  for target in "$CLAUDE_SKILLS_DIR"/*; do
    [[ -e "$target" || -L "$target" ]] || continue
    is_ours "$target" || continue
    if [[ -L "$target" ]]; then
      [[ -e "$target" ]] && continue
    else
      src="$(head -n 1 "$target/$MARKER")"
      [[ -d "$src" ]] && continue
    fi
    remove_entry "$target"
    info "Removed stale skill: $target"
  done
}

handle_shadowed_commands() {
  local name command backup=""
  for name in ${installed_names[@]+"${installed_names[@]}"}; do
    command="$CLAUDE_COMMANDS_DIR/$name.md"
    [[ -f "$command" ]] || continue
    if [[ "$prune_commands" == 1 ]]; then
      if [[ -z "$backup" ]]; then
        backup="$CLAUDE_BACKUP_DIR/commands-$(date +%Y%m%d-%H%M%S)"
        mkdir -p "$backup"
      fi
      mv "$command" "$backup/"
      info "Moved shadowed command: $command -> $backup/"
    else
      warn "skill '$name' shadows the command $command (re-run with --prune-commands to move it to $CLAUDE_BACKUP_DIR)"
    fi
  done
}

uninstall() {
  local target name removed=0
  for target in "$CLAUDE_SKILLS_DIR"/*; do
    [[ -e "$target" || -L "$target" ]] || continue
    name="$(basename "$target")"
    is_selected "$name" || continue
    is_ours "$target" || continue
    remove_entry "$target"
    info "Removed skill: $target"
    removed=$((removed + 1))
  done
  [[ "$removed" -gt 0 ]] || info "Nothing to remove."
}

skill_dirs=()
while IFS= read -r dir; do
  is_selected "$(basename "$dir")" || continue
  skill_dirs+=("$dir")
done < <(discover_skills)

for name in ${selected[@]+"${selected[@]}"}; do
  found=0
  for dir in ${skill_dirs[@]+"${skill_dirs[@]}"}; do
    if [[ "$(basename "$dir")" == "$name" ]]; then
      found=1
    fi
  done
  if [[ "$found" == 0 && "$action" == install ]]; then
    die "no skill named '$name' in $SOURCE_DIR"
  fi
done

if [[ "$action" == uninstall ]]; then
  uninstall
else
  [[ ${#skill_dirs[@]} -gt 0 ]] || die "no skills found in $SOURCE_DIR"
  mkdir -p "$CLAUDE_SKILLS_DIR"
  for dir in "${skill_dirs[@]}"; do
    install_skill "$dir"
  done
  prune_stale
  handle_shadowed_commands
fi

info ""
info "Done. Run /reload-skills in Claude Code (or start a new session)."
