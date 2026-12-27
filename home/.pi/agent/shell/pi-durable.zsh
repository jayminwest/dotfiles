# Shell wrapper for `pi` (fresh session by default; opt-in durable agents).
#
#   pi                     -> fresh non-durable session
#   pi --durable           -> boots default durable agent (e.g. "main")
#   pi --agent <name>      -> boots (or creates) durable agent <name>
#   pi --once              -> fresh non-durable session (explicit)
#   pi-durable [...]       -> shortcut for `pi --durable`
#   pi-once [...]          -> shortcut for `pi --once`
#   pi-agent <name> [...]  -> shortcut for `pi --agent <name>`
#
# Subcommands (`install`, `remove`, `update`, `list`, `config`), headless runs
# (`-p`, `--print`, `--mode`), and explicit session flags (`--session`, `-c`,
# `-r`, `--no-session`, `--fork`) pass straight through to `command pi`.

pi() {
  local boot_script="$HOME/.pi/agent/extensions/daffy-harness/cli-boot.mjs"
  if [ ! -f "$boot_script" ]; then
    command pi "$@"
    return $?
  fi

  # Subcommands pass straight through
  case "${1:-}" in
    install|remove|update|list|config|help)
      command pi "$@"
      return $?
      ;;
  esac

  local mode="once"
  local agent_name=""
  local passthrough=0
  local -a forward_args=()
  local i=1
  local argc=$#

  while [ $i -le $argc ]; do
    local arg="${@[$i]}"
    case "$arg" in
      --once)
        mode="once"
        forward_args+=("$arg")
        ;;
      --durable)
        mode="durable"
        ;;
      --agent)
        mode="durable"
        if [ $((i + 1)) -le $argc ]; then
          i=$((i + 1))
          agent_name="${@[$i]}"
        fi
        ;;
      --agent=*)
        mode="durable"
        agent_name="${arg#--agent=}"
        ;;
      -h|--help|-v|--version|-p|--print|--mode|--mode=*|--session|--session=*|-c|--continue|-r|--resume|--no-session|--fork|--fork=*)
        passthrough=1
        forward_args+=("$arg")
        ;;
      *)
        forward_args+=("$arg")
        ;;
    esac
    i=$((i + 1))
  done

  if [ "$passthrough" -eq 1 ]; then
    PI_DAFFY_MODE="" PI_DAFFY_AGENT="" PI_DAFFY_LAUNCH_CWD="$PWD" command pi "$@"
    return $?
  fi

  if [ "$mode" = "once" ]; then
    PI_DAFFY_MODE=once PI_DAFFY_AGENT="" PI_DAFFY_LAUNCH_CWD="$PWD" command pi "${forward_args[@]}"
    return $?
  fi

  local boot_out=""
  if [ -n "$agent_name" ]; then
    boot_out="$(node "$boot_script" --agent "$agent_name" --cwd "$PWD")" || return $?
  else
    boot_out="$(node "$boot_script" --cwd "$PWD")" || return $?
  fi

  local resolved_agent="${boot_out%%	*}"
  local session_file="${boot_out#*	}"

  if [ -z "$session_file" ]; then
    command pi "$@"
    return $?
  fi

  PI_DAFFY_MODE=durable \
  PI_DAFFY_AGENT="$resolved_agent" \
  PI_DAFFY_LAUNCH_CWD="$PWD" \
    command pi --session "$session_file" "${forward_args[@]}"
}

pi-durable() {
  pi --durable "$@"
}

pi-once() {
  pi --once "$@"
}

pi-agent() {
  if [ -z "${1:-}" ]; then
    echo "Usage: pi-agent <name> [pi args...]" >&2
    return 1
  fi
  local name="$1"
  shift
  pi --agent "$name" "$@"
}
